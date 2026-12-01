import assert from "node:assert/strict";
import test from "node:test";
import { SECURITY_PLAN_TTL_MS, createSecurityPlanCache, probeSecurity } from "../server/security-probes.mjs";
import { SecurityError } from "../server/security.mjs";

const HEALTHY = Object.freeze({ ok: true, version: "0.4.2", lastCycleAt: 1_764_550_000, reason: "" });
const FRESH_PLAN = Object.freeze({ computedAt: 1_764_550_000, stale: false, items: [] });

function engine(responses) {
  const calls = [];
  const request = async (routeId, parameters) => {
    calls.push({ routeId, parameters });
    const response = responses[routeId];
    if (response instanceof Error) throw response;
    if (typeof response === "function") return response();
    return structuredClone(response);
  };
  return { request, calls };
}

test("the probe is degraded when the engine's plan is stale, failed when unreachable", async () => {
  const stale = engine({ health: HEALTHY, plan: { ...FRESH_PLAN, stale: true } });
  const degraded = await probeSecurity(stale.request);
  assert.equal(degraded.status, "degraded");
  assert.match(degraded.detail, /stale/iu);
  assert.equal(degraded.state, "degraded");
  assert.equal(degraded.connectionState, "connected");
  assert.equal(degraded.version, "0.4.2");
  assert.deepEqual(stale.calls.map(({ routeId }) => routeId), ["health", "plan"]);

  const unreachable = engine({
    health: new SecurityError(502, "UNREACHABLE", "The security engine could not be reached."),
    plan: FRESH_PLAN
  });
  const failed = await probeSecurity(unreachable.request);
  assert.equal(failed.status, "failed");
  assert.match(failed.detail, /could not be reached/iu);
  assert.equal(failed.state, "down");
  assert.equal(failed.connectionState, "down");
  assert.equal(failed.checks[0].code, "UNREACHABLE");
  // Nothing more is asked of an engine that cannot be reached.
  assert.deepEqual(unreachable.calls.map(({ routeId }) => routeId), ["health"]);

  const wrongPin = engine({
    health: new SecurityError(502, "TLS_PIN_MISMATCH", "The certificate fingerprint did not match the configured pin."),
    plan: FRESH_PLAN
  });
  const pinFailure = await probeSecurity(wrongPin.request);
  assert.equal(pinFailure.status, "failed");
  assert.match(pinFailure.detail, /fingerprint/iu);
  assert.equal(pinFailure.connectionState, "down");
  assert.equal(pinFailure.checks[0].code, "TLS_PIN_MISMATCH");
});

test("the probe is healthy only when the engine is ok and its plan is current", async () => {
  const healthy = await probeSecurity(engine({ health: HEALTHY, plan: FRESH_PLAN }).request);
  assert.equal(healthy.status, "healthy");
  assert.equal(healthy.ok, true);
  assert.equal(healthy.state, "healthy");
  assert.deepEqual(healthy.checks.map(({ id, ok }) => [id, ok]), [["health", true], ["plan", true]]);

  const notOk = await probeSecurity(engine({
    health: { ...HEALTHY, ok: false, reason: "collector backlog" },
    plan: FRESH_PLAN
  }).request);
  assert.equal(notOk.status, "degraded");
  assert.match(notOk.detail, /collector backlog/u);
  assert.equal(notOk.checks.find(({ id }) => id === "health").code, "SECURITY_ENGINE_NOT_OK");

  // A missing flag is unknown, never assumed to be fine.
  const silentHealth = await probeSecurity(engine({ health: { version: "0.4.2" }, plan: FRESH_PLAN }).request);
  assert.equal(silentHealth.status, "degraded");
  const silentPlan = await probeSecurity(engine({ health: HEALTHY, plan: { items: [] } }).request);
  assert.equal(silentPlan.status, "degraded");
  assert.equal(silentPlan.checks.find(({ id }) => id === "plan").code, "SECURITY_PLAN_FRESHNESS_UNKNOWN");
});

