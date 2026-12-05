import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Redis } from '@upstash/redis';
import { hashIdentity } from './identity';
import { SESSION_TTL_SECONDS } from './lbv/config';

/**
 * Persists the serialized tough-cookie jar between (stateless) serverless
 * invocations. Uses Upstash/Vercel KV when configured; otherwise a JSON file
 * in local `next dev` (shared across route modules) or an in-memory map in
 * Vitest.
 */
export interface SessionStore {
  load(key: string): Promise<unknown | null>;
  save(key: string, jar: unknown, ttlSeconds?: number): Promise<void>;
  /**
   * Delete a key. A versioned key's version counter is kept (it expires an
   * hour after the value's last TTL), so a record deleted and then re-created gets a new
   * version, and a call still holding the old version cannot overwrite it.
   */
  clear(key: string): Promise<void>;
  /**
   * Atomically add 1 to a counter and return the new value. The TTL is set
   * when the counter is created and never extended by later increments.
   */
  incr(key: string, ttlSeconds: number): Promise<number>;
  /** Read a value with its version (0 when it was saved without one). One atomic read. */
  loadVersioned(key: string): Promise<{ value: unknown | null; version: number }>;
  /** Save a value and bump its version, whatever the current version is. */
  saveVersioned(key: string, value: unknown, ttlSeconds: number): Promise<number>;
  /**
   * Save only if the key still exists at `expectedVersion`, bumping the
   * version. Returns false, writing nothing, when it was changed or deleted.
   */
  compareAndSet(key: string, expectedVersion: number, value: unknown, ttlSeconds: number): Promise<boolean>;
}

/** The companion key that holds a versioned value's version number. */
export function versionKey(key: string): string {
  return `${key}:v`;
}

/** Thrown in production when no shared store is configured. */
export class SessionStoreConfigError extends Error {
  constructor() {
    super(
      'This server has no shared session store: set KV_REST_API_URL and KV_REST_API_TOKEN (Vercel KV) or UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN, then redeploy. Without it, carts and connected accounts cannot be saved between requests.',
    );
    this.name = 'SessionStoreConfigError';
  }
}

/** Gitignored JSON file used when KV is unset and we are not in Vitest. */
export const DEV_STORE_FILENAME = '.lbv-dev-store.json';

/** Where a map-backed store keeps a counter's expiry time (epoch ms). */
function expiryKey(key: string): string {
  return `${key}:exp`;
}

function counterExpired(map: Map<string, unknown>, key: string): boolean {
  const expiresAt = map.get(expiryKey(key));
  return typeof expiresAt === 'number' && Date.now() >= expiresAt;
}

/**
 * The atomic operations for stores that hold everything in one map, read and
 * written synchronously (no await between the read and the write), so each
 * operation is atomic within this process.
 */
abstract class MapBackedStore implements SessionStore {
  protected abstract read(): Map<string, unknown>;
  protected abstract write(map: Map<string, unknown>): void;

  async load(key: string): Promise<unknown | null> {
    const map = this.read();
    if (counterExpired(map, key)) return null;
    return map.has(key) ? map.get(key)! : null;
  }
  async save(key: string, jar: unknown): Promise<void> {
    const map = this.read();
    map.set(key, jar);
    this.write(map);
  }
  async clear(key: string): Promise<void> {
    // The version key stays (see SessionStore.clear), so a re-created record
    // never reuses a version an older call still holds.
    const map = this.read();
    map.delete(key);
    this.write(map);
  }
  async incr(key: string, ttlSeconds: number): Promise<number> {
    const map = this.read();
    // Counters expire like Redis keys: the window starts at the first
    // increment and later increments do not extend it.
    if (!map.has(key) || counterExpired(map, key)) {
      map.set(key, 0);
      map.set(expiryKey(key), Date.now() + ttlSeconds * 1000);
    }
    const next = (Number(map.get(key)) || 0) + 1;
    map.set(key, next);
    this.write(map);
    return next;
  }
  async loadVersioned(key: string): Promise<{ value: unknown | null; version: number }> {
    const map = this.read();
    return {
      value: map.has(key) ? map.get(key)! : null,
      version: Number(map.get(versionKey(key))) || 0,
    };
  }
  async saveVersioned(key: string, value: unknown): Promise<number> {
    const map = this.read();
    const version = (Number(map.get(versionKey(key))) || 0) + 1;
    map.set(key, value);
    map.set(versionKey(key), version);
    this.write(map);
    return version;
  }
  async compareAndSet(key: string, expectedVersion: number, value: unknown): Promise<boolean> {
    const map = this.read();
    const version = Number(map.get(versionKey(key))) || 0;
    if (!map.has(key) || version !== expectedVersion) return false;
    map.set(key, value);
    map.set(versionKey(key), version + 1);
    this.write(map);
    return true;
  }
}

class InMemorySessionStore extends MapBackedStore {
  private map = new Map<string, unknown>();
  protected read(): Map<string, unknown> {
    return this.map;
  }
  protected write(): void {}
}

// Lua runs atomically on the Redis server; Upstash executes it over REST.
export const INCR_SCRIPT = `local v = redis.call('INCR', KEYS[1])
if v == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return v`;

