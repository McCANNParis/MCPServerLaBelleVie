import { hasOAuthConfig, namedTokenStatus, verifyToken } from '../../../src/auth';
import { hasCredKey } from '../../../src/crypto';
import { readRedisEnv } from '../../../src/session';

export const dynamic = 'force-dynamic';

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

/**
 * Liveness probe for anyone; the configuration details (which auth paths and
 * keys are set) only for a caller with a valid bearer token, since they tell
 * an attacker which doors exist.
 */
export async function GET(req: Request): Promise<Response> {
  const bearer = req.headers.get('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1];
  const authorized = bearer ? Boolean(await verifyToken(req, bearer)) : false;
  if (!authorized) return json({ status: 'ok', service: 'labellevie-mcp' });

  // Same test the store itself applies (URL and token), so a half-configured
  // KV never reads as ready.
  const sessionStore = readRedisEnv() ? 'kv' : 'memory';
  const credKey = hasCredKey();
  const body = {
    status: 'ok',
    service: 'labellevie-mcp',
    version: '0.2.0',
    config: {
      apiToken: Boolean(process.env.LBV_API_TOKEN),
      namedTokens: namedTokenStatus().count,
      ...(namedTokenStatus().error ? { namedTokensError: namedTokenStatus().error } : {}),
      oauth: hasOAuthConfig(),
      credKey,
      sessionStore,
      // The account-connect flow needs shared KV (link codes + connections
      // must cross serverless instances) and the credential encryption key.
      connectReady: sessionStore === 'kv' && credKey,
    },
  };
  return json(body);
}
