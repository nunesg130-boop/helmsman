// Last-good memory for the browser's security engine reads.
//
// Each key (connection, route id and validated parameters) keeps the last
// successful engine body. Within the TTL that body is served as current.
// After it, the next request loads again; if that load fails the last good
// body is still returned, but marked `available: false` with the failure's
// reason and when it was last good, so it is never presented as current.
// Concurrent requests for one key share a single load.
//
// `fetchedAt` is when the returned body was fetched from the engine, not
// when the last load was attempted; on a failure it equals `lastGoodAt`.
//
// The cache holds at most `maxEntries` ordinary keys, evicting the least
// recently used. Keys stored with `{ pinned: true }` (the plan and holds) are
// kept apart and never evicted by browsing; only `maxPinned` of them are
// kept, which matters only after many connection changes.

export const SECURITY_CACHE_TTL_MS = 60_000;
export const SECURITY_CACHE_MAX_ENTRIES = 256;
export const SECURITY_CACHE_MAX_PINNED = 16;

const REASON = /^[A-Z][A-Z0-9_]{0,63}$/u;

function defaultDescribeFailure(error) {
  const code = typeof error?.code === "string" && REASON.test(error.code) ? error.code : "ENGINE_ERROR";
  return { reason: code };
}

function isoTime(milliseconds) {
  return new Date(milliseconds).toISOString();
}

/**
 * createSecurityCache({ ttlMs, maxEntries, maxPinned, now, describeFailure })
 *   → { get(key, loader, { pinned }) }
 *
 * `get` resolves with `{ available, reason, fetchedAt, lastGoodAt, engine }`
 * and never rejects for a loader failure. `describeFailure(error)` returns
 * `{ reason, ...extra }`; extra fields (such as `upstreamStatus`) are added
 * to the failure response.
 */
export function createSecurityCache({
  ttlMs = SECURITY_CACHE_TTL_MS,
  maxEntries = SECURITY_CACHE_MAX_ENTRIES,
  maxPinned = SECURITY_CACHE_MAX_PINNED,
  now = Date.now,
  describeFailure = defaultDescribeFailure
} = {}) {
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 0) throw new TypeError("The security cache TTL must be a whole number of milliseconds.");
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) throw new TypeError("The security cache needs room for at least one entry.");
  if (!Number.isSafeInteger(maxPinned) || maxPinned < 1) throw new TypeError("The security cache needs room for at least one pinned entry.");
  // key -> { engine, fetchedAt (ms) }; Map order doubles as least-recently-used order.
  const entries = new Map();
  const pinnedEntries = new Map();
  const inFlight = new Map();

  function storeFor(key) {
    return pinnedEntries.has(key) ? pinnedEntries : entries;
  }

  function lookup(key) {
    return pinnedEntries.get(key) || entries.get(key);
  }

  function touch(key) {
    const store = storeFor(key);
    const entry = store.get(key);
    if (!entry) return;
    store.delete(key);
    store.set(key, entry);
  }

  function remember(key, entry, pinned) {
    const store = pinned ? pinnedEntries : entries;
    const limit = pinned ? maxPinned : maxEntries;
    entries.delete(key);
    pinnedEntries.delete(key);
    store.set(key, entry);
    while (store.size > limit) store.delete(store.keys().next().value);
  }

  function success(entry) {
    const at = isoTime(entry.fetchedAt);
    return { available: true, reason: null, fetchedAt: at, lastGoodAt: at, engine: entry.engine };
  }

  function failure(key, error) {
    let described;
    try {
      described = describeFailure(error);
    } catch {
      described = null;
    }
    const reason = typeof described?.reason === "string" && REASON.test(described.reason)
      ? described.reason
      : "ENGINE_ERROR";
    const extra = described && typeof described === "object" ? { ...described } : {};
    delete extra.reason;
    const lastGood = lookup(key);
    if (lastGood) touch(key);
    if (!lastGood) {
      return { available: false, reason, ...extra, fetchedAt: null, lastGoodAt: null, engine: null };
    }
    const at = isoTime(lastGood.fetchedAt);
    return { available: false, reason, ...extra, fetchedAt: at, lastGoodAt: at, engine: lastGood.engine };
  }

  async function load(key, loader, pinned) {
    try {
      const engine = await loader();
      const entry = { engine, fetchedAt: now() };
      remember(key, entry, pinned);
      return success(entry);
    } catch (error) {
      return failure(key, error);
    }
  }

  function get(key, loader, { pinned = false } = {}) {
    if (typeof key !== "string" || key.length === 0) throw new TypeError("A security cache key is required.");
    if (typeof loader !== "function") throw new TypeError("A security cache loader is required.");
    const cached = lookup(key);
    if (cached && cached.expired !== true && now() - cached.fetchedAt < ttlMs) {
      touch(key);
      return Promise.resolve(success(cached));
    }
    const pending = inFlight.get(key);
    if (pending) return pending;
    const promise = load(key, loader, pinned === true).finally(() => inFlight.delete(key));
    inFlight.set(key, promise);
    return promise;
  }

  // Makes the next get() read the engine again while keeping the entry as
  // the last good copy (a patch action just changed what the engine knows).
  function expire(key) {
    const entry = lookup(key);
    if (entry) entry.expired = true;
  }

  return { get, expire };
}
