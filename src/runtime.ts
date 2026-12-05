import { CookieJar } from 'tough-cookie';
import { decryptCredentials, getConnectionVersioned, saveConnectionIf } from './connections';
import { LbvClient } from './lbv/client';
import { getSessionStore, sessionKeyFor } from './session';

function hydrateJar(serialized: unknown | null): CookieJar {
  if (serialized) {
    try {
      return CookieJar.fromJSON(serialized as never);
    } catch {
      // Corrupt/incompatible jar — start fresh.
    }
  }
  return new CookieJar();
}

/**
 * Run an operation against a session-backed LbvClient acting as `identity`.
 * With a connected account, the client gets the stored authenticated jar plus
 * decrypted credentials for transparent re-login; otherwise an anonymous
 * per-identity jar (guest cart). The jar is saved back after the call, so a
 * login performed on one invocation is reused by the next.
 *
 * That save is a compare-and-set on the connection's version: if the
 * connection was disconnected, replaced or saved by a parallel call while this
 * one ran, nothing is written. So a slow call can never restore deleted
 * credentials, overwrite a newer connection or roll back a newer cookie jar.
 */
export async function withClient<T>(
  identity: string,
  fn: (client: LbvClient) => Promise<T>,
): Promise<T> {
  const store = getSessionStore();
  const { record: connection, version } = await getConnectionVersioned(identity);
  const anonKey = sessionKeyFor(identity);

  const serialized = connection ? connection.jar : await store.load(anonKey);
  const jar = hydrateJar(serialized);
  // undefined when LBV_CRED_KEY is missing/rotated — the client then behaves
  // as not-authenticated and auth-required tools ask the user to reconnect.
  const credentials = connection ? decryptCredentials(connection) : undefined;
  const client = new LbvClient({ credentials, jar, assumeLoggedIn: Boolean(credentials) });

  try {
    return await fn(client);
  } finally {
    try {
      const savedJar = client.http.serializeJar();
      if (connection) {
        await saveConnectionIf(identity, version, { ...connection, jar: savedJar, lastUsedAt: Date.now() });
      } else {
        await store.save(anonKey, savedJar);
      }
    } catch {
      // Persisting the session is best-effort; never fail the operation on it.
    }
  }
}
