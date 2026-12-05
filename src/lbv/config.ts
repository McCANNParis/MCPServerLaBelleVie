/**
 * Static configuration for the La Belle Vie (Deleev) private API.
 *
 * These values were reverse-engineered from the live site. The CSRF salts are
 * baked into the site's JS bundle (APP.USER.csrfnamesalt / csrfvaluesalt) and
 * are appended to the hidden-input token values before the login POST — see
 * auth.ts. They can rotate if La Belle Vie redeploys their frontend; if login
 * starts failing with a CSRF-rejection response, re-check these against the
 * current bundle.
 */

export const BASE_URL = 'https://www.labellevie.com';
export const SEARCH_URL = 'https://search.deleev.com';

/** Algolia/Typesense-style index names used by the Deleev search backend. */
export const PRODUCTS_INDEX = 'prod_products_ecommerce';
export const RECIPES_INDEX = 'prod_recipes_recipes';

/** Required search params discovered empirically (search 400s without them). */
export const SEARCH_ALTERNATE = '1-9';
export const DEFAULT_PER_PAGE = 25;

/** CSRF salts appended to the login-form hidden inputs before POST /connexion. */
export const CSRF_NAME_SALT = '_wYuZjspTTCNvyoN4';
export const CSRF_VALUE_SALT = '_jDWPYFHUAkgy3RFte';

/**
 * The `source` field the site sends when adding a product to the basket.
 * Verified working value; the payload is `{product_id, quantity, source}`.
 */
export const DEFAULT_CART_SOURCE = 'search';

/** A realistic desktop browser UA — some endpoints gate on a browser-like UA. */
export const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

/** Default session TTL (seconds) for the cookie jar stored in KV/Redis. */
export const SESSION_TTL_SECONDS = 60 * 60 * 6; // 6 hours

/** Rolling TTL for a connected account record (refreshed on every use). */
export const CONNECTION_TTL_SECONDS = 60 * 60 * 24 * 90; // 90 days

/** Lifetime of a one-time connect link, and wrong-password attempts allowed. */
export const LINK_CODE_TTL_SECONDS = 60 * 10; // 10 minutes
export const LINK_MAX_ATTEMPTS = 5;

/** How long the in-memory category tree is trusted before re-fetching. */
export const CATEGORY_TREE_TTL_SECONDS = 60 * 60 * 8; // 8 hours

/**
 * Rate limiting. La Belle Vie's origin (nginx behind Cloudflare) answers 429
 * after about two quick requests and sends no Retry-After header; probes in
 * Dec 2026 showed roughly one request every 5–6 s as sustainable per client
 * IP. The client therefore paces itself and retries a 429 only briefly.
 */

/** Minimum spacing between two requests to the same host from this process. */
export const DEFAULT_MIN_REQUEST_INTERVAL_MS = 1500;

/**
 * A call that would have to queue longer than this for its pacing slot fails
 * fast with a rate-limit error instead of hanging the MCP request.
 */
export const MAX_PACING_WAIT_MS = 20_000;

/** Waits before each retry of a GET answered 429 (one entry per retry). */
export const DEFAULT_RATE_LIMIT_RETRY_DELAYS_MS = [3000, 6000];

/** Never wait longer than this for one retry, even if Retry-After asks for more. */
export const MAX_RETRY_DELAY_MS = 10_000;

/** One upstream round trip is aborted after this long, so a hung request cannot outlive the route. */
export const REQUEST_TIMEOUT_MS = 15_000;

/**
 * Total time one tool call may spend on La Belle Vie requests (pacing waits,
 * retries and round trips together). Kept under the route's 60 s maxDuration,
 * so a slow call ends with a tool error, and its cookie jar is still saved,
 * instead of being killed by the platform.
 */
export const CALL_BUDGET_MS = 50_000;

/**
 * The most LBV_CALL_BUDGET_MS may be on Vercel: the route's 60 s cap minus
 * time to return the error and save the cookie jar.
 */
export const MAX_CALL_BUDGET_MS = 55_000;

/**
 * Read LBV_CALL_BUDGET_MS (operators/tests), else CALL_BUDGET_MS. On Vercel it
 * is capped at MAX_CALL_BUDGET_MS, so a typo cannot let the platform kill a
 * call before its reply and jar save.
 */
export function callBudgetMs(): number {
  const raw = process.env.LBV_CALL_BUDGET_MS;
  const n = raw === undefined || raw === '' ? NaN : Number(raw);
  // Whole milliseconds: AbortSignal.timeout refuses a fractional delay.
  const budget = Number.isFinite(n) && n >= 1 ? Math.floor(n) : CALL_BUDGET_MS;
  return process.env.VERCEL ? Math.min(budget, MAX_CALL_BUDGET_MS) : budget;
}

/** How long a postal code's coverage info is reused before re-asking the site. */
export const POSTAL_COVERAGE_TTL_SECONDS = 60 * 60; // 1 hour

/** Read LBV_MIN_REQUEST_INTERVAL_MS (operators/tests), else the default. */
export function minRequestIntervalMs(): number {
  const raw = process.env.LBV_MIN_REQUEST_INTERVAL_MS;
  const n = raw === undefined || raw === '' ? NaN : Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_MIN_REQUEST_INTERVAL_MS;
}

/**
 * reorder stops sending products after this long, so it always answers within
 * the route's maxDuration (60 s) with what was added and what remains.
 */
export const REORDER_TIME_BUDGET_MS = 40_000;

/**
 * Hard deadline for a whole reorder, applied to every upstream request it
 * makes (pacing, retries, fetches, login), leaving room under maxDuration to
 * return the report.
 */
export const REORDER_DEADLINE_MS = 52_000;
