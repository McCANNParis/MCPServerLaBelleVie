import { afterEach, describe, expect, it } from 'vitest';
import { LbvClient, resetPostalCoverageCache } from '../../src/lbv/client';
import {
  LbvApiError,
  LbvBlockedError,
  LbvRateLimitError,
  LbvTimeoutError,
  summarizeText,
} from '../../src/lbv/errors';
import { LbvHttp, resetPacingForTests, retryAfterMs } from '../../src/lbv/http';

/** The exact page La Belle Vie's nginx served on 429 during the Dec 2026 probes. */
const NGINX_429 = `<html>
<head><title>429 Too Many Requests</title></head>
<body>
<center><h1>429 Too Many Requests</h1></center>
<hr><center>nginx/1.24.0 (Ubuntu)</center>
</body>
</html>
<!-- a padding to disable MSIE and Chrome friendly error page -->
<!-- a padding to disable MSIE and Chrome friendly error page -->`;

const tooMany = (headers: Record<string, string> = {}) =>
  new Response(NGINX_429, { status: 429, headers: { 'content-type': 'text/html', ...headers } });
const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

interface Call {
  method: string;
  path: string;
}

/** Fake fetch answering from a queue (last entry repeats); records method + path. */
function queuedFetch(calls: Call[], responses: (() => Response)[]) {
  let i = 0;
  return (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ method: (init?.method ?? 'GET').toUpperCase(), path: new URL(String(input)).pathname });
    const next = responses[Math.min(i, responses.length - 1)];
    i += 1;
    return next();
  }) as typeof fetch;
}

function recordingSleep(waits: number[]) {
  return async (ms: number) => {
    waits.push(ms);
  };
}

afterEach(() => {
  resetPacingForTests();
  resetPostalCoverageCache();
});

describe('summarizeText', () => {
  it('reduces an nginx error page to its title', () => {
    expect(summarizeText(NGINX_429)).toBe('429 Too Many Requests');
  });

  it('caps plain text', () => {
    const out = summarizeText('x'.repeat(500))!;
    expect(out.length).toBeLessThanOrEqual(121);
  });
});

describe('retryAfterMs', () => {
  it('reads seconds and ignores a missing header', () => {
    expect(retryAfterMs(new Response('', { status: 429, headers: { 'retry-after': '4' } }))).toBe(4000);
    expect(retryAfterMs(new Response('', { status: 429 }))).toBeUndefined();
  });
});