test("the probe reports a rejected token and an unreadable plan without guessing", async () => {
  const rejected = await probeSecurity(engine({
    health: Object.assign(new SecurityError(502, "UNAUTHORIZED", "The security engine rejected the token."), { upstreamStatus: 401 }),
    plan: FRESH_PLAN
  }).request);
  assert.equal(rejected.status, "failed");
  assert.equal(rejected.state, "auth_required");
  assert.equal(rejected.connectionState, "auth_required");
  assert.equal(rejected.checks[0].status, 401);

  const brokenPlan = await probeSecurity(engine({
    health: HEALTHY,
    plan: Object.assign(new SecurityError(502, "UPSTREAM_ERROR", "The security engine returned an error."), { upstreamStatus: 500 })
  }).request);
  assert.equal(brokenPlan.status, "degraded");
  assert.equal(brokenPlan.checks.find(({ id }) => id === "plan").code, "UPSTREAM_ERROR");

  const lostDuringPlan = await probeSecurity(engine({
    health: HEALTHY,
    plan: new SecurityError(502, "UNREACHABLE", "The security engine did not answer in time.")
  }).request);
  assert.equal(lostDuringPlan.status, "failed");
  assert.equal(lostDuringPlan.connectionState, "down");

  // An address the network policy refuses is never reported as a reachable engine.
  const refused = await probeSecurity(engine({
    health: Object.assign(new Error("That destination is not allowed."), { code: "TARGET_NOT_ALLOWED" }),
    plan: FRESH_PLAN
  }).request);
  assert.equal(refused.status, "failed");
  assert.equal(refused.connectionState, "down");

    // Engine-supplied reason text is bounded and stripped of control characters.
  const noisy = await probeSecurity(engine({
    health: { ...HEALTHY, ok: false, reason: `bad\u0000\u001b[31m${"x".repeat(400)}` },
    plan: FRESH_PLAN
  }).request);
  assert.doesNotMatch(noisy.detail, /[\u0000-\u001f]/u);
  assert.ok(noisy.detail.length <= 240);
});

test("the plan is read again only for a new engine cycle or after five minutes", async () => {
  let clock = 1_000_000;
  const now = () => clock;
  let cycle = 1_764_550_000;
  let stale = false;
  const fake = engine({
    health: () => ({ ...HEALTHY, lastCycleAt: cycle }),
    plan: () => ({ ...FRESH_PLAN, stale })
  });
  const planCalls = () => fake.calls.filter(({ routeId }) => routeId === "plan").length;
  const planCache = createSecurityPlanCache();

  const first = await probeSecurity(fake.request, { now, planCache });
  assert.equal(first.status, "healthy");
  clock += 30_000;
  stale = true; // Not seen yet: the engine has not run a new cycle.
  const second = await probeSecurity(fake.request, { now, planCache });
  assert.equal(second.status, "healthy");
  assert.equal(planCalls(), 1, "same lastCycleAt inside the TTL reuses the verdict");
  assert.equal(fake.calls.filter(({ routeId }) => routeId === "health").length, 2, "health is read every probe");

  cycle += 900;
  const third = await probeSecurity(fake.request, { now, planCache });
  assert.equal(planCalls(), 2, "a new engine cycle reads the plan again");
  assert.equal(third.status, "degraded");

  stale = false;
  clock += SECURITY_PLAN_TTL_MS - 1;
  await probeSecurity(fake.request, { now, planCache });
  assert.equal(planCalls(), 2);
  clock += 1;
  const expired = await probeSecurity(fake.request, { now, planCache });
  assert.equal(planCalls(), 3, "the TTL expiring reads the plan again");
  assert.equal(expired.status, "healthy");

  // A cached "did not say" verdict stays degraded; it is never upgraded.
  const silent = engine({ health: HEALTHY, plan: { items: [] } });
  const silentCache = createSecurityPlanCache();
  await probeSecurity(silent.request, { now, planCache: silentCache });
  const reused = await probeSecurity(silent.request, { now, planCache: silentCache });
  assert.equal(silent.calls.filter(({ routeId }) => routeId === "plan").length, 1);
  assert.equal(reused.status, "degraded");

  // No cache (drafts, connection tests): the plan is read every time.
  const uncached = engine({ health: HEALTHY, plan: FRESH_PLAN });
  await probeSecurity(uncached.request, { now });
  await probeSecurity(uncached.request, { now });
  assert.equal(uncached.calls.filter(({ routeId }) => routeId === "plan").length, 2);
});

test("an oversized plan, a refused address and a busy broker each say what happened", async () => {
  const oversized = await probeSecurity(engine({
    health: HEALTHY,
    plan: new SecurityError(502, "TOO_LARGE", "The security engine response exceeded its safety limit.")
  }).request);
  assert.equal(oversized.status, "degraded");
  assert.match(oversized.detail, /fix plan is larger than Helmsman reads/u);
  assert.equal(oversized.checks.find(({ id }) => id === "plan").code, "TOO_LARGE");

  const refused = await probeSecurity(engine({
    health: Object.assign(new Error("outside policy"), { code: "TARGET_NOT_ALLOWED" }),
    plan: FRESH_PLAN
  }).request);
  assert.equal(refused.status, "failed");
  assert.equal(refused.detail, "Helmsman's network policy doesn't allow this engine address.");

  const busy = await probeSecurity(engine({
    health: Object.assign(new Error("busy"), { code: "BROKER_BUSY" }),
    plan: FRESH_PLAN
  }).request);
  assert.equal(busy.status, "failed");
  assert.equal(busy.detail, "Helmsman is busy; will retry.");
});
