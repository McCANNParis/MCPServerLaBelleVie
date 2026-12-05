import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET, POST } from '../../app/connect/[code]/route';
import { getConnection } from '../../src/connections';
import { resetCredKeyCacheForTests } from '../../src/crypto';
import { createLinkCode, getLinkRecord } from '../../src/links';
import { setSessionStore } from '../../src/session';

const ENV_VARS = [
  'KV_REST_API_URL',
  'KV_REST_API_TOKEN',
  'UPSTASH_REDIS_REST_URL',
  'UPSTASH_REDIS_REST_TOKEN',
  'LBV_CRED_KEY',
];

const GOOD_PASSWORD = 'correct-horse';

/**
 * Fake labellevie.com: serves the CSRF login page and accepts POST /connexion
 * only with GOOD_PASSWORD (mirroring the real error-in-JSON contract).
 */
function fakeLbvFetch(): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'POST' && url.includes('/connexion')) {
      const body = new URLSearchParams(String(init?.body ?? ''));
      return body.get('password') === GOOD_PASSWORD
        ? new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
        : new Response(JSON.stringify({ error: 'Identifiants invalides' }), { status: 401 });
    }
    return new Response(
      '<input type="hidden" name="csrfname" value="n"><input type="hidden" name="csrfvalue" value="v">',
      { status: 200, headers: { 'content-type': 'text/html' } },
    );
  }) as typeof fetch;
}

function ctx(code: string): { params: Promise<{ code: string }> } {
  return { params: Promise.resolve({ code }) };
}

function getReq(code: string): Request {
  return new Request(`http://localhost/connect/${code}`);
}

