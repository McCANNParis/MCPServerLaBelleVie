import { afterEach, describe, expect, it } from 'vitest';
import {
  BUILT_IN_SALTS,
  cachedBundleSalts,
  currentSalts,
  discoverSalts,
  findSalts,
  readBundleSalts,
  resetCsrfSaltsForTests,
  scriptUrls,
} from '../../src/lbv/csrf';
import { LbvApiError, LbvRateLimitError, LbvTimeoutError } from '../../src/lbv/errors';
import { LbvHttp } from '../../src/lbv/http';

const BASE = 'https://www.labellevie.com';
const PAGE = `<html><head><script src="/build/vendor.js"></script><script src="/build/app.123.js"></script>
<script src="https://cdn.example.com/x.js"></script></head><body>
<input type="hidden" name="csrfname" value="tokName"><input type="hidden" name="csrfvalue" value="tokValue">
</body></html>`;
// What a minified bundle line holding the salts looks like.
const BUNDLE = 'var APP={USER:{csrfnamesalt:"_NEWnameSALT1",csrfvaluesalt:"_NEWvalueSALT2",id:0}};';

afterEach(() => resetCsrfSaltsForTests());

describe('findSalts / scriptUrls / currentSalts', () => {
  it('reads both salts from minified code, or nothing when one is missing', () => {
    expect(findSalts(BUNDLE)).toEqual({ name: '_NEWnameSALT1', value: '_NEWvalueSALT2' });
    expect(findSalts('csrfnamesalt:"_onlyName"')).toBeNull();
  });

  it('lists same-origin scripts only, app bundles first', () => {
    expect(scriptUrls(PAGE, BASE + '/')).toEqual([`${BASE}/build/vendor.js`, `${BASE}/build/app.123.js`]);
  });

  it('prefers salts inline in the page, else the built-in ones', () => {
    expect(currentSalts(PAGE).source).toBe('built-in');
    expect(currentSalts(PAGE + `<script>${BUNDLE}</script>`)).toMatchObject({ name: '_NEWnameSALT1', source: 'page' });
  });

  it('reads bundles at most once a day', async () => {
    const fetched: string[] = [];
    const fetchText = async (url: string) => {
      fetched.push(url);
      return BUNDLE;
    };
    expect(await discoverSalts(PAGE, BASE + '/', fetchText)).toMatchObject({ source: 'bundle' });
    expect(await discoverSalts(PAGE, BASE + '/', fetchText)).toBeNull();
    expect(fetched).toHaveLength(1);
    expect(currentSalts(PAGE).source).toBe('bundle');
  });
});

describe('discovery review fixes', () => {
  it('ignores data-src and reads the real src attribute', () => {
    const html = '<script src="/build/app.js" data-src="/unused.js"></script>';
    expect(scriptUrls(html, BASE + '/')).toEqual([`${BASE}/build/app.js`]);
  });

  it('retries a failed discovery after a short wait, not a day, and still limits fetches', async () => {
    let fetches = 0;
    const failing = async (url: string): Promise<string> => {
      fetches++;
      throw new LbvApiError(500, url, 'down');
    };
    const t0 = 1_000_000_000_000;
    expect(await discoverSalts(PAGE, BASE + '/', failing, t0)).toBeNull();
    const afterFirst = fetches;
    expect(await discoverSalts(PAGE, BASE + '/', failing, t0 + 60_000)).toBeNull();
    expect(fetches).toBe(afterFirst); // still limited right after a failure
    const ok = async () => BUNDLE;
    expect(await discoverSalts(PAGE, BASE + '/', ok, t0 + 11 * 60_000)).toMatchObject({ source: 'bundle' });
  });

  it('passes on rate limits and timeouts instead of trying the next bundle', async () => {
    let fetches = 0;
    const limited = async (url: string): Promise<string> => {
      fetches++;
      throw new LbvRateLimitError(url);
    };
    await expect(discoverSalts(PAGE, BASE + '/', limited)).rejects.toBeInstanceOf(LbvRateLimitError);
    expect(fetches).toBe(1);
    resetCsrfSaltsForTests();
    const slow = async (url: string): Promise<string> => {
      throw new LbvTimeoutError(url, 15_000);
    };
    await expect(discoverSalts(PAGE, BASE + '/', slow)).rejects.toBeInstanceOf(LbvTimeoutError);
  });

  it('does not start a second login when a bundle answers with a redirect', async () => {
    const calls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      calls.push(`${(init?.method ?? 'GET').toUpperCase()} ${url.pathname}`);
      if (url.pathname === '/') return new Response(PAGE);
      if (url.pathname.endsWith('.js')) return new Response(null, { status: 302, headers: { location: '/connexion' } });
      return new Response(JSON.stringify({ error: 'Identifiants invalides' }), { status: 200 });
    }) as typeof fetch;
    const http = new LbvHttp({ fetchImpl, credentials: { email: 'a@b.fr', password: 'wrong' } });
    await expect(http.login()).rejects.toThrow('Identifiants invalides');
    expect(calls.filter((c) => c === 'POST /connexion')).toHaveLength(1);
    expect(calls.filter((c) => c === 'GET /')).toHaveLength(1);
  });

  it('uses salts another login cached meanwhile, even when its own discovery is gated', async () => {
    const calls: string[] = [];
    let first = true;
    const inner = siteWithNewSalts(calls);
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/connexion' && first) {
        first = false;
        // Another login in this process discovers and caches the new salts now.
        await discoverSalts(PAGE, BASE + '/', async () => BUNDLE);
      }
      return inner(input, init);
    }) as typeof fetch;
    const http = new LbvHttp({ fetchImpl, credentials: { email: 'a@b.fr', password: 'pw' } });
    await http.login();
    expect(calls).toEqual(['GET /', 'POST /connexion', 'POST /connexion']);
  });
});

