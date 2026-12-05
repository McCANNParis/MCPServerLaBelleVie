import { afterEach, describe, expect, it } from 'vitest';
import {
  BUILT_IN_SALTS,
  currentSalts,
  discoverSalts,
  findSalts,
  resetCsrfSaltsForTests,
  scriptUrls,
} from '../../src/lbv/csrf';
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