describe('429 handling', () => {
  it('retries a GET after a short wait, then succeeds', async () => {
    const calls: Call[] = [];
    const waits: number[] = [];
    const http = new LbvHttp({
      fetchImpl: queuedFetch(calls, [tooMany, () => json({ ok: true })]),
      retryDelaysMs: [3000],
      sleep: recordingSleep(waits),
    });
    await expect(http.getJson('/api/panier')).resolves.toEqual({ ok: true });
    expect(calls).toHaveLength(2);
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThanOrEqual(3000);
    expect(waits[0]).toBeLessThan(3500);
  });

  it('honors Retry-After when it is given', async () => {
    const waits: number[] = [];
    const http = new LbvHttp({
      fetchImpl: queuedFetch([], [() => tooMany({ 'retry-after': '2' }), () => json({})]),
      retryDelaysMs: [9000],
      sleep: recordingSleep(waits),
    });
    await http.getJson('/api/panier');
    expect(waits[0]).toBeGreaterThanOrEqual(2000);
    expect(waits[0]).toBeLessThan(2500);
  });

  it('gives up after the configured retries with a clean, typed error', async () => {
    const calls: Call[] = [];
    const http = new LbvHttp({
      fetchImpl: queuedFetch(calls, [tooMany]),
      retryDelaysMs: [1, 1],
      sleep: recordingSleep([]),
    });
    const err = await http.getJson('/api/panier').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LbvRateLimitError);
    expect(calls).toHaveLength(3);
    const message = (err as Error).message;
    expect(message).toContain('rate-limiting');
    expect(message).toContain('Wait about 30 seconds');
    expect(message).not.toContain('<');
  });

  it('does not wait for a Retry-After longer than the cap', async () => {
    const calls: Call[] = [];
    const http = new LbvHttp({
      fetchImpl: queuedFetch(calls, [() => tooMany({ 'retry-after': '120' })]),
      retryDelaysMs: [1000],
      sleep: recordingSleep([]),
    });
    const err = await http.getJson('/api/panier').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LbvRateLimitError);
    expect((err as LbvRateLimitError).retryAfterSeconds).toBe(120);
    expect(calls).toHaveLength(1);
  });

  it('never retries a write', async () => {
    const calls: Call[] = [];
    const http = new LbvHttp({
      fetchImpl: queuedFetch(calls, [tooMany, () => json({})]),
      retryDelaysMs: [1, 1],
      sleep: recordingSleep([]),
    });
    await expect(http.postJson('/api/panier', { product_id: 1 })).rejects.toBeInstanceOf(LbvRateLimitError);
    expect(calls).toEqual([{ method: 'POST', path: '/api/panier' }]);
  });

  it('surfaces a 429 hit during re-login instead of a CSRF/login error', async () => {
    const calls: Call[] = [];
    const http = new LbvHttp({
      fetchImpl: queuedFetch(calls, [
        () => new Response('', { status: 302, headers: { location: 'https://www.labellevie.com/' } }),
        tooMany,
      ]),
      credentials: { email: 'a@example.com', password: 'x' },
      retryDelaysMs: [],
      sleep: recordingSleep([]),
    });
    await expect(http.getJson('/api/fullprofile')).rejects.toBeInstanceOf(LbvRateLimitError);
    expect(calls.map((c) => c.path)).toEqual(['/api/fullprofile', '/']);
  });

  it('keeps non-429 upstream HTML out of API error messages', async () => {
    const http = new LbvHttp({
      fetchImpl: queuedFetch([], [() => new Response('<html><head><title>502 Bad Gateway</title></head></html>', { status: 502 })]),
    });
    const err = await http.getJson('/api/panier').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LbvApiError);
    expect((err as Error).message).toBe('La Belle Vie API 502 on /api/panier: 502 Bad Gateway');
  });
});

describe('Cloudflare blocks', () => {
  it('reports a cf-mitigated challenge as blocked and never re-logs in', async () => {
    const calls: Call[] = [];
    const http = new LbvHttp({
      fetchImpl: queuedFetch(calls, [
        () => new Response('<html>Just a moment...</html>', {
          status: 403,
          headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' },
        }),
      ]),
      credentials: { email: 'a@example.com', password: 'x' },
    });
    await expect(http.getJson('/api/fullprofile')).rejects.toBeInstanceOf(LbvBlockedError);
    expect(calls).toHaveLength(1);
  });

  it('still treats an ordinary origin 403 as logged out', async () => {
    const calls: Call[] = [];
    const http = new LbvHttp({
      fetchImpl: queuedFetch(calls, [
        () => new Response('{"error":"forbidden"}', { status: 403, headers: { 'content-type': 'application/json' } }),
        () => new Response('<form></form>', { status: 200, headers: { 'content-type': 'text/html' } }),
      ]),
      credentials: { email: 'a@example.com', password: 'x' },
    });
    await expect(http.getJson('/api/fullprofile')).rejects.toBeInstanceOf(LbvApiError);
    expect(calls.map((c) => c.path)).toEqual(['/api/fullprofile', '/']);
  });
});

