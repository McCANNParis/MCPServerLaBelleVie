import { CookieJar } from 'tough-cookie';
import {
  BASE_URL,
  DEFAULT_RATE_LIMIT_RETRY_DELAYS_MS,
  MAX_PACING_WAIT_MS,
  MAX_RETRY_DELAY_MS,
  REQUEST_TIMEOUT_MS,
  USER_AGENT,
  callBudgetMs,
  minRequestIntervalMs,
} from './config';
import { BUILT_IN_SALTS, type CsrfSalts, cachedBundleSalts, currentSalts, discoverSalts } from './csrf';
import {
  LbvApiError,
  LbvAuthError,
  LbvBlockedError,
  LbvBudgetError,
  LbvNotAuthenticatedError,
  LbvRateLimitError,
  LbvTimeoutError,
  extractApiError,
  isUpstreamLimit,
} from './errors';

export interface Credentials {
  email: string;
  password: string;
}

export interface LbvHttpOptions {
  /** Pre-existing cookie jar (e.g. hydrated from the session store). */
  jar?: CookieJar;
  /** Injectable fetch, for tests. Defaults to the global fetch. */
  fetchImpl?: typeof fetch;
  /** Credentials used for the initial login and for auto re-login on 4xx. */
  credentials?: Credentials;
  /**
   * Trust a hydrated jar as already-authenticated: skips the eager login
   * handshake in ensureLoggedIn(). The reactive re-login-on-4xx still covers
   * the case where that trust turns out to be wrong.
   */
  assumeLoggedIn?: boolean;
  /** Override the base site URL (tests). */
  baseUrl?: string;
  /**
   * Minimum spacing between requests to one host, shared by every client in
   * this process. Defaults to LBV_MIN_REQUEST_INTERVAL_MS or 1500 ms.
   */
  minIntervalMs?: number;
  /** Waits before each retry of a GET answered 429. [] disables retries. */
  retryDelaysMs?: number[];
  /** Injectable sleep, for tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Abort one round trip after this long (default REQUEST_TIMEOUT_MS). */
  requestTimeoutMs?: number;
  /**
   * Total time this client may spend on requests, counted from construction
   * (default LBV_CALL_BUDGET_MS or 50 s). One client serves one tool call, so
   * this keeps a whole tool call under the route's time limit.
   */
  callBudgetMs?: number;
}

interface RequestOptions {
  /** Form fields; sets Content-Type to x-www-form-urlencoded. */
  form?: Record<string, string | number>;
  /** JSON body (Backbone.sync style); sets Content-Type to application/json. */
  json?: unknown;
  headers?: Record<string, string>;
  accept?: string;
  /** When false, do not send the XHR header / send a browser-like Accept. */
  xhr?: boolean;
  /** Internal: prevents infinite auto re-login loops. */
  _isRetry?: boolean;
  /** When false, send no cookies and keep none from the answer (static files). */
  cookies?: boolean;
}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// --- Process-wide pacing -------------------------------------------------------
// withClient builds a fresh client per tool call, so the schedule lives at module
// level: every client in this process shares one queue per host. Each request
// reserves the next free slot, so concurrent tool calls are spaced out too.
const nextSlotAt = new Map<string, number>();
const lastDispatchAt = new Map<string, number>();

