// Health probe for the helmsman-security engine. Two fixed reads: the
// engine's own health (`/api/v1/health`) and whether its fix plan is current
// (`/api/v1/plan` `stale`). The caller supplies `requestSecurity(routeId)`,
// which owns DNS pinning, the TLS pin, the token, deadlines and response
// limits, and resolves with the already-normalised body or throws a
// SecurityError.
//
// The result keeps the monitor's probe shape (ok, state, connectionState,
// version, checks) and adds a plain summary:
//   status: "healthy" | "degraded" | "failed", detail: one sentence.
// A flag the engine did not send is treated as unknown, never as fine.

// Errors where the pinned engine did answer, but not usefully. Every other
// error (unreachable, wrong pin, no pin, address refused by the network
// policy, broker busy) means Helmsman got no trustworthy answer at all.
const ENGINE_ANSWERED = new Set(["UPSTREAM_ERROR", "TOO_LARGE"]);
const AUTH_FAILURES = new Set(["UNAUTHORIZED"]);
const POLICY_REFUSALS = new Set(["TARGET_NOT_ALLOWED", "TARGET_ADDRESS_CHANGED", "DNS_MIXED_POLICY"]);

// The plan can be up to 1 MiB, so it is not read on every monitor cycle. It
// is read again only when the engine reports a new cycle (`lastCycleAt`
// changed) or this long has passed since the last read.
export const SECURITY_PLAN_TTL_MS = 5 * 60 * 1_000;

/**
 * A per-connection memory of the last plan read: the engine cycle it saw,
 * when it was read, and the freshness verdict (true, false, or null when the
 * engine did not say). Create one per saved connection and pass it to every
 * probe of that connection; drafts and one-off tests pass none.
 */
export function createSecurityPlanCache() {
  return { lastCycleAt: null, readAt: null, stale: undefined };
}

function noAnswer(error) {
  return Boolean(error) && !ENGINE_ANSWERED.has(errorCode(error));
}
const MAX_DETAIL_LENGTH = 240;

function boundedText(value, maximum) {
  const text = typeof value === "string" ? value : "";
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu, " ").replace(/\s+/gu, " ").trim().slice(0, maximum);
}

function errorCode(error) {
  return typeof error?.code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/u.test(error.code) ? error.code : "SECURITY_ENGINE_ERROR";
}

function upstreamStatus(error) {
  const status = Number(error?.upstreamStatus);
  return Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
}

function check(id, label, ok, options = {}) {
  return {
    id,
    label,
    ok,
    state: ok ? "healthy" : options.state || "degraded",
    importance: options.importance || "important",
    code: ok ? null : options.code || "SECURITY_CHECK_FAILED",
    status: options.status ?? null,
    latencyMs: Number.isFinite(options.latencyMs) && options.latencyMs >= 0
      ? Math.min(Math.round(options.latencyMs), 60_000)
      : null,
    metrics: {},
    reports: []
  };
}

function result(status, detail, { state, connectionState, version = null, checks }) {
  return {
    status,
    detail: boundedText(detail, MAX_DETAIL_LENGTH),
    ok: status === "healthy",
    state,
    connectionState,
    version,
    checks,
    metrics: {}
  };
}

function failedResult(error, checks, label) {
  const code = errorCode(error);
  const auth = AUTH_FAILURES.has(code);
  checks.push(check(label.id, label.text, false, {
    state: auth ? "auth_required" : "down",
    importance: "critical",
    code,
    status: upstreamStatus(error)
  }));
  const detail = code === "TLS_PIN_MISMATCH"
    ? "The engine's certificate fingerprint did not match the configured pin."
    : code === "PIN_NOT_CONFIGURED"
      ? "The engine connection has no certificate fingerprint to pin."
      : auth
        ? "The engine rejected the saved API token."
        : POLICY_REFUSALS.has(code)
          ? "Helmsman's network policy doesn't allow this engine address."
          : code === "BROKER_BUSY"
            ? "Helmsman is busy; will retry."
            : "The security engine could not be reached.";
  return result("failed", detail, {
    state: auth ? "auth_required" : "down",
    // A rejected token is reported as such (the pin was already verified),
    // so the connection is never shown as "credential verified".
    connectionState: auth ? "auth_required" : "down",
    checks
  });
}

/**
 * Runs the bounded, GET-only engine health probe.
 */
