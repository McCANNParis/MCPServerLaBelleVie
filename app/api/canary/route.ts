import { canaryAuthorized, runCanary } from '../../../src/canary';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * Daily site check, called by .github/workflows/canary.yml so the requests
 * leave from this deployment's own IPs, the ones real tool calls use.
 * 200 when every step passed, 503 with the failing steps otherwise.
 */
export async function GET(req: Request): Promise<Response> {
  if (!canaryAuthorized(req)) return new Response('Not found', { status: 404 });
  const report = await runCanary();
  return new Response(JSON.stringify(report, null, 2), {
    status: report.ok ? 200 : 503,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}