async function pace(
  url: string,
  intervalMs: number,
  sleep: (ms: number) => Promise<void>,
  deadlineAt: number | null = null,
  onDeadline: () => Error = () => new LbvTimeoutError(new URL(url).pathname, 0, false),
): Promise<void> {
  if (intervalMs <= 0) return;
  const host = new URL(url).host;
  const now = Date.now();
  const slot = Math.max(now, nextSlotAt.get(host) ?? 0);
  const wait = slot - now;
  // Don't reserve a slot the caller could not use before its deadline.
  if (deadlineAt !== null && slot >= deadlineAt) throw onDeadline();
  if (wait > MAX_PACING_WAIT_MS) {
    throw new LbvRateLimitError(
      new URL(url).pathname,
      Math.ceil(wait / 1000),
      `Too many La Belle Vie requests are queued on this server right now. Wait about ${Math.ceil(wait / 1000)} seconds, then make one call at a time.`,
    );
  }
  nextSlotAt.set(host, slot + intervalMs);
  if (wait > 0) await sleep(wait);
  // An event-loop stall can wake several reservations at once. Re-check the
  // time since the last dispatch after every sleep; the final check and the
  // update below have no await between them, so no other continuation can
  // dispatch in between and overdue requests are spaced out again.
  let gap = (lastDispatchAt.get(host) ?? 0) + intervalMs - Date.now();
  while (gap > 0) {
    // Never sleep past the caller's deadline: fail now instead, and give back
    // the slot (when no one has queued behind it) so no one waits for it.
    if (deadlineAt !== null && Date.now() + gap >= deadlineAt) {
      if (nextSlotAt.get(host) === slot + intervalMs) nextSlotAt.set(host, slot);
      throw onDeadline();
    }
    await sleep(gap);
    gap = (lastDispatchAt.get(host) ?? 0) + intervalMs - Date.now();
  }
  lastDispatchAt.set(host, Date.now());
}

/** Test seam: forget the pacing schedule. */
export function resetPacingForTests(): void {
  nextSlotAt.clear();
  lastDispatchAt.clear();
}

