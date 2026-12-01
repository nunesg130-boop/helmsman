// Last-good memory for the browser's security engine reads.
//
// Each key (connection, route id and validated parameters) keeps the last
// successful engine body. Within the TTL that body is served as current.
// After it, the next request loads again; if that load fails the last good
// body is still returned, but marked `available: false` with the failure's
// reason and when it was last good, so it is never presented as current.
// Concurrent requests for one key share a single load.

export const SECURITY_CACHE_TTL_MS = 60_000;
export const SECURITY_CACHE_MAX_ENTRIES = 256;

const REASON = /^[A-Z][A-Z0-9_]{0,63}$/u;

function defaultDescribeFailure(error) {
  const code = typeof error?.code === "string" && REASON.test(error.code) ? error.code : "ENGINE_ERROR";
  return { reason: code };
}

function isoTime(milliseconds) {
  return new Date(milliseconds).toISOString();
}

/**
 * createSecurityCache({ ttlMs, maxEntries, now, describeFailure })
 *   → { get(key, loader), clear() }
 *
 * `get` resolves with `{ available, reason, fetchedAt, lastGoodAt, engine }`
 * and never rejects for a loader failure. `describeFailure(error)` returns
 * `{ reason, ...extra }`; extra fields (such as `upstreamStatus`) are added
 * to the failure response.
 */
export function createSecurityCache({
  ttlMs = SECURITY_CACHE_TTL_MS,
  maxEntries = SECURITY_CACHE_MAX_ENTRIES,
  now = Date.now,
  describeFailure = defaultDescribeFailure
} = {}) {
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 0) throw new TypeError("The security cache TTL must be a whole number of milliseconds.");
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) throw new TypeError("The security cache needs room for at least one entry.");
  // key -> { engine, fetchedAt (ms) }; Map order doubles as least-recently-used order.
  const entries = new Map();
  const inFlight = new Map();

  function remember(key, entry) {
    entries.delete(key);
    entries.set(key, entry);
    while (entries.size > maxEntries) entries.delete(entries.keys().next().value);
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
    const lastGood = entries.get(key);
    if (!lastGood) {
      return { available: false, reason, ...extra, fetchedAt: null, lastGoodAt: null, engine: null };
    }
    const at = isoTime(lastGood.fetchedAt);
    return { available: false, reason, ...extra, fetchedAt: at, lastGoodAt: at, engine: lastGood.engine };
  }

  async function load(key, loader) {
    try {
      const engine = await loader();
      const entry = { engine, fetchedAt: now() };
      remember(key, entry);
      return success(entry);
    } catch (error) {
      return failure(key, error);
    }
  }

  function get(key, loader) {
    if (typeof key !== "string" || key.length === 0) throw new TypeError("A security cache key is required.");
    if (typeof loader !== "function") throw new TypeError("A security cache loader is required.");
    const cached = entries.get(key);
    if (cached && now() - cached.fetchedAt < ttlMs) return Promise.resolve(success(cached));
    const pending = inFlight.get(key);
    if (pending) return pending;
    const promise = load(key, loader).finally(() => inFlight.delete(key));
    inFlight.set(key, promise);
    return promise;
  }

  function clear() {
    entries.clear();
  }

  return { get, clear };
}
