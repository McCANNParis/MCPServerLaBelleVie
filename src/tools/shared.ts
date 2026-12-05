import type { CallToolResult, ServerContext } from '@modelcontextprotocol/server';
import { getPublicOrigin } from 'mcp-handler';
import { hasConnection } from '../connections';
import { identityFor } from '../identity';
import {
  LbvApiError,
  LbvAuthError,
  LbvBlockedError,
  LbvNotAuthenticatedError,
  LbvRateLimitError,
} from '../lbv/errors';

/** Friendly nudge when an account action is attempted before connecting. */
export function notConnected(): CallToolResult {
  const message =
    'Your La Belle Vie account is not connected yet. Call connect_account to get a one-time secure link — your password is never sent through this chat.';
  // Structured too: every tool declares an outputSchema, and the SDK rejects a
  // successful result without structuredContent.
  return ok(message, { connected: false, message });
}

/** Wrap a tool body with the connection gate and consistent error formatting. */
export async function runTool(
  requiresAuth: boolean,
  identity: string,
  body: () => Promise<CallToolResult>,
): Promise<CallToolResult> {
  if (requiresAuth && !(await hasConnection(identity))) return notConnected();
  try {
    return await body();
  } catch (err) {
    if (err instanceof LbvNotAuthenticatedError) return notConnected();
    // Already worded for the model (wait, don't loop); no status prefix needed.
    if (err instanceof LbvRateLimitError || err instanceof LbvBlockedError) return fail(err.message);
    if (err instanceof LbvAuthError) return fail(`Login failed: ${err.message}`);
    if (err instanceof LbvApiError) return fail(`La Belle Vie API error (${err.status}): ${err.message}`);
    return fail(err instanceof Error ? err.message : String(err));
  }
}

export function ok(text: string, structuredContent?: Record<string, unknown>): CallToolResult {
  return structuredContent
    ? { content: [{ type: 'text', text }], structuredContent }
    : { content: [{ type: 'text', text }] };
}

export function fail(message: string): CallToolResult {
  return { content: [{ type: 'text', text: `Error: ${message}` }], isError: true };
}

export function euro(v: number | null): string {
  return v === null ? '—' : `€${v.toFixed(2)}`;
}

/** One line per order/favorites product: id, name, quantity, price, unit, availability. */
export function productLine(p: {
  productId: string;
  name: string | null;
  quantity: number;
  price: number | null;
  unit: string | null;
  available: boolean | null;
}): string {
  const unit = p.unit ? ` / ${p.unit}` : '';
  const availability = p.available === false ? ' — UNAVAILABLE' : '';
  return `• [${p.productId}] ${p.name ?? '(unnamed)'} ×${p.quantity} — ${euro(p.price)}${unit}${availability}`;
}

/** Caller identity for this tool call; falls back to the static-token identity. */
export function identityOf(ctx: ServerContext): string {
  return identityFor(ctx.http?.authInfo);
}

/**
 * Public origin of the server as the client actually reached it (localhost in
 * dev, the deployment URL behind Vercel's proxy), so connect links point back
 * at this server. `ctx.http.req` is absent on non-HTTP transports (the
 * in-process tests), where local dev is the only sensible guess.
 */
export function originOf(ctx: ServerContext): string {
  const req = ctx.http?.req;
  return req ? getPublicOrigin(req) : 'http://localhost:3000';
}

/** Annotations shared by tools that only read from labellevie.com. */
export const READ_ONLY_REMOTE = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;
