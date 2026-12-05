import { timingSafeEqual } from 'node:crypto';
import DescopeClient from '@descope/node-sdk';
import type { AuthInfo } from '@modelcontextprotocol/server';

/**
 * Dual authentication for the MCP endpoint.
 *
 * 1. Static bearer (`LBV_API_TOKEN`) — used by the `lbv` CLI. Constant-time
 *    comparison, no network call.
 * 2. Descope OAuth access token — used by Claude Desktop / claude.ai custom
 *    connectors. The real security boundary is the server-side, fail-closed
 *    single-user allowlist: whatever Descope's flows allow, only a token
 *    identifying the allow-listed user — by `email` claim (`LBV_ALLOWED_EMAIL`)
 *    or by `sub` user id (`LBV_ALLOWED_SUBJECT`) — is accepted. Scopes are
 *    synthesized post-allowlist, never read from the token, so
 *    `requiredScopes: ['groceries']` keeps working for both paths.
 */

const GROCERIES_SCOPE = 'groceries';
const DEFAULT_DESCOPE_BASE_URL = 'https://api.descope.com';

/** Issuer URL for RFC 9728 protected-resource metadata; undefined when OAuth is not configured. */
export function descopeIssuerUrl(): string | undefined {
  const projectId = process.env.DESCOPE_PROJECT_ID;
  const base = process.env.DESCOPE_BASE_URL || DEFAULT_DESCOPE_BASE_URL;
  return projectId ? `${base}/v1/apps/${projectId}` : undefined;
}

/** True when the OAuth path is fully configured (project + at least one allowlist key). */
export function hasOAuthConfig(): boolean {
  return Boolean(
    process.env.DESCOPE_PROJECT_ID &&
      (process.env.LBV_ALLOWED_EMAIL || process.env.LBV_ALLOWED_SUBJECT),
  );
}