describe('pacing', () => {
  /** Fake fetch that records when each request was actually dispatched. */
  function timedFetch(times: number[]) {
    return (async () => {
      times.push(Date.now());
      return json({});
    }) as unknown as typeof fetch;
  }

  it('spaces requests to one host, across separate clients', async () => {
    const times: number[] = [];
    const opts = { minIntervalMs: 60, retryDelaysMs: [], fetchImpl: timedFetch(times) };
    const a = new LbvHttp(opts);
    const b = new LbvHttp(opts);
    await Promise.all([a.getJson('/x'), b.getJson('/y'), a.getJson('/z')]);
    expect(times).toHaveLength(3);
    expect(times[1] - times[0]).toBeGreaterThanOrEqual(55);
    expect(times[2] - times[1]).toBeGreaterThanOrEqual(55);
  });

  it('keeps the spacing when an event-loop stall wakes several requests at once', async () => {
    const times: number[] = [];
    const http = new LbvHttp({ minIntervalMs: 40, retryDelaysMs: [], fetchImpl: timedFetch(times) });
    const pending = ['/a', '/b', '/c', '/d'].map((p) => http.getJson(p));
    // Let every request reserve its slot, then block the event loop past the last one.
    await new Promise((r) => setTimeout(r, 5));
    const until = Date.now() + 200;
    while (Date.now() < until) {
      /* stall */
    }
    await Promise.all(pending);
    expect(times).toHaveLength(4);
    for (let i = 1; i < times.length; i += 1) {
      expect(times[i] - times[i - 1]).toBeGreaterThanOrEqual(35);
    }
  });

  it('turns a hung request into a timeout error', async () => {
    const hanging = ((_: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
      })) as unknown as typeof fetch;
    const http = new LbvHttp({ retryDelaysMs: [], requestTimeoutMs: 30, fetchImpl: hanging });
    await expect(http.getJson('/slow')).rejects.toBeInstanceOf(LbvTimeoutError);
  });

  it('does not reserve a pacing slot past the deadline', async () => {
    const http = new LbvHttp({ minIntervalMs: 15_000, retryDelaysMs: [], fetchImpl: queuedFetch([], [() => json({})]) });
    await http.getJson('/a');
    http.setDeadline(Date.now() + 1_000);
    const err = await http.getJson('/b').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LbvTimeoutError);
    expect((err as LbvTimeoutError).dispatched).toBe(false);
  });

  it('surfaces a timeout during automatic re-login instead of "not connected"', async () => {
    let n = 0;
    const fetchImpl = (async (_: unknown, init?: RequestInit) => {
      n += 1;
      if (n === 1) return new Response(null, { status: 302, headers: { location: '/' } });
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
      });
    }) as unknown as typeof fetch;
    const http = new LbvHttp({
      retryDelaysMs: [],
      requestTimeoutMs: 30,
      fetchImpl,
      credentials: { email: 'a@example.com', password: 'x' },
    });
    await expect(http.getJson('/api/fullprofile')).rejects.toBeInstanceOf(LbvTimeoutError);
  });

  it('fails fast instead of queuing far into the future', async () => {
    // A sleep that never ends keeps /b parked on its reserved slot.
    const opts = { minIntervalMs: 15_000, sleep: () => new Promise<void>(() => {}), retryDelaysMs: [] };
    const http = new LbvHttp({ ...opts, fetchImpl: queuedFetch([], [() => json({})]) });
    await http.getJson('/a');
    void http.getJson('/b');
    await expect(http.getJson('/c')).rejects.toBeInstanceOf(LbvRateLimitError);
  });
});

