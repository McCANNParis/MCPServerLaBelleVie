import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LINK_CODE_TTL_SECONDS, LINK_MAX_ATTEMPTS } from '../../src/lbv/config';
import {
  consumeLinkCode,
  createLinkCode,
  getLinkRecord,
  recordFailedAttempt,
  reserveAttempt,
} from '../../src/links';
import { getSessionStore, setSessionStore } from '../../src/session';

const KV_VARS = [
  'KV_REST_API_URL',
  'KV_REST_API_TOKEN',
  'UPSTASH_REDIS_REST_URL',
  'UPSTASH_REDIS_REST_TOKEN',
];

describe('one-time connect links', () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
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

  it('mints an unguessable, identity-bound, redeemable code', async () => {
    const { code, expiresAt } = await createLinkCode('sub:a');
    expect(code).toMatch(/^[A-Za-z0-9_-]{20,64}$/);
    expect(expiresAt).toBeGreaterThan(Date.now());

    const record = await getLinkRecord(code);
    expect(record?.identity).toBe('sub:a');
    expect(record?.attempts).toBe(0);
  });

  it('is single-use: consumed codes are gone', async () => {
    const { code } = await createLinkCode('sub:a');
    await consumeLinkCode(code);
    expect(await getLinkRecord(code)).toBeNull();
  });

  it('rejects malformed codes before touching the store', async () => {
    expect(await getLinkRecord('short')).toBeNull();
    expect(await getLinkRecord('../../etc/passwd')).toBeNull();
    expect(await getLinkRecord('')).toBeNull();
  });

  it('destroys the code once failed attempts reach the cap', async () => {
    const { code } = await createLinkCode('sub:a');
    for (let i = 1; i < LINK_MAX_ATTEMPTS; i++) {
      const updated = await recordFailedAttempt(code);
      expect(updated?.attempts).toBe(i);
    }
    // Final allowed attempt reaches the cap: code destroyed, null returned.
    expect(await recordFailedAttempt(code)).toBeNull();
    expect(await getLinkRecord(code)).toBeNull();
    expect(await recordFailedAttempt(code)).toBeNull();
  });

  describe('fixed expiry', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('stops redeeming at createdAt + TTL, even on a store that ignores TTLs', async () => {
      vi.useFakeTimers();
      const { code, expiresAt } = await createLinkCode('sub:a');
      vi.setSystemTime(expiresAt - 1000);
      expect(await getLinkRecord(code)).not.toBeNull();
      vi.setSystemTime(expiresAt + 1000);
      expect(await getLinkRecord(code)).toBeNull();
    });

    it('does not extend the expiry after a failed attempt', async () => {
      vi.useFakeTimers();
      const { code, expiresAt } = await createLinkCode('sub:a');
      vi.setSystemTime(expiresAt - 60_000);
      expect((await recordFailedAttempt(code))?.attempts).toBe(1);
      vi.setSystemTime(expiresAt + 1000);
      expect(await getLinkRecord(code)).toBeNull();
    });

    it('creates the attempt counter with only the remaining TTL', async () => {
      vi.useFakeTimers();
      const saved = new Map<string, unknown>();
      const incrTtls: number[] = [];
      const store = {
        load: vi.fn(async (key: string) => saved.get(key) ?? null),
        save: vi.fn(async (key: string, value: unknown) => {
          saved.set(key, value);
        }),
        clear: vi.fn(async () => {}),
        incr: vi.fn(async (_key: string, ttl: number) => {
          incrTtls.push(ttl);
          return incrTtls.length;
        }),
        loadVersioned: vi.fn(async () => ({ value: null, version: 0 })),
        saveVersioned: vi.fn(async () => 1),
        compareAndSet: vi.fn(async () => true),
      };
      setSessionStore(store);
      const { code } = await createLinkCode('sub:a');
      vi.advanceTimersByTime(4 * 60_000);
      await recordFailedAttempt(code);
      expect(incrTtls).toEqual([LINK_CODE_TTL_SECONDS - 4 * 60]);
    });
  });

  it('never lets more than the cap of attempts through, even in parallel', async () => {
    const { code } = await createLinkCode('sub:a');
    const results = await Promise.all(Array.from({ length: 20 }, () => reserveAttempt(code)));
    const granted = results.filter((r) => r !== null);
    expect(granted.sort((a, b) => a! - b!)).toEqual([1, 2, 3, 4, 5].slice(0, LINK_MAX_ATTEMPTS));
    expect(await getLinkRecord(code)).toBeNull();
  });

  it('keeps counting after the link is destroyed, so a late reservation gets no fresh slot', async () => {
    const { code } = await createLinkCode('sub:a');
    // Fill the cap in parallel: the over-cap reservations destroy the link.
    await Promise.all(Array.from({ length: LINK_MAX_ATTEMPTS + 3 }, () => reserveAttempt(code)));
    expect(await getLinkRecord(code)).toBeNull();
    // A reservation that passed its link check before the destroy now increments:
    // it must land above the cap, not restart at 1.
    expect(await getSessionStore().incr(`lbv:link-tries:${code}`, 60)).toBeGreaterThan(LINK_MAX_ATTEMPTS);
    // Same after a successful use.
    const second = await createLinkCode('sub:b');
    expect(await reserveAttempt(second.code)).toBe(1);
    await consumeLinkCode(second.code);
    expect(await getSessionStore().incr(`lbv:link-tries:${second.code}`, 60)).toBe(2);
    expect(await reserveAttempt(second.code)).toBeNull();
  });

  it('counts attempts stored on a link minted before the separate counter', async () => {
    const { code } = await createLinkCode('sub:a');
    const store = getSessionStore();
    const record = (await store.load(`lbv:link:${code}`)) as Record<string, unknown>;
    await store.save(`lbv:link:${code}`, { ...record, attempts: LINK_MAX_ATTEMPTS - 1 });
    expect((await getLinkRecord(code))?.attempts).toBe(LINK_MAX_ATTEMPTS - 1);
    expect(await reserveAttempt(code)).toBe(LINK_MAX_ATTEMPTS); // the one attempt left
    expect(await reserveAttempt(code)).toBeNull();
  });
});