/**
 * A version key outlives its value by this long, so a version is never handed
 * out again while a call that read it can still write back (a call is capped
 * at 60 s): a record that expires and is re-created continues the count.
 */
export const VERSION_GRACE_SECONDS = 3600;

export const SAVE_VERSIONED_SCRIPT = `local v = redis.call('INCR', KEYS[2])
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
redis.call('EXPIRE', KEYS[2], ARGV[3])
return v`;

export const CAS_SCRIPT = `local v = tonumber(redis.call('GET', KEYS[2]) or '0')
if redis.call('EXISTS', KEYS[1]) == 0 or v ~= tonumber(ARGV[1]) then return 0 end
redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
redis.call('SET', KEYS[2], v + 1, 'EX', ARGV[4])
return 1`;

export class UpstashSessionStore implements SessionStore {
  constructor(private redis: Redis) {}

  async load(key: string): Promise<unknown | null> {
    return (await this.redis.get(key)) ?? null;
  }
  async save(key: string, jar: unknown, ttlSeconds = SESSION_TTL_SECONDS): Promise<void> {
    await this.redis.set(key, jar, { ex: ttlSeconds });
  }
  async clear(key: string): Promise<void> {
    // Only the value: the version key expires on its own, after the value (see SessionStore.clear).
    await this.redis.del(key);
  }
  async incr(key: string, ttlSeconds: number): Promise<number> {
    return Number(await this.redis.eval(INCR_SCRIPT, [key], [String(ttlSeconds)]));
  }
  async loadVersioned(key: string): Promise<{ value: unknown | null; version: number }> {
    // MGET reads both keys in one atomic command.
    const [value, version] = await this.redis.mget<[unknown, unknown]>(key, versionKey(key));
    return { value: value ?? null, version: Number(version) || 0 };
  }
  async saveVersioned(key: string, value: unknown, ttlSeconds: number): Promise<number> {
    // JSON-encode like redis.set() does, so redis.get() parses it back the same way.
    return Number(
      await this.redis.eval(
        SAVE_VERSIONED_SCRIPT,
        [key, versionKey(key)],
        [JSON.stringify(value), String(ttlSeconds), String(ttlSeconds + VERSION_GRACE_SECONDS)],
      ),
    );
  }
  async compareAndSet(key: string, expectedVersion: number, value: unknown, ttlSeconds: number): Promise<boolean> {
    const done = await this.redis.eval(
      CAS_SCRIPT,
      [key, versionKey(key)],
      [String(expectedVersion), JSON.stringify(value), String(ttlSeconds), String(ttlSeconds + VERSION_GRACE_SECONDS)],
    );
    return Number(done) === 1;
  }
}

/**
 * JSON file shared by the module graphs of one local server process. Next.js
 * can load `/mcp` and `/connect` from different module graphs, so an in-memory
 * Map is invisible across routes. Each operation reads, checks and writes
 * synchronously, so it is atomic within that process. It is for local
 * development only (refused on Vercel); use Redis when several processes
 * share sessions.
 */
export class FileSessionStore extends MapBackedStore {
  constructor(private readonly filePath: string) {
    super();
  }

  protected read(): Map<string, unknown> {
    return new Map(Object.entries(this.readMap()));
  }
  protected write(map: Map<string, unknown>): void {
    this.writeMap(Object.fromEntries(map));
  }

  private readMap(): Record<string, unknown> {
    try {
      const raw = readFileSync(this.filePath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return {};
    } catch {
      return {};
    }
  }

  private writeMap(map: Record<string, unknown>): void {
    const dir = dirname(this.filePath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(map), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, this.filePath);
  }
}

let cached: SessionStore | null = null;

/** Read Upstash/Vercel-KV REST credentials from the environment, if present. */
export function readRedisEnv(): { url: string; token: string } | null {
  const url = process.env.KV_REST_API_URL ?? process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN ?? process.env.UPSTASH_REDIS_REST_TOKEN;
  if (url && token) return { url, token };
  return null;
}

function runningUnderVitest(): boolean {
  return Boolean(process.env.VITEST);
}

/** Get the process-wide session store (memoized). */
export function getSessionStore(): SessionStore {
  if (cached) return cached;
  const env = readRedisEnv();
  if (env) {
    cached = new UpstashSessionStore(new Redis({ url: env.url, token: env.token }));
  } else if (process.env.VERCEL && !runningUnderVitest()) {
    // The deployment's file system is read-only and not shared between
    // instances: a file store would drop every write without a word.
    throw new SessionStoreConfigError();
  } else if (runningUnderVitest()) {
    cached = new InMemorySessionStore();
  } else {
    cached = new FileSessionStore(join(process.cwd(), DEV_STORE_FILENAME));
  }
  return cached;
}

/** Test seam: force a specific store (or reset with null). */
export function setSessionStore(store: SessionStore | null): void {
  cached = store;
}

/** Namespaced cookie-jar key for a caller identity (raw value never embedded). */
export function sessionKeyFor(identity: string): string {
  return `lbv:session:${hashIdentity(identity)}`;
}
