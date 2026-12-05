import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type ConnectionRecord, deleteConnection, getConnection, saveConnection } from '../../src/connections';
import { encrypt, resetCredKeyCacheForTests } from '../../src/crypto';
import { withClient } from '../../src/runtime';
import { setSessionStore } from '../../src/session';

const ENV_VARS = [
  'KV_REST_API_URL',
  'KV_REST_API_TOKEN',
  'UPSTASH_REDIS_REST_URL',
  'UPSTASH_REDIS_REST_TOKEN',
  'LBV_CRED_KEY',
];

const ID = 'user:runtime-test';

function record(connectedAt: number, email = 'shopper@example.com'): ConnectionRecord {
  return {
    lbvEmail: email,
    creds: encrypt({ email, password: 'pw' }),
    jar: null,
    connectedAt,
    lastUsedAt: connectedAt,
  };
}

describe('withClient session write-back', () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of ENV_VARS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    process.env.LBV_CRED_KEY = 'a'.repeat(64);
    resetCredKeyCacheForTests();
    setSessionStore(null);
  });

  afterEach(() => {
    for (const k of ENV_VARS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    resetCredKeyCacheForTests();
    setSessionStore(null);
  });

  it('saves the jar back and refreshes lastUsedAt for an unchanged connection', async () => {
    await saveConnection(ID, record(1000));
    await withClient(ID, async () => 'ok');
    const after = await getConnection(ID);
    expect(after?.connectedAt).toBe(1000);
    expect(after?.lastUsedAt).toBeGreaterThan(1000);
    expect(after?.jar).not.toBeNull();
  });

  it('does not restore a connection deleted while the call ran', async () => {
    await saveConnection(ID, record(1000));
    await withClient(ID, async () => {
      await deleteConnection(ID);
    });
    expect(await getConnection(ID)).toBeNull();
  });

  it('does not overwrite a connection replaced while the call ran', async () => {
    await saveConnection(ID, record(1000));
    const replacement = record(2000, 'other@example.com');
    await withClient(ID, async () => {
      await saveConnection(ID, replacement);
    });
    expect(await getConnection(ID)).toEqual(replacement);
  });

  it('does not restore a deleted connection when the call itself fails', async () => {
    await saveConnection(ID, record(1000));
    await expect(
      withClient(ID, async () => {
        await deleteConnection(ID);
        throw new Error('upstream failure');
      }),
    ).rejects.toThrow('upstream failure');
    expect(await getConnection(ID)).toBeNull();
  });

  it('never rolls back a newer cookie jar when two calls overlap', async () => {
    await saveConnection(ID, record(1000));
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((r) => (releaseSlow = r));
    const slow = withClient(ID, async (c) => {
      await c.http.jar.setCookie('who=slow', 'https://www.labellevie.com/');
      await slowGate;
    });
    await withClient(ID, async (c) => {
      await c.http.jar.setCookie('who=fast', 'https://www.labellevie.com/');
    });
    releaseSlow();
    await slow;
    const jar = JSON.stringify((await getConnection(ID))?.jar);
    expect(jar).toContain('fast');
    expect(jar).not.toContain('slow');
  });

  it('still refreshes a connection saved before versions existed', async () => {
    // A record written by the old code: plain save, no version counter.
    const { getSessionStore } = await import('../../src/session');
    const { hashIdentity } = await import('../../src/identity');
    await getSessionStore().save(`lbv:conn:${hashIdentity(ID)}`, record(1000));
    await withClient(ID, async () => 'ok');
    expect((await getConnection(ID))?.lastUsedAt).toBeGreaterThan(1000);
  });
});
