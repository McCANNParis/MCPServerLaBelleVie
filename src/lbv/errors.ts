/** Error types for the La Belle Vie client, so callers can distinguish causes. */

/** Thrown when login fails (bad credentials, CSRF rejection, blocked account). */
export class LbvAuthError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'LbvAuthError';
  }
}

/** Thrown when an API call returns a non-2xx status. Carries the parsed body. */
export class LbvApiError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    readonly body: unknown,
  ) {
    super(`La Belle Vie API ${status} on ${path}: ${describeBody(body)}`);
    this.name = 'LbvApiError';
  }
}

/**
 * Thrown when La Belle Vie answers 429 Too Many Requests (after any bounded
 * retry), or when this process's own request pacing would make a call wait too
 * long. The site's nginx applies a tight per-client limit and sends no
 * Retry-After header, so the message tells the model to slow down rather than
 * retry in a loop.
 */
export class LbvRateLimitError extends Error {
  constructor(
    readonly path: string,
    readonly retryAfterSeconds: number = DEFAULT_RATE_LIMIT_WAIT_SECONDS,
    message?: string,
  ) {
    super(
      message ??
        `La Belle Vie is rate-limiting requests right now. Wait about ${retryAfterSeconds} seconds before calling another La Belle Vie tool, and do not retry in a loop or call tools in parallel.`,
    );
    this.name = 'LbvRateLimitError';
  }
}

/** Suggested pause when the site gives no Retry-After. */
export const DEFAULT_RATE_LIMIT_WAIT_SECONDS = 30;

/**
 * Thrown when Cloudflare (not the site itself) refuses the request: a bot
 * challenge or a firewall block. Re-logging in cannot fix this, so it is never
 * treated as "logged out".
 */
export class LbvBlockedError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
  ) {
    super(
      `La Belle Vie's firewall refused the request (HTTP ${status}). This usually means the server's IP address is being treated as a bot; retrying will not help right away. Try again later, or run the server from another network.`,
    );
    this.name = 'LbvBlockedError';
  }
}

/** Thrown when La Belle Vie does not answer one request within the timeout. */
export class LbvTimeoutError extends Error {
  constructor(
    readonly path: string,
    readonly timeoutMs: number,
    /** False when the request was never sent (no time left); true when it was sent and cut off. */
    readonly dispatched = true,
  ) {
    super(
      dispatched
        ? `La Belle Vie did not answer ${path} within ${Math.round(timeoutMs / 1000)} s. Try again in a moment.`
        : `Not enough time was left in this call to send ${path} to La Belle Vie. Try again in a moment.`,
    );
    this.name = 'LbvTimeoutError';
  }
}

/**
 * Thrown when a tool call has used up its whole time budget across all its
 * La Belle Vie requests (see CALL_BUDGET_MS), before the platform would kill it.
 */
export class LbvBudgetError extends LbvTimeoutError {
  constructor(
    path: string,
    readonly budgetMs: number,
    dispatched = true,
  ) {
    super(path, budgetMs, dispatched);
    // A subclass of LbvTimeoutError, so code that stops early on a timeout
    // (reorder) handles it the same way; only the message differs.
    this.message = dispatched
      ? `La Belle Vie is slow right now: this request ran out of its ${Math.round(budgetMs / 1000)} s time limit before ${path} answered. The site may still have applied it: check the cart (view_cart) or favorites before repeating a change, then try again in a minute, one call at a time.`
      : `La Belle Vie is slow right now: this request ran out of its ${Math.round(budgetMs / 1000)} s time limit before ${path} could be sent. Earlier steps of this call may already have been applied: check the cart (view_cart) or favorites before repeating a change, then try again in a minute, one call at a time.`;
    this.name = 'LbvBudgetError';
  }
}

/** True for errors that mean "the site is limiting us", which callers must not hide. */
export function isUpstreamLimit(err: unknown): err is LbvRateLimitError | LbvBlockedError {
  return err instanceof LbvRateLimitError || err instanceof LbvBlockedError;
}

/** Thrown when a required session (login) is missing and no credentials exist. */
export class LbvNotAuthenticatedError extends Error {
  constructor(message = 'This action requires a logged-in session but no credentials are configured.') {
    super(message);
    this.name = 'LbvNotAuthenticatedError';
  }
}

/** Best-effort extraction of a human-readable error string from an API body. */
export function extractApiError(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') {
    return typeof body === 'string' ? summarizeText(body) : undefined;
  }
  const err = (body as Record<string, unknown>).error ?? (body as Record<string, unknown>).errors;
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object') {
    const first = Object.values(err as Record<string, unknown>).find((v) => typeof v === 'string');
    if (typeof first === 'string') return first;
  }
  return undefined;
}

/** Longest slice of a non-JSON body ever echoed into an error message. */
const MAX_TEXT_IN_ERROR = 120;

/**
 * Reduce a text body to something safe to show a model: an HTML error page
 * becomes its <title> (or its visible text), and everything is capped, so raw
 * upstream markup never ends up in a tool result.
 */
export function summarizeText(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (/^</.test(trimmed)) {
    const title = /<title[^>]*>([^<]*)<\/title>/i.exec(trimmed)?.[1]?.trim();
    const visible =
      title ||
      trimmed
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    return visible ? cap(visible) : 'HTML error page';
  }
  return cap(trimmed);
}

function cap(text: string): string {
  return text.length > MAX_TEXT_IN_ERROR ? text.slice(0, MAX_TEXT_IN_ERROR) + '…' : text;
}

function describeBody(body: unknown): string {
  const msg = extractApiError(body);
  if (msg) return msg;
  try {
    return typeof body === 'string' ? body.slice(0, 200) : JSON.stringify(body).slice(0, 200);
  } catch {
    return '<unparseable body>';
  }
}
