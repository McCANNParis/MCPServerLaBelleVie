import { CSRF_NAME_SALT, CSRF_VALUE_SALT } from './config';
import { isUpstreamLimit, LbvTimeoutError } from './errors';

/**
 * The two salts La Belle Vie's front end appends to the login form's CSRF
 * hidden inputs (APP.USER.csrfnamesalt / csrfvaluesalt in its JavaScript).
 * They can change whenever the site redeploys, so they are read from the site
 * when possible, with the values in config.ts as the fallback.
 */
export interface CsrfSalts {
  name: string;
  value: string;
  /** Where these came from: inline in the page, a JS bundle, or config.ts. */
  source: 'page' | 'bundle' | 'built-in';
}

export const BUILT_IN_SALTS: CsrfSalts = { name: CSRF_NAME_SALT, value: CSRF_VALUE_SALT, source: 'built-in' };

/** How long salts found in a bundle are trusted, and how often bundles may be re-read. */
export const SALT_CACHE_MS = 24 * 60 * 60 * 1000;
/** After a discovery that could not read the bundles, how long before another may try. */
export const FAILED_DISCOVERY_RETRY_MS = 10 * 60 * 1000;
/** Most scripts fetched per discovery: each one is a paced request to the site. */
export const MAX_BUNDLES_FETCHED = 3;

const NAME_RE = /csrfnamesalt["']?\s*[:=]\s*["']([^"'\s]{4,80})["']/i;
const VALUE_RE = /csrfvaluesalt["']?\s*[:=]\s*["']([^"'\s]{4,80})["']/i;

/** Both salts from a page or script, or null unless both are present. */
export function findSalts(text: string): { name: string; value: string } | null {
  const name = NAME_RE.exec(text)?.[1];
  const value = VALUE_RE.exec(text)?.[1];
  return name && value ? { name, value } : null;
}

/** Same-origin <script src> URLs of a page, app-looking bundles first, at most MAX_BUNDLES_FETCHED. */
export function scriptUrls(html: string, baseUrl: string): string[] {
  const origin = new URL(baseUrl).origin;
  const urls: string[] = [];
  for (const m of html.matchAll(/<script\b[^>]*?\ssrc\s*=\s*["']([^"']+)["']/gi)) {
    try {
      const url = new URL(m[1], baseUrl);
      if (url.origin === origin && !urls.includes(url.href)) urls.push(url.href);
    } catch {
      // Ignore unparseable src attributes.
    }
  }
  const score = (u: string) => (/app|main|bundle|common|vendor/i.test(u) ? 0 : 1);
  return urls.sort((a, b) => score(a) - score(b)).slice(0, MAX_BUNDLES_FETCHED);
}

// Process-wide cache: one discovery serves every client in this process.
let discovered: { salts: CsrfSalts; at: number } | null = null;
// When the next discovery may run: a day after one that read the bundles,
// FAILED_DISCOVERY_RETRY_MS after one that could not.
let nextDiscoveryAt = 0;

/** Salts for a login on this page: inline in the page, else recently discovered, else built-in. */
export function currentSalts(pageHtml: string, now = Date.now()): CsrfSalts {
  const inline = findSalts(pageHtml);
  if (inline) return { ...inline, source: 'page' };
  if (discovered && now - discovered.at < SALT_CACHE_MS) return discovered.salts;
  return BUILT_IN_SALTS;
}

/**
 * Look for the salts in the page's JS bundles. At most once per SALT_CACHE_MS
 * per process, so a wrong password never turns into repeated bundle fetches;
 * after a discovery whose bundle reads failed, again after FAILED_DISCOVERY_RETRY_MS.
 * Returns null when it already ran recently or found nothing. A rate limit or
 * a timeout is thrown, not skipped, so the caller keeps the cooldown advice.
 */
export async function discoverSalts(
  pageHtml: string,
  baseUrl: string,
  fetchText: (url: string) => Promise<string>,
  now = Date.now(),
): Promise<CsrfSalts | null> {
  if (now < nextDiscoveryAt) return null;
  // Claim the slot first so concurrent logins do not fetch the bundles too.
  nextDiscoveryAt = now + FAILED_DISCOVERY_RETRY_MS;
  const { salts, failed } = await scanBundles(pageHtml, baseUrl, fetchText);
  if (salts) remember(salts, now);
  if (salts || !failed) nextDiscoveryAt = now + SALT_CACHE_MS;
  return salts;
}

/**
 * Read the page's bundles now, outside the login gate (the canary uses this so
 * a changed bundle is seen the same day). Found salts refresh the cache.
 */
export async function readBundleSalts(
  pageHtml: string,
  baseUrl: string,
  fetchText: (url: string) => Promise<string>,
  now = Date.now(),
): Promise<CsrfSalts | null> {
  const { salts } = await scanBundles(pageHtml, baseUrl, fetchText);
  if (salts) remember(salts, now);
  return salts;
}

/** Cache salts found by a scan that started at `startedAt`, unless a later scan already stored some. */
function remember(salts: CsrfSalts, startedAt: number): void {
  if (!discovered || discovered.at <= startedAt) discovered = { salts, at: startedAt };
}

/** Salts from a recent bundle discovery, ignoring any salts inline in a page. */
export function cachedBundleSalts(now = Date.now()): CsrfSalts | null {
  return discovered && now - discovered.at < SALT_CACHE_MS ? discovered.salts : null;
}

async function scanBundles(
  pageHtml: string,
  baseUrl: string,
  fetchText: (url: string) => Promise<string>,
): Promise<{ salts: CsrfSalts | null; failed: boolean }> {
  let failed = false;
  for (const url of scriptUrls(pageHtml, baseUrl)) {
    let text: string;
    try {
      text = await fetchText(url);
    } catch (err) {
      if (isUpstreamLimit(err) || err instanceof LbvTimeoutError) throw err;
      failed = true;
      continue;
    }
    const found = findSalts(text);
    if (found) return { salts: { ...found, source: 'bundle' }, failed };
  }
  return { salts: null, failed };
}

/** Test seam: forget discovered salts and allow a new discovery. */
export function resetCsrfSaltsForTests(): void {
  discovered = null;
  nextDiscoveryAt = 0;
}
