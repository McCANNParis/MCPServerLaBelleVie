import { timingSafeEqual } from 'node:crypto';
import { currentSalts, discoverSalts } from './lbv/csrf';
import { LbvClient } from './lbv/client';
import { BASE_URL } from './lbv/config';
import { parseCsrf } from './lbv/http';

/**
 * A daily, guest-only check that the parts of labellevie.com this server
 * depends on still look the way the code expects. No account, no writes:
 * five paced reads. Each step reports ok, how long it took and a detail.
 */
export interface CanaryStep {
  step: string;
  ok: boolean;
  ms: number;
  detail: string;
}

export interface CanaryReport {
  ok: boolean;
  checkedAt: string;
  steps: CanaryStep[];
}

async function run(step: string, fn: () => Promise<string>): Promise<CanaryStep> {
  const started = Date.now();
  try {
    return { step, ok: true, ms: Date.now() - started, detail: await fn() };
  } catch (err) {
    const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    return { step, ok: false, ms: Date.now() - started, detail: detail.slice(0, 300) };
  }
}

export async function runCanary(client = new LbvClient()): Promise<CanaryReport> {
  const steps: CanaryStep[] = [];
  let homepage = '';
  steps.push(
    await run('homepage CSRF inputs', async () => {
      homepage = await client.http.getText('/');
      parseCsrf(homepage); // throws when the hidden inputs are gone
      return 'csrfname and csrfvalue found';
    }),
  );
  steps.push(
    await run('CSRF salts', async () => {
      const inline = currentSalts(homepage);
      if (inline.source === 'page') return 'found inline in the homepage';
      const found = await discoverSalts(homepage, BASE_URL + '/', (url) => client.http.getText(url));
      if (found) return 'found in a JS bundle';
      // Not fatal on its own: the built-in salts may still work. Reported so a
      // failed login can be traced to a changed bundle.
      return 'not found in the page or bundles; using the built-in values from config.ts';
    }),
  );
  steps.push(
    await run('search "lait"', async () => {
      const r = await client.searchProducts('lait', { perPage: 5 });
      if (r.found < 1 || r.products.length < 1) throw new Error('search returned no products');
      const p = r.products[0];
      if (!p.id || !p.name) throw new Error('first product has no id or name: the result format changed');
      return `${r.found} products, first: ${p.name}`;
    }),
  );
  steps.push(
    await run('category tree', async () => {
      const tree = await client.getCategoryTree(true);
      if (tree.roots.length < 3) throw new Error(`only ${tree.roots.length} root categories`);
      return `${tree.roots.length} root categories, ${tree.byId.size} in all`;
    }),
  );
  steps.push(
    await run('delivery slots for 75011', async () => {
      const r = await client.getSlots('75011');
      return `${r.slots.length} slots`;
    }),
  );
  return { ok: steps.every((s) => s.ok), checkedAt: new Date().toISOString(), steps };
}

/** True when the request carries CANARY_SECRET as its bearer token. Fails closed when unset. */
export function canaryAuthorized(req: Request): boolean {
  const secret = process.env.CANARY_SECRET;
  if (!secret || secret.length < 16) return false;
  const bearer = req.headers.get('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1] ?? '';
  const a = Buffer.from(bearer);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}