describe('LbvClient under rate limiting', () => {
  const cartJson = { products: [], price: 0, products_count: 0 };

  it('prepareCheckout reports a rate limit instead of "postal code not served"', async () => {
    const client = new LbvClient({
      fetchImpl: queuedFetch([], [() => json(cartJson), tooMany]),
      retryDelaysMs: [],
    });
    await expect(client.prepareCheckout('75011')).rejects.toBeInstanceOf(LbvRateLimitError);
  });

  it('reorder stops at the first 429 and lists what was not added', async () => {
    const calls: Call[] = [];
    const order = {
      id: 1,
      products: [1, 2, 3].map((n) => ({ product_id: n, quantity: 1, product: { id: n, name: `P${n}` } })),
    };
    const client = new LbvClient({
      fetchImpl: queuedFetch(calls, [() => json(order), () => json(cartJson), tooMany]),
      assumeLoggedIn: true,
      credentials: { email: 'a@example.com', password: 'x' },
      retryDelaysMs: [],
    });
    const result = await client.reorder('1');
    expect(result.added.map((a) => a.productId)).toEqual(['1']);
    expect(result.notAttempted.map((a) => a.productId)).toEqual(['2', '3']);
    expect(result.stoppedReason).toContain('rate-limiting');
    expect(result.cart).toBeNull();
    // order + 2 adds; no further adds and no cart re-read after the 429.
    expect(calls).toHaveLength(3);
  });

  it('reorder stops at its time budget and reports what is left', async () => {
    const order = {
      id: 1,
      products: [1, 2].map((n) => ({ product_id: n, quantity: 1, product: { id: n, name: `P${n}` } })),
    };
    const client = new LbvClient({
      fetchImpl: queuedFetch([], [() => json(order), () => json(cartJson)]),
      assumeLoggedIn: true,
      credentials: { email: 'a@example.com', password: 'x' },
    });
    const result = await client.reorder('1', { timeBudgetMs: -1 });
    expect(result.added).toEqual([]);
    expect(result.notAttempted.map((a) => a.productId)).toEqual(['1', '2']);
    expect(result.stoppedReason).toContain('time limit');
    expect(result.cart).toBeNull();
  });

  it('reorder keeps its per-item results when the final cart read fails', async () => {
    const order = { id: 1, products: [{ product_id: 1, quantity: 1, product: { id: 1, name: 'P1' } }] };
    const client = new LbvClient({
      fetchImpl: queuedFetch([], [() => json(order), () => json(cartJson), () => new Response('boom', { status: 500 })]),
      assumeLoggedIn: true,
      credentials: { email: 'a@example.com', password: 'x' },
    });
    const result = await client.reorder('1');
    expect(result.added.map((a) => a.productId)).toEqual(['1']);
    expect(result.cart).toBeNull();
    expect(result.stoppedReason).toBeNull();
  });

  it('reorder answers before its deadline when the final cart read hangs', async () => {
    const order = { id: 1, products: [{ product_id: 1, quantity: 1, product: { id: 1, name: 'P1' } }] };
    let n = 0;
    const fetchImpl = (async (_: unknown, init?: RequestInit) => {
      n += 1;
      if (n <= 2) return json(n === 1 ? order : cartJson);
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
      });
    }) as unknown as typeof fetch;
    const client = new LbvClient({ fetchImpl, assumeLoggedIn: true, credentials: { email: 'a@example.com', password: 'x' } });
    const t0 = Date.now();
    const result = await client.reorder('1', { deadlineMs: 80 });
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(result.added.map((a) => a.productId)).toEqual(['1']);
    expect(result.cart).toBeNull();
    expect(result.cartNote).toContain('view_cart');
  });

  it('reorder reports an add that timed out as uncertain, not as not attempted', async () => {
    const order = {
      id: 1,
      products: [1, 2].map((n) => ({ product_id: n, quantity: 1, product: { id: n, name: `P${n}` } })),
    };
    let n = 0;
    const fetchImpl = (async (_: unknown, init?: RequestInit) => {
      n += 1;
      if (n === 1) return json(order);
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
      });
    }) as unknown as typeof fetch;
    const client = new LbvClient({ fetchImpl, assumeLoggedIn: true, credentials: { email: 'a@example.com', password: 'x' } });
    const result = await client.reorder('1', { deadlineMs: 80 });
    expect(result.added).toEqual([]);
    expect(result.failed.map((f) => f.productId)).toEqual(['1']);
    expect(result.failed[0].reason).toContain('may or may not');
    expect(result.notAttempted.map((a) => a.productId)).toEqual(['2']);
    expect(result.stoppedReason).toContain('time limit');
  });

  it('caches postal coverage across clients', async () => {
    const calls: Call[] = [];
    const fetchImpl = queuedFetch(calls, [() => json({ city_name: 'Paris', is_covered: true })]);
    await new LbvClient({ fetchImpl }).getPostalCoverage('75011');
    await new LbvClient({ fetchImpl }).getPostalCoverage('75011');
    expect(calls).toHaveLength(1);
  });
});
