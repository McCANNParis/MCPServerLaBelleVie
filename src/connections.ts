import { decrypt, type EncryptedPayload } from './crypto';
import { hashIdentity } from './identity';
import { CONNECTION_TTL_SECONDS } from './lbv/config';
import type { Credentials } from './lbv/http';
import { getSessionStore } from './session';

/**
 * A caller's connected La Belle Vie account: display email, AES-encrypted
 * credentials (for transparent re-login) and the authenticated cookie jar.
 * Stored in the session store under a rolling TTL refreshed on every use, so
 * an account connected once stays connected as long as it is being used.
 */
export interface ConnectionRecord {
  lbvEmail: string;
  creds: EncryptedPayload;
  jar: unknown;
  connectedAt: number;
  lastUsedAt: number;
}

function connKey(identity: string): string {
  return `lbv:conn:${hashIdentity(identity)}`;
}

export async function getConnection(identity: string): Promise<ConnectionRecord | null> {
  return (await getConnectionVersioned(identity)).record;
}

/**
 * The connection with its version. Every save bumps the version, so a caller
 * can later write back only if nothing changed meanwhile (saveConnectionIf).
 * Records saved before versions existed read as version 0.
 */
export async function getConnectionVersioned(
  identity: string,
): Promise<{ record: ConnectionRecord | null; version: number }> {
  const { value, version } = await getSessionStore().loadVersioned(connKey(identity));
  if (!value || typeof value !== 'object') return { record: null, version };
  return { record: value as ConnectionRecord, version };
}

export async function hasConnection(identity: string): Promise<boolean> {
  return (await getConnection(identity)) !== null;
}

/** Save a connection unconditionally (a new or replacing connect). */
export async function saveConnection(identity: string, record: ConnectionRecord): Promise<void> {
  await getSessionStore().saveVersioned(connKey(identity), record, CONNECTION_TTL_SECONDS);
}

/**
 * Save a connection only if it is still at `expectedVersion`: not deleted,
 * replaced or updated by another call since it was read. Atomic in the store.
 */
export async function saveConnectionIf(
  identity: string,
  expectedVersion: number,
  record: ConnectionRecord,
): Promise<boolean> {
  return getSessionStore().compareAndSet(connKey(identity), expectedVersion, record, CONNECTION_TTL_SECONDS);
}

/** Remove a stored connection; returns whether one existed. */
export async function deleteConnection(identity: string): Promise<boolean> {
  const existed = await hasConnection(identity);
  await getSessionStore().clear(connKey(identity));
  return existed;
}

/**
 * Decrypt a connection's stored credentials. Returns undefined when the
 * payload cannot be decrypted (LBV_CRED_KEY missing or rotated) — callers
 * treat that as "reconnect needed", never as a crash.
 */
export function decryptCredentials(record: ConnectionRecord): Credentials | undefined {
  try {
    return decrypt<Credentials>(record.creds);
  } catch {
    return undefined;
  }
}