describe('discovery review fixes, round 2', () => {
  it('readBundleSalts reads the bundles even while discovery is gated', async () => {
    await discoverSalts(PAGE, BASE + '/', async () => BUNDLE);
    let reads = 0;
    const found = await readBundleSalts(PAGE, BASE + '/', async () => {
      reads++;
      return BUNDLE;
    });
    expect(found).toMatchObject({ name: '_NEWnameSALT1', source: 'bundle' });
    expect(reads).toBe(1);
  });

  it('retries with cached bundle salts even when the page has old inline salts', async () => {
    const oldInline = '<script>var APP={USER:{csrfnamesalt:"_OLDnameSALT1",csrfvaluesalt:"_OLDvalueSALT2"}};</script>';
    const calls: string[] = [];
    let first = true;
    const inner = siteWithNewSalts(calls);
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/') {
        calls.push('GET /');
        return new Response(PAGE + oldInline);
      }
      if (url.pathname === '/connexion' && first) {
        first = false;
        await discoverSalts(PAGE, BASE + '/', async () => BUNDLE);
      }
      return inner(input, init);
    }) as typeof fetch;
    const http = new LbvHttp({ fetchImpl, credentials: { email: 'a@b.fr', password: 'pw' } });
    await http.login();
    expect(calls).toEqual(['GET /', 'POST /connexion', 'POST /connexion']);
  });

  it('keeps the newer salts when an older, slower scan finishes last', async () => {
    const OLDER = 'var APP={USER:{csrfnamesalt:"_OLDERnameSALT",csrfvaluesalt:"_OLDERvalueSALT"}};';
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const t0 = 1_000_000_000_000;
    // A canary scan starts first but its bundle read is slow...
    const slow = readBundleSalts(PAGE, BASE + '/', async () => {
      await gate;
      return OLDER;
    }, t0);
    // ...a login discovery starts later and finishes first with the new pair.
    await discoverSalts(PAGE, BASE + '/', async () => BUNDLE, t0 + 1000);
    release();
    await slow;
    expect(cachedBundleSalts(t0 + 2000)).toMatchObject({ name: '_NEWnameSALT1' });
  });

  it('reads bundles without sending or storing session cookies', async () => {
    const seen: Array<{ path: string; cookie: string | null }> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      seen.push({ path: url.pathname, cookie: new Headers(init?.headers).get('cookie') });
      if (url.pathname === '/') {
        return new Response(PAGE, { headers: { 'set-cookie': 'PHPSESSID=first; Path=/' } });
      }
      if (url.pathname.endsWith('.js')) {
        return new Response(BUNDLE, { headers: { 'set-cookie': 'PHPSESSID=other; Path=/' } });
      }
      const body = new URLSearchParams(String(init?.body));
      const ok = body.get('csrfname') === 'tokName_NEWnameSALT1';
      return new Response(ok ? '{}' : JSON.stringify({ error: 'Jeton CSRF invalide' }));
    }) as typeof fetch;
    const http = new LbvHttp({ fetchImpl, credentials: { email: 'a@b.fr', password: 'pw' } });
    await http.login();
    expect(seen.find((s) => s.path.endsWith('.js'))?.cookie).toBeNull();
    expect(seen.filter((s) => s.path === '/connexion').map((s) => s.cookie)).toEqual([
      'PHPSESSID=first',
      'PHPSESSID=first',
    ]);
  });
});

/** A fake site that only accepts the login with the NEW salts from its bundle. */
function siteWithNewSalts(calls: string[]): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? 'GET').toUpperCase();
    calls.push(`${method} ${url.pathname}`);
    if (url.pathname === '/') return new Response(PAGE, { status: 200 });
    if (url.pathname.endsWith('.js')) return new Response(BUNDLE, { status: 200 });
    if (url.pathname === '/connexion') {
      const body = new URLSearchParams(String(init?.body));
      const ok = body.get('csrfname') === 'tokName_NEWnameSALT1' && body.get('csrfvalue') === 'tokValue_NEWvalueSALT2';
      return ok
        ? new Response('{}', { status: 200 })
        : new Response(JSON.stringify({ error: 'Jeton CSRF invalide' }), { status: 200 });
    }
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
}

describe('login with changed salts', () => {
  it('logs in when the built-in salts are wrong but the bundle is readable', async () => {
    const calls: string[] = [];
    const http = new LbvHttp({ fetchImpl: siteWithNewSalts(calls), credentials: { email: 'a@b.fr', password: 'pw' } });
    expect(BUILT_IN_SALTS.name).not.toBe('_NEWnameSALT1');
    await http.login();
    expect(calls).toEqual(['GET /', 'POST /connexion', 'GET /build/vendor.js', 'POST /connexion']);
  });

  it('fails as before, without a second login, when the bundle has the same salts', async () => {
    const calls: string[] = [];
    const sameSalts = `csrfnamesalt:"${BUILT_IN_SALTS.name}",csrfvaluesalt:"${BUILT_IN_SALTS.value}"`;
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      calls.push(`${(init?.method ?? 'GET').toUpperCase()} ${url.pathname}`);
      if (url.pathname === '/') return new Response(PAGE);
      if (url.pathname.endsWith('.js')) return new Response(sameSalts);
      return new Response(JSON.stringify({ error: 'Identifiants invalides' }), { status: 200 });
    }) as typeof fetch;
    const http = new LbvHttp({ fetchImpl, credentials: { email: 'a@b.fr', password: 'wrong' } });
    await expect(http.login()).rejects.toThrow('Identifiants invalides');
    expect(calls.filter((c) => c === 'POST /connexion')).toHaveLength(1);
  });
});