export async function probeSecurity(requestSecurity, options = {}) {
  if (typeof requestSecurity !== "function") throw new TypeError("A security engine request function is required.");
  const now = typeof options.now === "function" ? options.now : Date.now;
  const checks = [];

  const run = async (routeId) => {
    const started = now();
    try {
      const body = await requestSecurity(routeId, {});
      return { body, error: null, latencyMs: now() - started };
    } catch (error) {
      return { body: null, error, latencyMs: now() - started };
    }
  };

  const health = await run("health");
  if (noAnswer(health.error)) {
    return failedResult(health.error, checks, { id: "health", text: "Engine health" });
  }
  const version = boundedText(health.body?.version, 64) || null;
  let healthDetail = "";
  if (health.error) {
    checks.push(check("health", "Engine health", false, {
      importance: "critical",
      code: errorCode(health.error),
      status: upstreamStatus(health.error),
      latencyMs: health.latencyMs
    }));
    healthDetail = "The engine answered its health check with an error.";
  } else if (health.body?.ok === true) {
    checks.push(check("health", "Engine health", true, { importance: "critical", latencyMs: health.latencyMs }));
  } else {
    const reported = health.body?.ok === false;
    checks.push(check("health", "Engine health", false, {
      importance: "critical",
      code: reported ? "SECURITY_ENGINE_NOT_OK" : "SECURITY_ENGINE_HEALTH_UNKNOWN",
      latencyMs: health.latencyMs
    }));
    const reason = boundedText(health.body?.reason, 160);
    healthDetail = reported
      ? `The engine reports a problem${reason ? `: ${reason}` : "."}`
      : "The engine did not report whether it is healthy.";
  }

  // Read the plan only when the engine has run a new cycle or the cached
  // verdict is older than the TTL. A missing or unknown verdict is degraded.
  const cache = options.planCache && typeof options.planCache === "object" ? options.planCache : null;
  const cycle = Number.isFinite(health.body?.lastCycleAt) ? health.body.lastCycleAt : null;
  const current = now();
  const reusable = cache
    && cycle !== null
    && cache.lastCycleAt === cycle
    && Number.isFinite(cache.readAt)
    && current - cache.readAt >= 0
    && current - cache.readAt < SECURITY_PLAN_TTL_MS
    && cache.stale !== undefined;
  let planDetail = "";
  let verdict;
  let planLatency = null;
  if (reusable) {
    verdict = cache.stale;
  } else {
    const plan = await run("plan");
    if (noAnswer(plan.error)) {
      return failedResult(plan.error, checks, { id: "plan", text: "Fix plan freshness" });
    }
    planLatency = plan.latencyMs;
    if (plan.error) {
      const code = errorCode(plan.error);
      checks.push(check("plan", "Fix plan freshness", false, {
        code,
        status: upstreamStatus(plan.error),
        latencyMs: plan.latencyMs
      }));
      planDetail = code === "TOO_LARGE"
        ? "The engine's fix plan is larger than Helmsman reads."
        : "The engine's fix plan could not be read.";
      // A failed read leaves nothing to reuse: the next probe reads again.
      if (cache) Object.assign(cache, createSecurityPlanCache());
    } else {
      verdict = typeof plan.body?.stale === "boolean" ? plan.body.stale : null;
      if (cache) Object.assign(cache, { lastCycleAt: cycle, readAt: current, stale: verdict });
    }
  }
  if (!planDetail) {
    if (verdict === false) {
      checks.push(check("plan", "Fix plan freshness", true, { latencyMs: planLatency }));
    } else {
      checks.push(check("plan", "Fix plan freshness", false, {
        code: verdict === true ? "SECURITY_PLAN_STALE" : "SECURITY_PLAN_FRESHNESS_UNKNOWN",
        latencyMs: planLatency
      }));
      planDetail = verdict === true
        ? "The engine's fix plan is stale."
        : "The engine did not say whether its fix plan is current.";
    }
  }

  const problems = [healthDetail, planDetail].filter(Boolean);
  if (!problems.length) {
    return result("healthy", "The engine is healthy and its fix plan is current.", {
      state: "healthy",
      connectionState: "connected",
      version,
      checks
    });
  }
  return result("degraded", problems.join(" "), {
    state: "degraded",
    connectionState: "connected",
    version,
    checks
  });
}