/** Parse Retry-After (seconds or HTTP date) into milliseconds, if present. */
export function retryAfterMs(res: Response): number | undefined {
  const raw = res.headers.get('retry-after');
  if (!raw) return undefined;
  const secs = Number(raw);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const at = Date.parse(raw);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

/**
 * A refusal from Cloudflare itself (bot challenge, firewall rule), as opposed
 * to the site behind it. Every response carries `server: cloudflare`, so that
 * header alone proves nothing: look for `cf-mitigated` or Cloudflare's own
 * block/challenge page.
 */
async function isCloudflareBlock(res: Response): Promise<boolean> {
  if (res.headers.has('cf-mitigated')) return true;
  if (res.status !== 403 && res.status !== 503) return false;
  if (!(res.headers.get('content-type') ?? '').includes('text/html')) return false;
  const text = await res.clone().text().catch(() => '');
  return /cf-error-details|Attention Required! \| Cloudflare|Just a moment\.\.\.|challenge-platform|cf-browser-verification/i.test(
    text,
  );
}

/**
 * A few endpoints (promo verification, profile, addresses) answer a logged-out
 * request with a 400 whose body asks the user to log in ("Connectez-vous…").
 * Only that 400 means "logged out"; any other 400 is the request itself.
 */
async function isLoggedOut400(res: Response): Promise<boolean> {
  if (res.status !== 400) return false;
  const text = await res.clone().text().catch(() => '');
  return /connectez[- ]vous|non connect|not logged in|login required/i.test(text);
}

/** A 3xx is how this site answers a logged-out request on most endpoints. */
function isRedirect(res: Response): boolean {
  return res.status >= 300 && res.status < 400;
}

/** Parse the `csrfname`/`csrfvalue` hidden inputs from a rendered page. */
export function parseCsrf(html: string): { csrfname: string; csrfvalue: string } {
  const csrfname =
    /name=["']csrfname["'][^>]*\svalue=["']([^"']*)["']/i.exec(html)?.[1] ??
    /\svalue=["']([^"']*)["'][^>]*name=["']csrfname["']/i.exec(html)?.[1];
  const csrfvalue =
    /name=["']csrfvalue["'][^>]*\svalue=["']([^"']*)["']/i.exec(html)?.[1] ??
    /\svalue=["']([^"']*)["'][^>]*name=["']csrfvalue["']/i.exec(html)?.[1];
  if (!csrfname || !csrfvalue) {
    throw new LbvAuthError('Could not locate CSRF tokens on the login page.');
  }
  return { csrfname, csrfvalue };
}

/** Append the static bundle salts to the raw hidden-input CSRF values. */
export function saltCsrf(
  tokens: { csrfname: string; csrfvalue: string },
  salts: Pick<CsrfSalts, 'name' | 'value'> = BUILT_IN_SALTS,
): {
  csrfname: string;
  csrfvalue: string;
} {
  return {
    csrfname: tokens.csrfname + salts.name,
    csrfvalue: tokens.csrfvalue + salts.value,
  };
}

/**
 * Thin transport around fetch that persists cookies in a tough-cookie jar,
 * performs the La Belle Vie login handshake, and transparently re-logs-in +
 * retries once when an authenticated call fails with a 4xx or a redirect.
 */
export class LbvHttp {
  readonly jar: CookieJar;
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;
  private credentials?: Credentials;
  private loggedIn = false;
  private readonly minIntervalMs: number;
  private readonly retryDelaysMs: number[];
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly requestTimeoutMs: number;
  /** Absolute time (ms since epoch) after which no request is started or awaited; null = none. */
  private deadlineAt: number | null = null;
  /** The whole call's budget and when it runs out (ms since epoch). */
  private readonly budgetMs: number;
  private readonly callDeadlineAt: number;

  constructor(opts: LbvHttpOptions = {}) {
    this.jar = opts.jar ?? new CookieJar();
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.baseUrl = opts.baseUrl ?? BASE_URL;
    this.credentials = opts.credentials;
    this.loggedIn = opts.assumeLoggedIn ?? false;
    this.minIntervalMs = opts.minIntervalMs ?? minRequestIntervalMs();
    this.retryDelaysMs = opts.retryDelaysMs ?? DEFAULT_RATE_LIMIT_RETRY_DELAYS_MS;
    this.sleep = opts.sleep ?? realSleep;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
    // Whole milliseconds: AbortSignal.timeout refuses a fractional delay.
    this.budgetMs = Math.floor(opts.callBudgetMs ?? callBudgetMs());
    this.callDeadlineAt = Date.now() + this.budgetMs;
  }

  /**
   * Bound every request (pacing, retries, fetches, automatic login) by an
   * absolute deadline, so a long tool call can return its partial results
   * before the route's time limit. Pass null to clear it.
   */
  setDeadline(at: number | null): void {
    this.deadlineAt = at;
  }

  /** The earlier of the scoped deadline (setDeadline) and the call budget. */
  private effectiveDeadline(): number {
    return this.deadlineAt === null ? this.callDeadlineAt : Math.min(this.deadlineAt, this.callDeadlineAt);
  }

  /** Milliseconds left before the effective deadline. */
  private remainingMs(): number {
    return this.effectiveDeadline() - Date.now();
  }

  /** The timeout error for hitting the effective deadline: the budget's own when it is the limit. */
  private deadlineError(path: string, timeoutMs: number, dispatched: boolean): LbvTimeoutError {
    const budgetIsLimit = this.deadlineAt === null || this.callDeadlineAt <= this.deadlineAt;
    return budgetIsLimit
      ? new LbvBudgetError(path, this.budgetMs, dispatched)
      : new LbvTimeoutError(path, timeoutMs, dispatched);
  }

  hasCredentials(): boolean {
    return !!this.credentials;
  }

  setCredentials(creds: Credentials): void {
    this.credentials = creds;
  }

  private resolveUrl(path: string): string {
    return path.startsWith('http') ? path : this.baseUrl + path;
  }

  private async applyCookies(url: string, headers: Headers): Promise<void> {
    const cookie = await this.jar.getCookieString(url);
    if (cookie) headers.set('cookie', cookie);
  }

  private async storeCookies(url: string, res: Response): Promise<void> {
    const setCookies =
      typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const sc of setCookies) {
      try {
        await this.jar.setCookie(sc, url);
      } catch {
        // Ignore cookies the jar rejects (e.g. wrong domain).
      }
    }
  }

  /** Perform a raw request, applying/storing cookies and auto re-login. */
  async request(method: string, path: string, opts: RequestOptions = {}): Promise<Response> {
    const url = this.resolveUrl(path);
    const headers = new Headers(opts.headers);
    headers.set('user-agent', USER_AGENT);
    const xhr = opts.xhr ?? true;
    if (xhr) headers.set('x-requested-with', 'XMLHttpRequest');
    if (!headers.has('accept')) {
      headers.set(
        'accept',
        opts.accept ??
          (xhr
            ? 'application/json, text/javascript, */*; q=0.01'
            : 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'),
      );
    }
    if (!headers.has('accept-language')) headers.set('accept-language', 'fr-FR,fr;q=0.9,en;q=0.8');
    if (!headers.has('referer')) headers.set('referer', this.baseUrl + '/');

    let body: string | undefined;
    if (opts.form) {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(opts.form)) params.set(k, String(v));
      body = params.toString();
      headers.set('content-type', 'application/x-www-form-urlencoded; charset=UTF-8');
    } else if (opts.json !== undefined) {
      body = JSON.stringify(opts.json);
      headers.set('content-type', 'application/json; charset=UTF-8');
    }

    let res = await this.send(method, url, path, headers, body, opts.cookies !== false);

    const isAuthEndpoint = path.includes('/connexion');
    // Logged-out JSON and page endpoints redirect to `/` rather than answering
    // 401, so a redirect counts as "unauthenticated" too. A plain 400 does
    // not: it is the site rejecting the request itself (bad id, invalid code),
    // and a login plus retry would only spend three more paced requests on it.
    // The exception is the 400 that asks the user to log in (isLoggedOut400).
    // login() issues its own requests with _isRetry, so the handshake can
    // never recurse here.
    const looksUnauthenticated =
      isRedirect(res) || res.status === 401 || res.status === 403 || (await isLoggedOut400(res));
    if (looksUnauthenticated && !opts._isRetry && !isAuthEndpoint && this.credentials) {
      const relogged = await this.login().then(
        () => true,
        (err: unknown) => {
          // Being rate-limited or timed out mid-login is not "bad credentials": surface it.
          if (isUpstreamLimit(err) || err instanceof LbvTimeoutError) throw err;
          return false;
        },
      );
      if (relogged) {
        await res.body?.cancel().catch(() => undefined);
        return this.request(method, path, { ...opts, _isRetry: true });
      }
    }
    res = await this.settle(res);
    return res;
  }

  /**
   * One paced round trip, retrying a 429 on GET after a short wait (at most
   * retryDelaysMs.length times, each wait capped). Writes are never retried:
   * a cart or favorites change must not be applied twice. A 429 that survives
   * the retries, or a Cloudflare block, throws a typed error.
   */
  private async send(
    method: string,
    url: string,
    path: string,
    headers: Headers,
    body: string | undefined,
    withCookies = true,
  ): Promise<Response> {
    const retries = method === 'GET' ? this.retryDelaysMs : [];
    for (let attempt = 0; ; attempt++) {
      if (withCookies) await this.applyCookies(url, headers);
      // Nothing may be awaited between pacing and the fetch, or the recorded
      // dispatch time drifts from the real one.
      await pace(url, this.minIntervalMs, this.sleep, this.effectiveDeadline(), () =>
        this.deadlineError(path, 0, false),
      );
      const remaining = this.remainingMs();
      if (remaining <= 0) throw this.deadlineError(path, 0, false);
      const timeoutMs = Math.min(this.requestTimeoutMs, remaining);
      // Decided before dispatch: when both limits are equal, the deadline wins,
      // so the caller still gets the "check before repeating" message.
      const deadlineLimits = remaining <= this.requestTimeoutMs;
      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          method,
          headers,
          body,
          redirect: 'manual',
          // Bound every round trip, so a hung upstream cannot run a tool call
          // past the route's time limit.
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
          throw this.abortError(path, timeoutMs, deadlineLimits);
        }
        throw err;
      }
      if (withCookies) await this.storeCookies(url, res);

      if (await isCloudflareBlock(res)) throw new LbvBlockedError(res.status, path);
      if (res.status !== 429) {
        // A redirect or 401/403 is judged on its status alone, so request() can
        // start a re-login without waiting for the body; it settles it later.
        if (isRedirect(res) || res.status === 401 || res.status === 403) {
          this.unsettled.set(res, { path, timeoutMs, deadlineLimits });
          return res;
        }
        return this.buffer(res, path, timeoutMs, deadlineLimits);
      }

      const hinted = retryAfterMs(res);
      await res.body?.cancel().catch(() => undefined);
      const base = hinted ?? retries[attempt];
      if (attempt >= retries.length || base === undefined || base > MAX_RETRY_DELAY_MS) {
        throw new LbvRateLimitError(
          path,
          hinted !== undefined ? Math.max(1, Math.ceil(hinted / 1000)) : undefined,
        );
      }
      // Jitter so parallel callers don't retry in lockstep.
      const wait = base + Math.floor(Math.random() * 500);
      // No retry that could not finish before the deadline: report the 429 now.
      if (wait >= this.remainingMs()) {
        throw new LbvRateLimitError(path, Math.max(1, Math.ceil(base / 1000)));
      }
      await this.sleep(wait);
    }
  }

  /**
   * Read the body while the request's abort signal still guards it, so a body
   * that stalls past the deadline ends with the same typed error as a stalled
   * fetch (callers such as reorder rely on LbvTimeoutError), not a bare abort.
   */
  private async buffer(
    res: Response,
    path: string,
    timeoutMs: number,
    deadlineLimits: boolean,
  ): Promise<Response> {
    const init = { status: res.status, statusText: res.statusText, headers: res.headers };
    if ([101, 204, 205, 304].includes(res.status)) return new Response(null, init);
    try {
      return new Response(await res.arrayBuffer(), init);
    } catch (err) {
      if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        throw this.abortError(path, timeoutMs, deadlineLimits);
      }
      throw err;
    }
  }

  /** Responses send() returned before reading their body (see send). */
  private readonly unsettled = new WeakMap<
    Response,
    { path: string; timeoutMs: number; deadlineLimits: boolean }
  >();

  /** Read the body of a response send() left unread, under the same rules as buffer(). */
  private async settle(res: Response): Promise<Response> {
    const pending = this.unsettled.get(res);
    if (!pending) return res;
    this.unsettled.delete(res);
    if (isRedirect(res)) {
      // A redirect that survived recovery means "logged out", whatever its
      // body says: drop the body so callers classify it from the status alone.
      await res.body?.cancel().catch(() => undefined);
      return new Response(null, { status: res.status, statusText: res.statusText, headers: res.headers });
    }
    return this.buffer(res, pending.path, pending.timeoutMs, pending.deadlineLimits);
  }

  /** The typed error for an aborted fetch or body read. */
  private abortError(path: string, timeoutMs: number, deadlineLimits: boolean): Error {
    // Cut short by the deadline rather than by the per-request timeout.
    return deadlineLimits ? this.deadlineError(path, timeoutMs, true) : new LbvTimeoutError(path, timeoutMs);
  }

  /** Log in via POST /connexion using the verified CSRF handshake. */
  async login(creds?: Credentials): Promise<void> {
    const c = creds ?? this.credentials;
    if (!c) throw new LbvAuthError('No credentials provided for login.');

    // 1. Fetch a page to obtain a PHPSESSID and the current CSRF hidden inputs.
    const pageRes = await this.request('GET', '/', { xhr: false, _isRetry: true });
    const html = await pageRes.text();
    const tokens = parseCsrf(html);
    const salts = currentSalts(html);
    try {
      await this.postLogin(c, saltCsrf(tokens, salts));
    } catch (err) {
      if (!(err instanceof LbvAuthError)) throw err;
      // The salts may have changed with a site redeploy: look for them in the
      // site's JS (at most once a day per process) and retry only if they differ.
      // Bundle reads never start a login of their own and never touch the
      // session cookies this login depends on.
      const found = await discoverSalts(html, this.baseUrl + '/', (url) => this.readBundle(url));
      // Another login in this process may have cached newer salts meanwhile,
      // even when this page carries (stale) inline ones.
      const fresh = found ?? cachedBundleSalts();
      if (!fresh || (fresh.name === salts.name && fresh.value === salts.value)) throw err;
      await this.postLogin(c, saltCsrf(tokens, fresh));
    }
  }

  /** GET a static script: no login on failure, no cookies sent or kept. */
  readBundle(url: string): Promise<string> {
    return this.getText(url, { _isRetry: true, cookies: false });
  }

  /** 2. POST the login form. Success = 2xx and no `error` in the JSON body. */
  private async postLogin(c: Credentials, salted: { csrfname: string; csrfvalue: string }): Promise<void> {
    const res = await this.request('POST', '/connexion', {
      form: {
        email: c.email,
        password: c.password,
        csrfname: salted.csrfname,
        csrfvalue: salted.csrfvalue,
        show_cart_modal: 0,
      },
      _isRetry: true,
    });
    const text = await res.text();
    let data: unknown;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = text;
    }
    const apiError = extractApiError(data);
    if (!res.ok || apiError) {
      this.loggedIn = false;
      throw new LbvAuthError(apiError ?? `Login failed (HTTP ${res.status}).`, res.status);
    }
    this.loggedIn = true;
  }

  /** Ensure a session exists; log in if we have credentials and aren't yet in. */
  async ensureLoggedIn(): Promise<void> {
    if (this.loggedIn) return;
    if (!this.credentials) throw new LbvNotAuthenticatedError();
    await this.login();
  }

  private async parseJson<T>(res: Response, path: string): Promise<T> {
    // A redirect that survived the auto re-login means the session is gone.
    if (isRedirect(res)) throw new LbvNotAuthenticatedError();
    const text = await res.text();
    let data: unknown;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = text;
    }
    if (!res.ok) throw new LbvApiError(res.status, path, data);
    return data as T;
  }

  async getJson<T = unknown>(path: string, opts: RequestOptions = {}): Promise<T> {
    const res = await this.request('GET', path, opts);
    return this.parseJson<T>(res, path);
  }

  async postJson<T = unknown>(
    path: string,
    form: Record<string, string | number>,
    opts: RequestOptions = {},
  ): Promise<T> {
    const res = await this.request('POST', path, { ...opts, form });
    return this.parseJson<T>(res, path);
  }

  async deleteJson<T = unknown>(
    path: string,
    form: Record<string, string | number>,
    opts: RequestOptions = {},
  ): Promise<T> {
    const res = await this.request('DELETE', path, { ...opts, form });
    return this.parseJson<T>(res, path);
  }

  /**
   * POST/PUT/DELETE with an optional JSON body, parsed like getJson. Distinct
   * from postJson/deleteJson, which keep the cart's form encoding.
   */
  async sendJson<T = unknown>(
    method: 'POST' | 'PUT' | 'DELETE',
    path: string,
    body?: unknown,
    opts: RequestOptions = {},
  ): Promise<T> {
    const res = await this.request(method, path, { ...opts, json: body });
    return this.parseJson<T>(res, path);
  }

  /**
   * GET a server-rendered page as text. Sends a browser-like Accept and no XHR
   * header unless `xhr: true` is passed (some pages then answer with a smaller
   * fragment of the same markup). A leftover redirect means "logged out".
   */
  async getText(path: string, opts: RequestOptions = {}): Promise<string> {
    const res = await this.request('GET', path, { ...opts, xhr: opts.xhr ?? false });
    if (isRedirect(res)) throw new LbvNotAuthenticatedError();
    const text = await res.text();
    if (!res.ok) throw new LbvApiError(res.status, path, text);
    return text;
  }

  /** Serialize the cookie jar for persistence in the session store. */
  serializeJar(): unknown {
    return this.jar.toJSON();
  }
}

/** Rebuild an LbvHttp from a serialized jar (from the session store). */
export function hydrateHttp(
  serializedJar: unknown | null,
  opts: Omit<LbvHttpOptions, 'jar'> = {},
): LbvHttp {
  let jar: CookieJar | undefined;
  if (serializedJar) {
    try {
      jar = CookieJar.fromJSON(serializedJar as never);
    } catch {
      jar = undefined;
    }
  }
  return new LbvHttp({ ...opts, jar });
}