function postReq(code: string, fields: Record<string, string>): Request {
  return new Request(`http://localhost/connect/${code}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
  });
}

describe('/connect/[code] route', () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of ENV_VARS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    process.env.LBV_CRED_KEY = 'a'.repeat(64);
    resetCredKeyCacheForTests();
    setSessionStore(null);
    vi.stubGlobal('fetch', fakeLbvFetch());
  });

  afterEach(() => {
    for (const k of ENV_VARS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    resetCredKeyCacheForTests();
    setSessionStore(null);
    vi.unstubAllGlobals();
  });

  it('GET serves the login form for a valid code, with hardening headers', async () => {
    const { code } = await createLinkCode('sub:a');
    const res = await GET(getReq(code), ctx(code));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    const html = await res.text();
    expect(html).toContain('name="email"');
    expect(html).toContain('name="password"');
    expect(html).toContain('noindex');
    expect(html).not.toContain('action=');
  });

  it('GET returns 410 for an unknown or malformed code', async () => {
    const res = await GET(getReq('nope'), ctx('nope'));
    expect(res.status).toBe(410);
    expect(await res.text()).toContain('expiré');
  });

  it('GET returns 503 when LBV_CRED_KEY is not configured', async () => {
    delete process.env.LBV_CRED_KEY;
    resetCredKeyCacheForTests();
    const { code } = await createLinkCode('sub:a');
    const res = await GET(getReq(code), ctx(code));
    expect(res.status).toBe(503);
    expect(await res.text()).toContain('LBV_CRED_KEY');
  });

  it('POST re-renders with 400 on an invalid form, without echoing anything', async () => {
    const { code } = await createLinkCode('sub:a');
    const res = await POST(postReq(code, { email: 'not-an-email', password: '' }), ctx(code));
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('valides');
  });

  it('POST counts a wrong password and re-renders with the French error', async () => {
    const { code } = await createLinkCode('sub:a');
    const res = await POST(
      postReq(code, { email: 'shopper@example.com', password: 'wrong' }),
      ctx(code),
    );
    expect(res.status).toBe(401);
    const html = await res.text();
    expect(html).toContain('Email ou mot de passe incorrect');
    expect(html).not.toContain('wrong');
    expect((await getLinkRecord(code))?.attempts).toBe(1);
  });

  it('POST locks the link after too many wrong passwords', async () => {
    const { code } = await createLinkCode('sub:a');
    let last: Response | undefined;
    for (let i = 0; i < 5; i++) {
      last = await POST(postReq(code, { email: 'shopper@example.com', password: 'wrong' }), ctx(code));
    }
    expect(last?.status).toBe(429);
    expect(await last?.text()).toContain('tentatives');
    expect(await getLinkRecord(code)).toBeNull();
  });

  it('POST with the right password saves the connection for the link identity and consumes the code', async () => {
    const { code } = await createLinkCode('sub:oauth-user');
    const res = await POST(
      postReq(code, { email: 'Shopper@Example.com', password: GOOD_PASSWORD }),
      ctx(code),
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('shopper@example.com');
    expect(html).not.toContain(GOOD_PASSWORD);

    const connection = await getConnection('sub:oauth-user');
    expect(connection?.lbvEmail).toBe('shopper@example.com');
    expect(connection?.jar).toBeTruthy();
    expect(JSON.stringify(connection)).not.toContain(GOOD_PASSWORD);

    // Single use: the code is gone, and replaying the POST hits the expired page.
    expect(await getLinkRecord(code)).toBeNull();
    const replay = await POST(
      postReq(code, { email: 'shopper@example.com', password: GOOD_PASSWORD }),
      ctx(code),
    );
    expect(replay.status).toBe(410);
  });

  it('tries at most 5 passwords per link, even when 20 are submitted in parallel', async () => {
    let logins = 0;
    const base = fakeLbvFetch();
    vi.stubGlobal('fetch', (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).includes('/connexion')) logins += 1;
      return base(input, init);
    }) as typeof fetch);
    const { code } = await createLinkCode('sub:a');
    const statuses = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        POST(
          new Request(`http://localhost/connect/${code}`, {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': `10.0.0.${i}` },
            body: new URLSearchParams({ email: 'a@b.fr', password: 'wrong' }).toString(),
          }),
          ctx(code),
        ).then((r) => r.status),
      ),
    );
    expect(logins).toBeLessThanOrEqual(5);
    expect(statuses.filter((s) => s === 401).length).toBeLessThanOrEqual(4);
    expect(await getLinkRecord(code)).toBeNull();
  });

  it('answers 429 once one IP has posted more than 10 times in the window', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) {
      const { code } = await createLinkCode(`sub:${i}`);
      const res = await POST(
        new Request(`http://localhost/connect/${code}`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': '203.0.113.7' },
          body: new URLSearchParams({ email: 'a@b.fr', password: 'wrong' }).toString(),
        }),
        ctx(code),
      );
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 10).every((s) => s === 401)).toBe(true);
    expect(statuses[10]).toBe(429);
  });

  it('tells an IP over the limit to wait, not to ask for a new link', async () => {
    let last: Response | undefined;
    for (let i = 0; i < 11; i++) {
      const { code } = await createLinkCode(`sub:${i}`);
      last = await POST(
        new Request(`http://localhost/connect/${code}`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': '203.0.113.8' },
          body: new URLSearchParams({ email: 'a@b.fr', password: 'wrong' }).toString(),
        }),
        ctx(code),
      );
    }
    expect(last?.status).toBe(429);
    const text = (await last?.text()) ?? '';
    expect(text).toContain('Patientez');
    expect(text).not.toContain('nouveau lien');
  });

  it('does not offer a retry when a network failure used the last attempt', async () => {
    const { code } = await createLinkCode('sub:a');
    for (let i = 0; i < 4; i++) {
      await POST(postReq(code, { email: 'shopper@example.com', password: 'wrong' }), ctx(code));
    }
    vi.stubGlobal('fetch', (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch);
    const res = await POST(postReq(code, { email: 'shopper@example.com', password: GOOD_PASSWORD }), ctx(code));
    expect(res.status).toBe(429);
    expect(await res.text()).not.toContain('Réessayez');
    expect(await getLinkRecord(code)).toBeNull();
  });
});
