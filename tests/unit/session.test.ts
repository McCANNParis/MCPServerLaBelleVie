import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CAS_SCRIPT,
  FileSessionStore,
  SAVE_VERSIONED_SCRIPT,
  SessionStoreConfigError,
  UpstashSessionStore,
  VERSION_GRACE_SECONDS,
  getSessionStore,
  sessionKeyFor,
  setSessionStore,
} from '../../src/session';

const KV_VARS = [
  'KV_REST_API_URL',
  'KV_REST_API_TOKEN',
  'UPSTASH_REDIS_REST_URL',
  'UPSTASH_REDIS_REST_TOKEN',
];

describe('getSessionStore (in-memory fallback)', () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    // Force the in-memory store: strip any KV/Upstash env and reset the memo.
    for (const k of KV_VARS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    setSessionStore(null);
  });

  afterEach(() => {
    for (const k of KV_VARS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    setSessionStore(null);
  });

  it('round-trips a serialized jar through load/save/clear', async () => {
    const store = getSessionStore();
    const key = 'lbv:session:test';
    expect(await store.load(key)).toBeNull();

    await store.save(key, { cookies: ['a=b'] });
    expect(await store.load(key)).toEqual({ cookies: ['a=b'] });

    await store.clear(key);
    expect(await store.load(key)).toBeNull();
  });

  it('memoizes the store instance', () => {
    expect(getSessionStore()).toBe(getSessionStore());
  });

  it('uses the in-memory store under Vitest (not the local JSON file)', () => {
    expect(getSessionStore().constructor.name).toBe('InMemorySessionStore');
  });
});

describe('FileSessionStore', () => {
  let dir: string;
  let store: FileSessionStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lbv-session-'));
    store = new FileSessionStore(join(dir, '.lbv-dev-store.json'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('round-trips a value across a second instance on the same file', async () => {
    const key = 'lbv:link:abc';
    await store.save(key, { email: 'shopper@example.com', attempts: 0 });

    const other = new FileSessionStore(join(dir, '.lbv-dev-store.json'));
    expect(await other.load(key)).toEqual({ email: 'shopper@example.com', attempts: 0 });

    await other.clear(key);
    expect(await store.load(key)).toBeNull();
  });
});

describe('sessionKeyFor', () => {
  it('is deterministic and namespaced', () => {
    const key = sessionKeyFor('sub:U2abc123');
    expect(key).toBe(sessionKeyFor('sub:U2abc123'));
    expect(key.startsWith('lbv:session:')).toBe(true);
  });

  it('does not embed the raw identity', () => {
    expect(sessionKeyFor('email:shopper@example.com')).not.toContain('shopper@example.com');
  });

  it('separates distinct identities', () => {
    expect(sessionKeyFor('sub:a')).not.toBe(sessionKeyFor('sub:b'));
  });
});

/** Strip KV/Upstash credentials for a suite, so it never touches a real Redis. */
function withoutKv(): void {
  beforeEach(() => {
    for (const k of KV_VARS) vi.stubEnv(k, '');
    setSessionStore(null);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    setSessionStore(null);
  });
}

describe('versioned values and counters (in-memory store)', () => {
  withoutKv();

  it('compareAndSet writes only at the expected version, and only if the key exists', async () => {
    const store = getSessionStore();
    expect(await store.compareAndSet('k', 0, { a: 1 }, 60)).toBe(false); // missing key
    expect(await store.saveVersioned('k', { a: 1 }, 60)).toBe(1);
    expect(await store.compareAndSet('k', 0, { a: 2 }, 60)).toBe(false); // stale version
    expect(await store.compareAndSet('k', 1, { a: 3 }, 60)).toBe(true);
    expect(await store.loadVersioned('k')).toEqual({ value: { a: 3 }, version: 2 });
    await store.clear('k');
    expect(await store.loadVersioned('k')).toEqual({ value: null, version: 2 });
    expect(await store.compareAndSet('k', 2, { a: 4 }, 60)).toBe(false); // deleted
  });

  it('never reuses a version after a delete, so an old call cannot overwrite a new record', async () => {
    const store = getSessionStore();
    await store.saveVersioned('conn', { account: 'A' }, 60);
    const held = (await store.loadVersioned('conn')).version; // an in-flight call holds v1
    await store.clear('conn'); // disconnect
    await store.saveVersioned('conn', { account: 'B' }, 60); // reconnect
    expect(await store.compareAndSet('conn', held, { account: 'A' }, 60)).toBe(false);
    expect((await store.loadVersioned('conn')).value).toEqual({ account: 'B' });
  });

  it('incr counts atomically across parallel callers', async () => {
    const store = getSessionStore();
    const values = await Promise.all(Array.from({ length: 10 }, () => store.incr('c', 60)));
    expect([...values].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it('incr counters expire after their window, which later increments do not extend', async () => {
    const store = getSessionStore();
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    expect(await store.incr('ip', 600)).toBe(1);
    now.mockReturnValue(1_000_000 + 599_000);
    expect(await store.incr('ip', 600)).toBe(2);
    now.mockReturnValue(1_000_000 + 600_000);
    expect(await store.load('ip')).toBeNull();
    expect(await store.incr('ip', 600)).toBe(1);
  });
});

describe('Upstash store version keys', () => {
  it('keep a version key alive past its value, so a re-created record never reuses a version', async () => {
    const calls: { script: string; args: string[] }[] = [];
    const redis = {
      eval: async (script: string, _keys: string[], args: string[]) => {
        calls.push({ script, args });
        return 1;
      },
    };
    const store = new UpstashSessionStore(redis as never);
    await store.saveVersioned('conn', { a: 1 }, 600);
    await store.compareAndSet('conn', 1, { a: 2 }, 600);
    const [save, cas] = calls;
    expect(save.script).toBe(SAVE_VERSIONED_SCRIPT);
    expect(Number(save.args[2])).toBe(600 + VERSION_GRACE_SECONDS);
    expect(cas.script).toBe(CAS_SCRIPT);
    expect(Number(cas.args[3])).toBe(600 + VERSION_GRACE_SECONDS);
    expect(VERSION_GRACE_SECONDS).toBeGreaterThan(60); // longer than any tool call
  });
});

describe('getSessionStore on Vercel without KV', () => {
  withoutKv();

  it('refuses the file store with a clear configuration error', () => {
    vi.stubEnv('VERCEL', '1');
    vi.stubEnv('VITEST', '');
    expect(() => getSessionStore()).toThrow(SessionStoreConfigError);
  });
});
