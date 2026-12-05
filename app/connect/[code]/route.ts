import { createHash } from 'node:crypto';
import { CookieJar } from 'tough-cookie';
import { z } from 'zod';
import {
  renderExpired,
  renderForm,
  renderIpLimited,
  renderLocked,
  renderMisconfigured,
  renderSuccess,
} from '../../../src/connectPage';
import { saveConnection } from '../../../src/connections';
import { encrypt, hasCredKey } from '../../../src/crypto';
import { LbvAuthError } from '../../../src/lbv/errors';
import { LbvHttp } from '../../../src/lbv/http';
import { consumeLinkCode, getLinkRecord, reserveAttempt, settleFailedAttempt } from '../../../src/links';
import { getSessionStore } from '../../../src/session';

export const dynamic = 'force-dynamic';

const HTML_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
};

function html(body: string, status: number): Response {
  return new Response(body, { status, headers: HTML_HEADERS });
}

type RouteContext = { params: Promise<{ code: string }> };

export async function GET(_req: Request, { params }: RouteContext): Promise<Response> {
  if (!hasCredKey()) return html(renderMisconfigured(), 503);
  const { code } = await params;
  if (!(await getLinkRecord(code))) return html(renderExpired(), 410);
  return html(renderForm(), 200);
}

/** Login attempts allowed from one IP address, across all links, per window. */
// Module-private: a route module exports only handlers and segment config.
const IP_MAX_POSTS = 10;
const IP_WINDOW_SECONDS = 10 * 60;

/** The client IP as Vercel's proxy reports it; one shared bucket when unknown. */
function clientIp(req: Request): string {
  const forwarded = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  return forwarded || req.headers.get('x-real-ip')?.trim() || 'unknown';
}

/** Count this POST against its IP; true when the IP is over the limit. */
async function ipOverLimit(req: Request): Promise<boolean> {
  // Hashed, so raw IP addresses are never stored.
  const key = `lbv:ip:${createHash('sha256').update(clientIp(req)).digest('hex')}`;
  return (await getSessionStore().incr(key, IP_WINDOW_SECONDS)) > IP_MAX_POSTS;
}

const FormSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(1),
});

export async function POST(req: Request, { params }: RouteContext): Promise<Response> {
  if (!hasCredKey()) return html(renderMisconfigured(), 503);
  const { code } = await params;
  const record = await getLinkRecord(code);
  if (!record) return html(renderExpired(), 410);
  // The limit is per IP, so a new link would not help: tell the user to wait.
  if (await ipOverLimit(req)) return html(renderIpLimited(), 429);

  const form = await req.formData().catch(() => null);
  const parsed = FormSchema.safeParse({
    email: form?.get('email'),
    password: form?.get('password'),
  });
  if (!parsed.success) {
    return html(renderForm({ error: 'Veuillez saisir un email et un mot de passe valides.' }), 400);
  }
  const { email, password } = parsed.data;

  // Reserve the attempt before trying the password: parallel submissions each
  // take their own slot, so no more than LINK_MAX_ATTEMPTS passwords are tried.
  const attempt = await reserveAttempt(code);
  if (attempt === null) return html(renderLocked(), 429);

  // Verify the credentials against La Belle Vie with a fresh jar; only a
  // successful login is ever persisted.
  // The route's maxDuration is 30 s, so the login gets a 25 s budget.
  const http = new LbvHttp({
    jar: new CookieJar(),
    credentials: { email, password },
    callBudgetMs: 25_000,
  });
  try {
    await http.login();
  } catch (err) {
    if (err instanceof LbvAuthError && err.status !== undefined) {
      // The site rejected the credentials (vs. the handshake itself failing).
      if (!(await settleFailedAttempt(code, attempt))) return html(renderLocked(), 429);
      return html(renderForm({ error: 'Email ou mot de passe incorrect.' }), 401);
    }
    // A failure that was not the password still used its reservation: when it
    // was the last one, a retry would only be refused, so say so now.
    if (!(await settleFailedAttempt(code, attempt))) return html(renderLocked(), 429);
    return html(
      renderForm({ error: 'La connexion à La Belle Vie a échoué. Réessayez dans un instant.' }),
      502,
    );
  }

  const now = Date.now();
  await saveConnection(record.identity, {
    lbvEmail: email.toLowerCase(),
    creds: encrypt({ email, password }),
    jar: http.serializeJar(),
    connectedAt: now,
    lastUsedAt: now,
  });
  await consumeLinkCode(code);
  return html(renderSuccess(email.toLowerCase()), 200);
}