/** Constant-time bearer-token comparison. */
function tokenMatches(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Named CLI tokens from LBV_API_TOKENS ("alice:token1,bob:token2"). Each name
 * becomes its own caller identity, so each person connects their own La Belle
 * Vie account and one token can be revoked by removing its entry. A malformed
 * list (bad name, short token, duplicate name or token) is rejected as a
 * whole, so a typo can never make a token match the wrong person.
 */
const TOKEN_NAME = /^[A-Za-z0-9_-]{1,40}$/;
const MIN_TOKEN_LENGTH = 16;

export function parseNamedTokens(raw: string | undefined): { tokens: Map<string, string>; error?: string } {
  const tokens = new Map<string, string>(); // name -> token
  if (!raw || !raw.trim()) return { tokens };
  const seen = new Set<string>();
  for (const entry of raw.split(',').map((e) => e.trim()).filter(Boolean)) {
    const sep = entry.indexOf(':');
    const name = sep > 0 ? entry.slice(0, sep).trim() : '';
    const token = sep > 0 ? entry.slice(sep + 1).trim() : '';
    if (!TOKEN_NAME.test(name)) return { tokens: new Map(), error: 'LBV_API_TOKENS has an entry without a valid name (letters, digits, - or _).' };
    if (token.length < MIN_TOKEN_LENGTH) return { tokens: new Map(), error: `LBV_API_TOKENS: the token for "${name}" is shorter than ${MIN_TOKEN_LENGTH} characters.` };
    if (tokens.has(name)) return { tokens: new Map(), error: `LBV_API_TOKENS: the name "${name}" appears twice.` };
    if (seen.has(token) || token === process.env.LBV_API_TOKEN) {
      return { tokens: new Map(), error: `LBV_API_TOKENS: the token for "${name}" is used more than once.` };
    }
    seen.add(token);
    tokens.set(name, token);
  }
  return { tokens };
}

/** Number of usable named tokens, and the configuration error if the list is rejected. */
export function namedTokenStatus(): { count: number; error?: string } {
  const { tokens, error } = parseNamedTokens(process.env.LBV_API_TOKENS);
  return { count: tokens.size, error };
}

function verifyStaticToken(bearerToken: string): AuthInfo | undefined {
  const expected = process.env.LBV_API_TOKEN;
  if (expected && tokenMatches(bearerToken, expected)) {
    return { token: bearerToken, scopes: [GROCERIES_SCOPE], clientId: 'lbv-agent' };
  }
  const { tokens, error } = parseNamedTokens(process.env.LBV_API_TOKENS);
  if (error) console.error(`Named tokens disabled: ${error}`);
  // Compare against every entry, without stopping at the first match, so the
  // time taken does not reveal which entry matched.
  let matched: string | undefined;
  for (const [name, token] of tokens) {
    if (tokenMatches(bearerToken, token) && matched === undefined) matched = name;
  }
  if (matched === undefined) return undefined;
  return {
    token: bearerToken,
    scopes: [GROCERIES_SCOPE],
    clientId: `lbv-agent:${matched}`,
    extra: { tokenName: matched },
  };
}

type Descope = ReturnType<typeof DescopeClient>;

// Module-level singleton so warm serverless invocations reuse the client (and
// its JWKS cache). Keyed by project id in case env changes between tests.
let descopeClient: Descope | undefined;
let descopeClientProjectId: string | undefined;

function getDescopeClient(): Descope | undefined {
  const projectId = process.env.DESCOPE_PROJECT_ID;
  if (!projectId) return undefined;
  if (!descopeClient || descopeClientProjectId !== projectId) {
    descopeClient = DescopeClient({
      projectId,
      baseUrl: process.env.DESCOPE_BASE_URL || DEFAULT_DESCOPE_BASE_URL,
    });
    descopeClientProjectId = projectId;
  }
  return descopeClient;
}

export function resetDescopeClientForTests(): void {
  descopeClient = undefined;
  descopeClientProjectId = undefined;
}

/**
 * The `email` claim is guaranteed by construction: the inbound app's attribute
 * scope maps token claim `email` ← user.email in the Descope console.
 */
function extractEmail(token: Record<string, unknown>): string | undefined {
  const email = token.email;
  if (typeof email !== 'string' || email.length === 0) return undefined;
  return email.toLowerCase();
}

async function verifyDescopeToken(bearerToken: string): Promise<AuthInfo | undefined> {
  const client = getDescopeClient();
  const allowedEmail = process.env.LBV_ALLOWED_EMAIL?.toLowerCase();
  const allowedSubject = process.env.LBV_ALLOWED_SUBJECT;
  if (!client || (!allowedEmail && !allowedSubject)) return undefined; // unconfigured ⇒ fail closed
  try {
    const authInfo = await client.validateSession(bearerToken); // throws on invalid/expired
    const token = authInfo.token as Record<string, unknown>;
    const email = extractEmail(token);
    // Either key independently identifies the single allowed user: the email
    // claim (when the attribute scope delivered it) or the immutable Descope
    // user id in `sub` (present on every token, so DCR clients whose grants
    // omit the email claim still pass).
    const emailAllowed = Boolean(allowedEmail && email === allowedEmail);
    const subjectAllowed = Boolean(allowedSubject && token.sub === allowedSubject);
    if (!emailAllowed && !subjectAllowed) return undefined; // wrong or unidentifiable user ⇒ reject
    return {
      token: bearerToken,
      scopes: [GROCERIES_SCOPE], // synthesized post-allowlist, NOT read from the token
      clientId: typeof token.azp === 'string' ? token.azp : 'descope-client',
      expiresAt: typeof token.exp === 'number' ? token.exp : undefined,
      extra: { sub: token.sub, email },
    };
  } catch (error) {
    console.error('Descope token validation failed:', error);
    return undefined;
  }
}

/**
 * Verify a bearer token via either path. Returning undefined makes withMcpAuth
 * reject the request (401) when `required: true`.
 */
export async function verifyToken(
  _req: Request,
  bearerToken?: string,
): Promise<AuthInfo | undefined> {
  if (!bearerToken) return undefined;
  return verifyStaticToken(bearerToken) ?? (await verifyDescopeToken(bearerToken));
}
