import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { GET } from '../../app/api/canary/route';
import { runCanary } from '../../src/canary';
import { LbvClient } from '../../src/lbv/client';
import { resetCategoryTreeCache } from '../../src/lbv/categories';
import { discoverSalts, resetCsrfSaltsForTests } from '../../src/lbv/csrf';

const fixture = (name: string) => readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8');
const PAGE = '<input type="hidden" name="csrfname" value="n"><input type="hidden" name="csrfvalue" value="v">';

/** A fake labellevie.com + search gateway answering from the saved fixtures. */
function fakeSite(overrides: Record<string, () => Response> = {}): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const key = url.host.startsWith('search.') ? 'search' : url.pathname;
    if (overrides[key]) return overrides[key]();
    if (key === 'search') return new Response(fixture('search.json'));
    if (key === '/api/categories') return new Response(fixture('categories.json'));
    if (key === '/api/panier/slots') return new Response(fixture('slots.json'));
    if (key === '/api/postal-code/75011/infos') return new Response(fixture('postal.json'));
    if (key === '/') return new Response(PAGE);
    return new Response('{}');
  }) as typeof fetch;
}

afterEach(() => {
  resetCsrfSaltsForTests();
  resetCategoryTreeCache();
  delete process.env.CANARY_SECRET;
});

describe('runCanary', () => {
  it('passes every step on a site that looks as expected', async () => {
    const report = await runCanary(new LbvClient({ fetchImpl: fakeSite() }));
    expect(report.steps.map((s) => [s.step, s.ok])).toEqual([
      ['homepage CSRF inputs', true],
      ['CSRF salts', true],
      ['search "lait"', true],
      ['category tree', true],
      ['delivery slots for 75011', true],
      ['postal coverage for 75011', true],
    ]);
    expect(report.ok).toBe(true);
  });

  it('names the step that broke when the login form changes', async () => {
    const report = await runCanary(
      new LbvClient({ fetchImpl: fakeSite({ '/': () => new Response('<form>no tokens</form>') }) }),
    );
    expect(report.ok).toBe(false);
    expect(report.steps.find((s) => !s.ok)?.step).toBe('homepage CSRF inputs');
  });

  it('fails the search step when results lose their shape', async () => {
    const report = await runCanary(
      new LbvClient({ fetchImpl: fakeSite({ search: () => new Response('{"found":0,"hits":[]}') }) }),
    );
    expect(report.steps.find((s) => s.step === 'search "lait"')?.ok).toBe(false);
  });
});

describe('runCanary review fixes', () => {
  const stepOk = async (fetchImpl: typeof fetch, step: string) =>
    (await runCanary(new LbvClient({ fetchImpl }))).steps.find((s) => s.step === step);

  it('fails the category step on a 503 even when a healthy tree is cached', async () => {
    // Warm the client's category cache, then break the endpoint.
    const tree = await new LbvClient({ fetchImpl: fakeSite() }).getCategoryTree();
    expect(tree.roots.length).toBeGreaterThan(2);
    const down = fakeSite({ '/api/categories': () => new Response('down', { status: 503 }) });
    expect((await stepOk(down, 'category tree'))?.ok).toBe(false);
  });

  it('fails the slots step when the response loses its slots field, but accepts empty lists', async () => {
    const renamed = fakeSite({ '/api/panier/slots': () => new Response('{"renamed_slots":[]}') });
    expect((await stepOk(renamed, 'delivery slots for 75011'))?.ok).toBe(false);
    const empty = fakeSite({ '/api/panier/slots': () => new Response('{"slots":[]}') });
    expect((await stepOk(empty, 'delivery slots for 75011'))?.ok).toBe(true);
    const bare = fakeSite({ '/api/panier/slots': () => new Response('[]') });
    expect((await stepOk(bare, 'delivery slots for 75011'))?.ok).toBe(true);
  });

  it('checks postal coverage and fails when 75011 is not covered', async () => {
    const uncovered = fakeSite({ '/api/postal-code/75011/infos': () => new Response('{}') });
    expect((await stepOk(uncovered, 'postal coverage for 75011'))?.ok).toBe(false);
  });

  it('reads the bundles for the salt step even right after a discovery', async () => {
    const page = PAGE + '<script src="/build/app.js"></script>';
    const bundle = 'APP={USER:{csrfnamesalt:"_NEWnameSALT1",csrfvaluesalt:"_NEWvalueSALT2"}}';
    // A login in this process just ran a discovery, so the login path is gated for a day.
    await discoverSalts(page, 'https://www.labellevie.com/', async () => bundle);
    let bundleReads = 0;
    const site = fakeSite({
      '/': () => new Response(page),
      '/build/app.js': () => {
        bundleReads++;
        return new Response(bundle);
      },
    });
    const step = await stepOk(site, 'CSRF salts');
    expect(step?.detail).toBe('found in a JS bundle');
    expect(bundleReads).toBe(1);
  });

  it('measures a step after it finishes', async () => {
    const slow = fakeSite({
      search: () => new Response(fixture('search.json')),
    });
    const delayed = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).includes('search.')) await new Promise((r) => setTimeout(r, 40));
      return slow(input, init);
    }) as typeof fetch;
    expect((await stepOk(delayed, 'search "lait"'))?.ms).toBeGreaterThanOrEqual(30);
  });
});

describe('/api/canary', () => {
  it('hides itself without the secret', async () => {
    expect((await GET(new Request('http://localhost/api/canary'))).status).toBe(404);
    process.env.CANARY_SECRET = 'canary-secret-0123456789';
    const wrong = new Request('http://localhost/api/canary', { headers: { authorization: 'Bearer nope' } });
    expect((await GET(wrong)).status).toBe(404);
  });
});
