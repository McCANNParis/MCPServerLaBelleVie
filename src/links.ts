import { randomBytes } from 'node:crypto';
import { LINK_CODE_TTL_SECONDS, LINK_MAX_ATTEMPTS } from './lbv/config';
import { getSessionStore } from './session';

/**
 * One-time connect links: an unguessable code (192 bits, base64url) minted by
 * the connect_account tool, bound to the caller's identity, and redeemed on
 * the /connect/<code> page. Short-lived, single-use, and destroyed after too
 * many wrong-password attempts.
 */
export interface LinkRecord {
  identity: string;
  attempts: number;
  createdAt: number;
}

function linkKey(code: string): string {
  return `lbv:link:${code}`;
}

/** Atomic counter of login attempts on a link, kept apart from the record. */
function triesKey(code: string): string {
  return `lbv:link-tries:${code}`;
}

export async function createLinkCode(identity: string): Promise<{ code: string; expiresAt: number }> {
  const code = randomBytes(24).toString('base64url');
  const record: LinkRecord = { identity, attempts: 0, createdAt: Date.now() };
  await getSessionStore().save(linkKey(code), record, LINK_CODE_TTL_SECONDS);
  return { code, expiresAt: Date.now() + LINK_CODE_TTL_SECONDS * 1000 };
}

/** Seconds left before the link's fixed expiry (createdAt + TTL); <= 0 once expired. */
function remainingTtlSeconds(record: LinkRecord): number {
  return Math.ceil(LINK_CODE_TTL_SECONDS - (Date.now() - record.createdAt) / 1000);
}

/**
 * Attempts a link record carries itself. Links minted before the separate
 * counter existed stored their count here; it still counts against the cap.
 */
function legacyAttempts(record: LinkRecord): number {
  return Math.max(0, Number(record.attempts) || 0);
}

/** The raw record, if it exists and has not expired. */
async function loadLiveRecord(code: string): Promise<LinkRecord | null> {
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(code)) return null; // reject junk before hitting the store
  const value = await getSessionStore().load(linkKey(code));
  if (!value || typeof value !== 'object') return null;
  const record = value as LinkRecord;
  // The memory and file stores ignore TTLs, so expiry is enforced here too.
  return remainingTtlSeconds(record) <= 0 ? null : record;
}

/** Load a link if it is still redeemable (exists, not expired, attempts not exhausted). */
export async function getLinkRecord(code: string): Promise<LinkRecord | null> {
  const record = await loadLiveRecord(code);
  if (!record) return null;
  const counted = Number(await getSessionStore().load(triesKey(code))) || 0;
  const attempts = counted + legacyAttempts(record);
  return attempts >= LINK_MAX_ATTEMPTS ? null : { ...record, attempts };
}

/**
 * Reserve one login attempt before trying the password. The counter is
 * atomic, so parallel submissions cannot share a slot: at most
 * LINK_MAX_ATTEMPTS logins are ever tried per link. Returns the attempt
 * number, or null when the cap is reached (the code is then destroyed).
 *
 * The counter outlives the link (it expires with the link's own TTL), so a
 * reservation still in flight when the link is destroyed keeps counting up
 * instead of starting again at 1; and the link is checked again after the
 * increment, so a destroyed link never hands out a slot.
 */
export async function reserveAttempt(code: string): Promise<number | null> {
  const record = await loadLiveRecord(code);
  if (!record) return null;
  const counted = await getSessionStore().incr(triesKey(code), Math.max(1, remainingTtlSeconds(record)));
  const attempt = counted + legacyAttempts(record);
  if (attempt > LINK_MAX_ATTEMPTS) {
    await consumeLinkCode(code);
    return null;
  }
  if (!(await loadLiveRecord(code))) return null;
  return attempt;
}

/**
 * Count a failed login attempt. Returns the updated record, or null when the
 * cap is reached, in which case the code is destroyed. Callers that already
 * reserved the attempt use attemptsLeft() instead.
 */
export async function recordFailedAttempt(code: string): Promise<LinkRecord | null> {
  const attempt = await reserveAttempt(code);
  if (attempt === null) return null;
  if (attempt >= LINK_MAX_ATTEMPTS) {
    await consumeLinkCode(code);
    return null;
  }
  return getLinkRecord(code);
}

/** After a failed reserved attempt: destroy the code if it was the last one. */
export async function settleFailedAttempt(code: string, attempt: number): Promise<boolean> {
  if (attempt >= LINK_MAX_ATTEMPTS) {
    await consumeLinkCode(code);
    return false;
  }
  return true;
}

/**
 * Destroy a code (on successful use, or when attempts are exhausted). Its
 * attempt counter is left to expire with the link's TTL, so a late
 * reservation cannot restart the count.
 */
export async function consumeLinkCode(code: string): Promise<void> {
  await getSessionStore().clear(linkKey(code));
}
