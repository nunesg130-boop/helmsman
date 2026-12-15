import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createBroker, createHttpServer } from "../server/broker.mjs";
import { createControlPlane, ControlPlaneError } from "../server/control-plane.mjs";
import { StateStore } from "../server/state.mjs";
import { SecurityError } from "../server/security.mjs";
import { createSecurityCache } from "../server/security-cache.mjs";

const SECURITY_TOKEN = "hs_read-only-engine-token-that-must-remain-encrypted";
const SECURITY_PIN = "ef".repeat(32);
const PLAN_ID = "0123456789abcdef";
const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function request(port, pathname, options = {}) {
  const body = options.body === undefined ? null : Buffer.from(JSON.stringify(options.body), "utf8");
  return new Promise((resolve, reject) => {
    const outgoing = http.request({
      hostname: "127.0.0.1",
      port,
      path: pathname,
      method: options.method || "GET",
      headers: {
        Host: `127.0.0.1:${port}`,
        ...(options.origin ? { Origin: options.origin } : {}),
        ...(options.cookie ? { Cookie: options.cookie } : {}),
        ...(options.csrf ? { "X-Helmsman-Csrf": options.csrf } : {}),
        ...(body ? { "Content-Type": "application/json", "Content-Length": String(body.length) } : {})
      }
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => {
        const bytes = Buffer.concat(chunks);
        resolve({
          status: response.statusCode,
          headers: response.headers,
          json: bytes.length ? JSON.parse(bytes.toString("utf8")) : null
        });
      });
    });
    outgoing.on("error", reject);
    outgoing.end(body || undefined);
  });
}

// `read(input)` stands in for the broker's executeSecurityRead; every call is
// recorded with its route id, parameters and decrypted token.
async function start({ read, patch, ...extra } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "helmsman-security-control-"));
  const store = new StateStore(root);
  await store.initialize();
  const setupToken = await store.rotateUnclaimedSetupToken();
  const reads = [];
  const patches = [];
  const controlPlane = await createControlPlane({
    stateStore: store,
    dataDir: root,
    version: "test",
    ...extra,
    lookup: async (hostname) => {
      assert.equal(hostname, "security-1.test");
      return [{ address: "10.20.30.70", family: 4 }];
    },
    executeSecurityRead: async (input) => {
      reads.push({
        type: input.service.type,
        url: input.target.url,
        address: input.targetResolution.pinned.address,
        token: input.credentials.token.toString("utf8"),
        routeId: input.routeId,
        parameters: structuredClone(input.parameters)
      });
      return read ? read(input) : { route: input.routeId };
    },
    executeSecurityPatch: async (input) => {
      patches.push({
        action: input.action,
        input: structuredClone(input.input),
        patchKey: Buffer.isBuffer(input.patchKey) ? input.patchKey.toString("utf8") : input.patchKey,
        keys: Object.keys(input).sort()
      });
      return patch ? patch(input) : { job: { id: "dddddddddddd", state: "previewed" } };
    }
  });
  const server = http.createServer(async (incoming, response) => {
    try {
      const url = new URL(incoming.url, `http://${incoming.headers.host}`);
      if (!await controlPlane.handle(incoming, response, url)) {
        response.statusCode = 404;
        response.end();
      }
    } catch (error) {
      const payload = Buffer.from(JSON.stringify({
        code: error?.code || "INTERNAL_ERROR",
        message: error instanceof ControlPlaneError ? error.message : "Request failed."
      }), "utf8");
      response.statusCode = error instanceof ControlPlaneError ? error.status : 500;
      response.setHeader("Content-Type", "application/json");
      response.end(payload);
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    root,
    store,
    setupToken,
    reads,
    patches,
    controlPlane,
    server,
    port: server.address().port,
    origin: `http://127.0.0.1:${server.address().port}`
  };
}

async function stop(context) {
  await new Promise((resolve) => context.server.close(resolve));
  await context.controlPlane.close();
  await rm(context.root, { recursive: true, force: true });
}

async function claim(context) {
  const response = await request(context.port, "/api/v2/setup/claim", {
    method: "POST",
    origin: context.origin,
    body: {
      setupToken: context.setupToken,
      deviceName: "Security test browser",
      origin: context.origin,
      allowedCidrs: ["10.0.0.0/8"],
      allowPublicHttps: false
    }
  });
  assert.equal(response.status, 201, JSON.stringify(response.json));
  return {
    origin: context.origin,
    cookie: response.headers["set-cookie"][0].split(";", 1)[0],
    csrf: response.json.csrfToken
  };
}

async function createEngine(context, authentication, overrides = {}) {
  const response = await request(context.port, "/api/v2/infrastructure/services", {
    method: "POST",
    ...authentication,
    body: {
      type: "security",
      displayName: "Security engine",
      url: "https://security-1.test:8443/",
      enabled: true,
      monitoringEnabled: true,
      authMode: "bearer",
      tlsMode: "pinned",
      certificateFingerprint: SECURITY_PIN,
      credentials: { token: SECURITY_TOKEN },
      ...overrides
    }
  });
  assert.equal(response.status, 201, JSON.stringify(response.json));
  return response.json;
}

function get(context, authentication, pathname) {
  return request(context.port, pathname, { cookie: authentication?.cookie, origin: authentication?.origin });
}

test("security routes require a signed-in session", async () => {
  const context = await start();
  try {
    const authentication = await claim(context);
    await createEngine(context, authentication);
    for (const pathname of [
      "/api/v2/security/plan",
      `/api/v2/security/plan/${PLAN_ID}`,
      "/api/v2/security/holds",
      "/api/v2/security/in-depth/machines",
      "/api/v2/security/in-depth/machine/host-1",
      "/api/v2/security/in-depth/vulnerabilities"
    ]) {
      const response = await request(context.port, pathname, { origin: context.origin });
      assert.equal(response.status, 401, `${pathname}: ${JSON.stringify(response.json)}`);
      assert.equal(Object.hasOwn(response.json, "engine"), false);
    }
    // Authentication comes before routing: unknown, malformed and non-GET
    // requests without a session learn nothing about the route table.
    for (const [method, pathname] of [
      ["GET", "/api/v2/security/nope"],
      ["GET", "/api/v2/security/health"],
      ["GET", "/api/v2/security/in-depth/posture"],
      ["GET", "/api/v2/security/plan/"],
      ["GET", "/api/v2/security/plan/NOT-AN-ID?x=1"],
      ["GET", "/api/v2/security/in-depth/machine/%E0%A4%A"],
      ["GET", "/api/v2/security/in-depth/machine/a/b"],
      ["POST", "/api/v2/security/plan"],
      ["DELETE", "/api/v2/security/whatever"]
    ]) {
      const response = await request(context.port, pathname, { method, origin: context.origin });
      assert.equal(response.status, 401, `${method} ${pathname}: ${JSON.stringify(response.json)}`);
    }
    assert.equal(context.reads.length, 0);
  } finally {
    await stop(context);
  }
});

test("non-GET is refused", async () => {
  const context = await start();
  try {
    const authentication = await claim(context);
    await createEngine(context, authentication);
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      for (const pathname of ["/api/v2/security/plan", "/api/v2/security/holds", "/api/v2/security/in-depth/images"]) {
        const response = await request(context.port, pathname, { method, ...authentication, body: {} });
        assert.equal(response.status, 405, `${method} ${pathname}: ${JSON.stringify(response.json)}`);
        assert.equal(response.json.code, "METHOD_NOT_ALLOWED");
      }
    }
    assert.equal(context.reads.length, 0);
  } finally {
    await stop(context);
  }
});

test("a reachable engine's plan is returned through the saved connection", async () => {
  const plan = { generatedAt: "2026-11-30T10:00:00Z", stale: false, items: [] };
  const context = await start({ read: () => plan });
  try {
    const authentication = await claim(context);
    await createEngine(context, authentication);
    const response = await get(context, authentication, "/api/v2/security/plan");
    assert.equal(response.status, 200, JSON.stringify(response.json));
    assert.equal(response.json.available, true);
    assert.equal(response.json.reason, null);
    assert.deepEqual(response.json.engine, plan);
    assert.equal(typeof response.json.fetchedAt, "string");
    assert.equal(response.json.lastGoodAt, response.json.fetchedAt);
    assert.match(response.headers["cache-control"], /no-store/u);
    assert.deepEqual(context.reads, [{
      type: "security",
      url: "https://security-1.test:8443",
      address: "10.20.30.70",
      token: SECURITY_TOKEN,
      routeId: "plan",
      parameters: {}
    }]);
    assert.equal(JSON.stringify(response.json).includes(SECURITY_TOKEN), false);
  } finally {
    await stop(context);
  }
});

test("engine unreachable: last good plan is returned with available:false and lastGoodAt", async () => {
  const plan = { generatedAt: "2026-11-30T10:00:00Z", stale: false, items: [{ id: PLAN_ID }] };
  let reachable = true;
  const context = await start({
    securityCacheTtlMs: 0,
    read: () => {
      if (!reachable) throw new SecurityError(502, "UNREACHABLE", "The security engine could not be reached.");
      return plan;
    }
  });
  try {
    const authentication = await claim(context);
    await createEngine(context, authentication);
    const good = await get(context, authentication, "/api/v2/security/plan");
    assert.equal(good.status, 200, JSON.stringify(good.json));
    assert.equal(good.json.available, true);

    reachable = false;
    const stale = await get(context, authentication, "/api/v2/security/plan");
    assert.equal(stale.status, 200, JSON.stringify(stale.json));
    assert.equal(stale.json.available, false);
    assert.equal(stale.json.reason, "UNREACHABLE");
    assert.deepEqual(stale.json.engine, plan);
    assert.equal(stale.json.lastGoodAt, good.json.fetchedAt);
    assert.equal(stale.json.fetchedAt, good.json.fetchedAt);
    assert.equal(context.reads.length, 2);

    reachable = true;
    const recovered = await get(context, authentication, "/api/v2/security/plan");
    assert.equal(recovered.json.available, true);
    assert.equal(recovered.json.reason, null);
  } finally {
    await stop(context);
  }
});

test("engine unreachable and nothing cached: available:false, engine:null", async () => {
  const context = await start({
    read: () => { throw new SecurityError(502, "UNREACHABLE", "The security engine could not be reached."); }
  });
  try {
    const authentication = await claim(context);
    await createEngine(context, authentication);
    for (const pathname of ["/api/v2/security/plan", "/api/v2/security/holds", "/api/v2/security/in-depth/routes"]) {
      const response = await get(context, authentication, pathname);
      assert.equal(response.status, 200, JSON.stringify(response.json));
      assert.equal(response.json.available, false);
      assert.equal(response.json.reason, "UNREACHABLE");
      assert.equal(response.json.engine, null);
      assert.equal(response.json.lastGoodAt, null);
    }
  } finally {
    await stop(context);
  }
});

test("transport and broker failures become reason codes, never browser errors", async () => {
  let failure = null;
  const context = await start({ securityCacheTtlMs: 0, read: () => { throw failure; } });
  try {
    const authentication = await claim(context);
    await createEngine(context, authentication);
    const upstream = new SecurityError(502, "UPSTREAM_ERROR", "The security engine answered 503.");
    upstream.upstreamStatus = 503;
    const busy = new Error("The broker concurrency limit has been reached.");
    busy.code = "BROKER_BUSY";
    busy.status = 503;
    const cases = [
      [new SecurityError(502, "TLS_PIN_MISMATCH", "pin"), "TLS_PIN_MISMATCH"],
      [new SecurityError(500, "PIN_NOT_CONFIGURED", "pin"), "PIN_NOT_CONFIGURED"],
      [new SecurityError(502, "UNAUTHORIZED", "token"), "UNAUTHORIZED"],
      [new SecurityError(502, "TOO_LARGE", "big"), "TOO_LARGE"],
      [new SecurityError(500, "INVALID_TARGET", "target"), "INVALID_TARGET"],
      [busy, "BROKER_BUSY"],
      [new Error("surprise"), "ENGINE_ERROR"]
    ];
    for (const [error, reason] of cases) {
      failure = error;
      const response = await get(context, authentication, "/api/v2/security/holds");
      assert.equal(response.status, 200, JSON.stringify(response.json));
      assert.equal(response.json.available, false);
      assert.equal(response.json.reason, reason);
      assert.equal(Object.hasOwn(response.json, "upstreamStatus"), false);
    }
    failure = upstream;
    const response = await get(context, authentication, "/api/v2/security/holds");
    assert.equal(response.json.reason, "UPSTREAM_ERROR");
    assert.equal(response.json.upstreamStatus, 503);
    assert.equal(JSON.stringify(response.json).includes("surprise"), false);
  } finally {
    await stop(context);
  }
});

test("no security connection configured: available:false, reason NOT_CONFIGURED", async () => {
  const context = await start();
  try {
    const authentication = await claim(context);
    const missing = await get(context, authentication, "/api/v2/security/plan");
    assert.equal(missing.status, 200, JSON.stringify(missing.json));
    // No marks store in this harness: marks are unknown, not empty.
    assert.deepEqual(missing.json, { available: false, reason: "NOT_CONFIGURED", fetchedAt: null, lastGoodAt: null, engine: null, marks: null, alerts: { off: true, reason: "UNAVAILABLE" } });

    const engine = await createEngine(context, authentication, { enabled: false });
    for (const pathname of ["/api/v2/security/plan", "/api/v2/security/in-depth/machines"]) {
      const disabled = await get(context, authentication, pathname);
      assert.equal(disabled.status, 200, JSON.stringify(disabled.json));
      assert.equal(disabled.json.available, false);
      assert.equal(disabled.json.reason, "NOT_CONFIGURED");
      assert.equal(disabled.json.engine, null);
    }
    assert.equal(context.reads.length, 0);

    // Enabling it again reads from the engine.
    const enabled = await request(context.port, `/api/v2/infrastructure/services/${engine.id}`, {
      method: "PUT",
      ...authentication,
      body: { enabled: true }
    });
    assert.equal(enabled.status, 200, JSON.stringify(enabled.json));
    const read = await get(context, authentication, "/api/v2/security/plan");
    assert.equal(read.json.available, true);
    assert.equal(context.reads.length, 1);
  } finally {
    await stop(context);
  }
});

test("plan item and in-depth routes pass validated parameters only", async () => {
  const context = await start();
  try {
    const authentication = await claim(context);
    await createEngine(context, authentication);
    const accepted = [
      [`/api/v2/security/plan/${PLAN_ID}`, "planItem", { id: PLAN_ID }],
      [`/api/v2/security/plan/${PLAN_ID}?page=2&pageSize=50`, "planItem", { id: PLAN_ID, page: "2", pageSize: "50" }],
      ["/api/v2/security/holds", "holds", {}],
      ["/api/v2/security/in-depth/machines?page=3", "assets", { page: "3" }],
      ["/api/v2/security/in-depth/machine/host%201.lan", "asset", { key: "host 1.lan" }],
      ["/api/v2/security/in-depth/routes", "exposure", {}],
      ["/api/v2/security/in-depth/images", "images", {}],
      ["/api/v2/security/in-depth/unknowns?pageSize=20", "unknowns", { pageSize: "20" }],
      ["/api/v2/security/in-depth/issues?page=1&pageSize=10", "issues", { page: "1", pageSize: "10" }],
      [
        "/api/v2/security/in-depth/vulnerabilities?asset=host-1&kev=true&severity=high&limit=50&offset=100",
        "vulnerabilities",
        { asset: "host-1", kev: "true", severity: "high", limit: "50", offset: "100" }
      ]
    ];
    for (const [pathname, routeId, parameters] of accepted) {
      const before = context.reads.length;
      const response = await get(context, authentication, pathname);
      assert.equal(response.status, 200, `${pathname}: ${JSON.stringify(response.json)}`);
      assert.equal(response.json.available, true);
      assert.deepEqual(response.json.engine, { route: routeId });
      assert.equal(context.reads.length, before + 1, pathname);
      assert.equal(context.reads.at(-1).routeId, routeId);
      assert.deepEqual(context.reads.at(-1).parameters, parameters, pathname);
    }

    const before = context.reads.length;
    const refused = [
      ["/api/v2/security/plan?page=1", 400, "INVALID_PARAMETERS"],
      ["/api/v2/security/holds?x=1", 400, "INVALID_PARAMETERS"],
      [`/api/v2/security/plan/${PLAN_ID}?id=fedcba9876543210`, 400, "INVALID_PARAMETERS"],
      [`/api/v2/security/plan/${PLAN_ID}?page=0`, 400, "INVALID_PARAMETERS"],
      [`/api/v2/security/plan/${PLAN_ID}?pageSize=201`, 400, "INVALID_PARAMETERS"],
      [`/api/v2/security/plan/${PLAN_ID}?page=1&page=2`, 400, "INVALID_PARAMETERS"],
      ["/api/v2/security/plan/NOT-AN-ID", 400, "INVALID_PARAMETERS"],
      ["/api/v2/security/plan/0123456789ABCDEF", 400, "INVALID_PARAMETERS"],
      ["/api/v2/security/in-depth/machines?sort=name", 400, "INVALID_PARAMETERS"],
      // URL parsing folds an encoded ".." away before routing.
      ["/api/v2/security/in-depth/machine/%2E%2E", 404, "NOT_FOUND"],
      ["/api/v2/security/in-depth/machine/a%00b", 400, "INVALID_PARAMETERS"],
      ["/api/v2/security/in-depth/machine/%E0%A4%A", 400, "INVALID_PARAMETERS"],
      ["/api/v2/security/in-depth/machine/host-1?key=other", 400, "INVALID_PARAMETERS"],
      ["/api/v2/security/in-depth/routes?page=1", 400, "INVALID_PARAMETERS"],
      ["/api/v2/security/in-depth/images?limit=1", 400, "INVALID_PARAMETERS"],
      ["/api/v2/security/in-depth/vulnerabilities?severity=urgent", 400, "INVALID_PARAMETERS"],
      ["/api/v2/security/in-depth/vulnerabilities?limit=201", 400, "INVALID_PARAMETERS"],
      ["/api/v2/security/in-depth/vulnerabilities?cve=CVE-2026-1", 400, "INVALID_PARAMETERS"],
      ["/api/v2/security/in-depth/vulnerabilities?page=1", 400, "INVALID_PARAMETERS"],
      ["/api/v2/security/in-depth/posture", 404, "NOT_FOUND"],
      ["/api/v2/security/in-depth/machine/", 404, "NOT_FOUND"],
      ["/api/v2/security/in-depth/machine/a/b", 404, "NOT_FOUND"],
      ["/api/v2/security/health", 404, "NOT_FOUND"],
      ["/api/v2/security/plan/", 404, "NOT_FOUND"]
    ];
    for (const [pathname, status, code] of refused) {
      const response = await get(context, authentication, pathname);
      assert.equal(response.status, status, `${pathname}: ${JSON.stringify(response.json)}`);
      assert.equal(response.json.code, code, pathname);
    }
    assert.equal(context.reads.length, before);
  } finally {
    await stop(context);
  }
});

test("reads within the TTL are served from memory and concurrent loads are shared", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  const context = await start({
    read: async (input) => {
      calls += 1;
      if (input.routeId === "plan") await gate;
      return { route: input.routeId, call: calls };
    }
  });
  try {
    const authentication = await claim(context);
    await createEngine(context, authentication);
    const concurrent = Promise.all([1, 2, 3].map(() => get(context, authentication, "/api/v2/security/plan")));
    // Let all three requests reach the cache before the engine answers.
    for (let waited = 0; context.reads.length < 1 && waited < 2_000; waited += 5) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(context.reads.length, 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    const responses = await concurrent;
    assert.equal(context.reads.filter(({ routeId }) => routeId === "plan").length, 1);
    for (const response of responses) {
      assert.equal(response.status, 200);
      assert.deepEqual(response.json, responses[0].json);
    }

    // A later read within the TTL does not call the engine again.
    const cached = await get(context, authentication, "/api/v2/security/plan");
    assert.deepEqual(cached.json, responses[0].json);
    assert.equal(context.reads.length, 1);

    // Different validated parameters are different cache entries.
    await get(context, authentication, "/api/v2/security/in-depth/machines?page=1");
    await get(context, authentication, "/api/v2/security/in-depth/machines?page=2");
    await get(context, authentication, "/api/v2/security/in-depth/machines?page=1");
    assert.equal(context.reads.length, 3);
  } finally {
    release();
    await stop(context);
  }
});

test("a changed connection does not serve the previous connection's data", async () => {
  let generation = 1;
  const context = await start({ read: () => ({ generation }) });
  try {
    const authentication = await claim(context);
    const engine = await createEngine(context, authentication);
    const first = await get(context, authentication, "/api/v2/security/plan");
    assert.deepEqual(first.json.engine, { generation: 1 });
    generation = 2;
    const repinned = await request(context.port, `/api/v2/infrastructure/services/${engine.id}`, {
      method: "PUT",
      ...authentication,
      body: { certificateFingerprint: "ab".repeat(32), credentials: { token: SECURITY_TOKEN } }
    });
    assert.equal(repinned.status, 200, JSON.stringify(repinned.json));
    const second = await get(context, authentication, "/api/v2/security/plan");
    assert.deepEqual(second.json.engine, { generation: 2 });
    assert.equal(context.reads.length, 2);
  } finally {
    await stop(context);
  }
});

test("security cache: fresh within the TTL, last good after a failure, nothing invented", async () => {
  let clock = 1_000_000;
  const cache = createSecurityCache({ ttlMs: 60_000, now: () => clock });
  let loads = 0;
  const ok = async () => { loads += 1; return { n: loads }; };
  const down = async () => { loads += 1; const error = new Error("down"); error.code = "UNREACHABLE"; throw error; };

  const empty = await cache.get("plan", down);
  assert.deepEqual(empty, { available: false, reason: "UNREACHABLE", fetchedAt: null, lastGoodAt: null, engine: null });

  const first = await cache.get("plan", ok);
  assert.equal(first.available, true);
  assert.deepEqual(first.engine, { n: 2 });
  assert.equal(first.fetchedAt, new Date(1_000_000).toISOString());

  clock += 59_999;
  assert.deepEqual(await cache.get("plan", down), first);
  assert.equal(loads, 2);

  clock += 1;
  const stale = await cache.get("plan", down);
  assert.equal(loads, 3);
  assert.deepEqual(stale, {
    available: false,
    reason: "UNREACHABLE",
    fetchedAt: first.fetchedAt,
    lastGoodAt: first.fetchedAt,
    engine: { n: 2 }
  });

  const malformed = await cache.get("other", async () => { throw Object.assign(new Error("x"), { code: "not a code" }); });
  assert.equal(malformed.reason, "ENGINE_ERROR");
});

test("browsing more than 256 distinct keys keeps the last good plan", async () => {
  let reachable = true;
  const context = await start({
    securityCacheTtlMs: 0,
    read: (input) => {
      if (!reachable) throw new SecurityError(502, "UNREACHABLE", "The security engine could not be reached.");
      return { route: input.routeId, page: input.parameters.page ?? null };
    }
  });
  try {
    const authentication = await claim(context);
    await createEngine(context, authentication);
    const plan = await get(context, authentication, "/api/v2/security/plan");
    assert.equal(plan.json.available, true);
    const holds = await get(context, authentication, "/api/v2/security/holds");
    assert.equal(holds.json.available, true);
    for (let page = 1; page <= 300; page += 1) {
      const response = await get(context, authentication, `/api/v2/security/in-depth/machines?page=${page}`);
      assert.equal(response.json.available, true);
    }
    reachable = false;
    const stalePlan = await get(context, authentication, "/api/v2/security/plan");
    assert.equal(stalePlan.json.available, false);
    assert.equal(stalePlan.json.reason, "UNREACHABLE");
    assert.deepEqual(stalePlan.json.engine, plan.json.engine);
    assert.equal(stalePlan.json.lastGoodAt, plan.json.fetchedAt);
    const staleHolds = await get(context, authentication, "/api/v2/security/holds");
    assert.deepEqual(staleHolds.json.engine, holds.json.engine);
    // The earliest machine pages were evicted; the latest are still there.
    assert.equal((await get(context, authentication, "/api/v2/security/in-depth/machines?page=1")).json.engine, null);
    assert.deepEqual(
      (await get(context, authentication, "/api/v2/security/in-depth/machines?page=300")).json.engine,
      { route: "assets", page: "300" }
    );
  } finally {
    await stop(context);
  }
});

test("security reads survive a Jellyfin outage", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helmsman-security-jellyfin-"));
  const realDateNow = Date.now;
  let jellyfinUp = true;
  let context = null;
  const identity = { ServerId: "server-1", Id: "user-1", Name: "Owner", Policy: { IsAdministrator: true, IsDisabled: false } };
  const reply = (body, status = 200) => ({
    status,
    body: Buffer.from(JSON.stringify(body), "utf8"),
    contentType: "application/json",
    cookies: []
  });
  try {
    const broker = await createBroker({
      dataDir: path.join(root, "data"),
      rootDir: PROJECT_ROOT,
      lookup: async (hostname) => {
        if (hostname === "media.test") return [{ address: "10.20.30.40", family: 4 }];
        throw new Error(`unexpected hostname ${hostname}`);
      },
      dispatchUpstream: async (input) => {
        const pathName = input.route.upstreamPath;
        if (!jellyfinUp) throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
        if (pathName === "/Users/AuthenticateByName") {
          return { ...reply({ AccessToken: "browser-token", ServerId: "server-1", User: identity }), loginSession: null };
        }
        if (pathName === "/Users/Me") return reply(identity);
        if (pathName === "/Sessions/Logout") return reply({}, 204);
        if (pathName === "/System/Info/Public") return reply({ Version: "10.11.8" });
        if (pathName === "/System/Info") return reply({ Id: "server-1", Version: "10.11.8" });
        throw new Error(`unexpected Jellyfin route ${pathName}`);
      },
      log: () => {}
    });
    const server = createHttpServer(broker.handler);
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const port = server.address().port;
    context = { broker, server, port, origin: `http://127.0.0.1:${port}` };
    const post = (pathname, body, authentication = {}) => request(port, pathname, { method: "POST", origin: context.origin, ...authentication, body });
    const claimed = await post("/api/v2/setup/claim", {
      setupToken: broker.setupToken,
      deviceName: "Bootstrap browser",
      origin: context.origin,
      allowedCidrs: ["10.0.0.0/8"],
      allowPublicHttps: false
    });
    assert.equal(claimed.status, 201, JSON.stringify(claimed.json));
    const bootstrap = { cookie: claimed.headers["set-cookie"][0].split(";", 1)[0], csrf: claimed.json.csrfToken };
    const saved = await request(port, "/api/v2/services/jellyfin", {
      method: "PUT",
      origin: context.origin,
      ...bootstrap,
      body: { url: "http://media.test:8096", authMode: "token", credential: "monitoring-token", clearCredential: false, monitoringEnabled: false }
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    const enrolled = await post("/api/v2/auth/jellyfin/enroll", {
      username: "Owner",
      password: "owner-password",
      deviceName: "Owner browser",
      origin: context.origin
    }, bootstrap);
    assert.equal(enrolled.status, 201, JSON.stringify(enrolled.json));
    const owner = { cookie: enrolled.headers["set-cookie"][0].split(";", 1)[0], origin: context.origin };

    // Jellyfin goes down, and the owner's last Jellyfin check is ten minutes
    // old: past the write-validation interval, well within the read one.
    jellyfinUp = false;
    Date.now = () => realDateNow() + 10 * 60 * 1_000;
    const plan = await request(port, "/api/v2/security/plan", owner);
    assert.equal(plan.status, 200, JSON.stringify(plan.json));
    assert.notEqual(plan.json?.code, "JELLYFIN_AUTH_UNAVAILABLE");
    assert.deepEqual(plan.json, { available: false, reason: "NOT_CONFIGURED", fetchedAt: null, lastGoodAt: null, engine: null, marks: {}, alerts: { off: true, reason: "NO_NOTIFY" } }, "the full server runs a watcher; no Home Assistant target is set up");
    const machines = await request(port, "/api/v2/security/in-depth/machines", owner);
    assert.equal(machines.status, 200, JSON.stringify(machines.json));
  } finally {
    Date.now = realDateNow;
    if (context) {
      context.broker.beginShutdown();
      await new Promise((resolve) => context.server.close(resolve));
      await context.broker.drain();
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("security cache: a hit refreshes recency, and pinned keys survive browsing", async () => {
  const cache = createSecurityCache({ ttlMs: 60_000, maxEntries: 2 });
  let loads = 0;
  const load = async () => { loads += 1; return { loads }; };
  await cache.get("a", load);
  await cache.get("b", load);
  await cache.get("a", load); // fresh hit: "a" becomes the most recent
  await cache.get("c", load); // evicts "b", the least recently used
  assert.equal(loads, 3);
  await cache.get("a", load);
  assert.equal(loads, 3);
  await cache.get("b", load);
  assert.equal(loads, 4);

  const pinnedCache = createSecurityCache({ ttlMs: 60_000, maxEntries: 1 });
  let planLoads = 0;
  await pinnedCache.get("plan", async () => { planLoads += 1; return { plan: true }; }, { pinned: true });
  for (let index = 0; index < 50; index += 1) await pinnedCache.get(`page-${index}`, load);
  const plan = await pinnedCache.get("plan", async () => { planLoads += 1; return {}; }, { pinned: true });
  assert.equal(planLoads, 1);
  assert.deepEqual(plan.engine, { plan: true });
});

test("security cache: one in-flight load per key, and a bounded number of keys", async () => {
  const cache = createSecurityCache({ ttlMs: 60_000, maxEntries: 2 });
  let release;
  let loads = 0;
  const gate = new Promise((resolve) => { release = resolve; });
  const slow = async () => { loads += 1; await gate; return { loads }; };
  const pending = [cache.get("a", slow), cache.get("a", slow), cache.get("a", slow)];
  assert.equal(loads, 1);
  release();
  const results = await Promise.all(pending);
  assert.deepEqual(results[1], results[0]);
  assert.deepEqual(results[2], results[0]);

  // A failed shared load is shared too, and the next request loads again.
  let failing = 0;
  const fail = async () => { failing += 1; throw Object.assign(new Error("x"), { code: "UNREACHABLE" }); };
  const failures = await Promise.all([cache.get("b", fail), cache.get("b", fail)]);
  assert.equal(failing, 1);
  assert.equal(failures[0].reason, "UNREACHABLE");
  await cache.get("b", fail);
  assert.equal(failing, 2);

  await cache.get("c", async () => ({ c: true }));
  await cache.get("d", async () => ({ d: true }));
  // "a" was evicted, so it loads again.
  let reloaded = 0;
  await cache.get("a", async () => { reloaded += 1; return {}; });
  assert.equal(reloaded, 1);
});

test("readSecurityRoute reads the engine server-side without a session", async () => {
  const plan = { computedAt: 1, stale: false, items: [{ id: PLAN_ID, tier: 1 }] };
  let failing = false;
  const context = await start({
    securityCacheTtlMs: 0,
    read: () => {
      if (failing) throw Object.assign(new Error("down"), { code: "UNREACHABLE" });
      return plan;
    }
  });
  try {
    // No connection yet: NOT_CONFIGURED, and nothing is read.
    assert.deepEqual(await context.controlPlane.readSecurityRoute("plan"), {
      available: false, reason: "NOT_CONFIGURED", fetchedAt: null, lastGoodAt: null, engine: null
    });
    const authentication = await claim(context);
    const engine = await createEngine(context, authentication);
    const result = await context.controlPlane.readSecurityRoute("plan");
    assert.equal(result.available, true);
    assert.deepEqual(result.engine, plan);
    assert.equal(Object.hasOwn(result, "marks"), false, "the watcher never reconciles done-marks");
    assert.equal(context.reads.at(-1).routeId, "plan");
    // An engine failure keeps the last good body and never rejects.
    failing = true;
    const down = await context.controlPlane.readSecurityRoute("plan");
    assert.equal(down.available, false);
    assert.equal(down.reason, "UNREACHABLE");
    assert.deepEqual(down.engine, plan);
    assert.equal(typeof down.lastGoodAt, "string");
    // Only routes and parameters the route table allows.
    await assert.rejects(context.controlPlane.readSecurityRoute("nope"), { code: "ROUTE_NOT_ALLOWED" });
    await assert.rejects(context.controlPlane.readSecurityRoute("plan", { x: "1" }), (error) => error instanceof SecurityError);
    // A disabled connection is not configured.
    await request(context.port, `/api/v2/infrastructure/services/${engine.id}`, { method: "PUT", ...authentication, body: { enabled: false } });
    assert.equal((await context.controlPlane.readSecurityRoute("plan")).reason, "NOT_CONFIGURED");
  } finally {
    await stop(context);
  }
});

test("securityConfigured follows the saved, enabled connection whatever the engine's state", async () => {
  const context = await start({ read: () => { throw Object.assign(new Error("down"), { code: "UNREACHABLE" }); } });
  try {
    assert.equal(context.controlPlane.securityConfigured(), false);
    const authentication = await claim(context);
    const engine = await createEngine(context, authentication);
    assert.equal(context.controlPlane.securityConfigured(), true);
    assert.equal((await context.controlPlane.readSecurityRoute("plan")).available, false, "the engine is unreachable");
    assert.equal(context.controlPlane.securityConfigured(), true, "still configured while the engine is down");
    await request(context.port, `/api/v2/infrastructure/services/${engine.id}`, { method: "PUT", ...authentication, body: { enabled: false } });
    assert.equal(context.controlPlane.securityConfigured(), false);
  } finally {
    await stop(context);
  }
});

test("plan responses say whether security alerts are off", async () => {
  let off = true;
  const context = await start({ read: () => ({ computedAt: 1, stale: false, items: [] }) });
  try {
    const authentication = await claim(context);
    await createEngine(context, authentication);
    // No watcher: alerts are off because they are unavailable, not for want
    // of a notify target.
    assert.deepEqual((await get(context, authentication, "/api/v2/security/plan")).json.alerts, { off: true, reason: "UNAVAILABLE" });
    context.controlPlane.setSecurityAlertsStatus(() => ({ off }));
    assert.deepEqual((await get(context, authentication, "/api/v2/security/plan")).json.alerts, { off: true, reason: "NO_NOTIFY" });
    off = false;
    assert.deepEqual((await get(context, authentication, "/api/v2/security/plan")).json.alerts, { off: false });
    // Only the plan carries it.
    assert.equal(Object.hasOwn((await get(context, authentication, "/api/v2/security/holds")).json, "alerts"), false);
    // A broken status reads as off, never as on.
    context.controlPlane.setSecurityAlertsStatus(() => { throw new Error("broken"); });
    assert.deepEqual((await get(context, authentication, "/api/v2/security/plan")).json.alerts, { off: true, reason: "UNAVAILABLE" });
  } finally {
    await stop(context);
  }
});

const INCIDENT_UUID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

test("incident and detection routes require a session and refuse non-GET", async () => {
  const context = await start();
  try {
    const authentication = await claim(context);
    await createEngine(context, authentication);
    const paths = [
      "/api/v2/security/incidents?state=open&page=1&pageSize=200",
      `/api/v2/security/incidents/${INCIDENT_UUID}`,
      "/api/v2/security/detection/status",
      "/api/v2/security/detection/events?days=7&page=1&pageSize=50"
    ];
    for (const pathname of paths) {
      const anonymous = await request(context.port, pathname, { origin: context.origin });
      assert.equal(anonymous.status, 401, `${pathname}: ${JSON.stringify(anonymous.json)}`);
      assert.equal(Object.hasOwn(anonymous.json, "engine"), false);
      const posted = await request(context.port, pathname, { method: "POST", ...authentication, body: {} });
      assert.equal(posted.status, 405, `${pathname}: ${JSON.stringify(posted.json)}`);
      assert.equal(posted.json.code, "METHOD_NOT_ALLOWED");
    }
    assert.equal(context.reads.length, 0);
    const listed = await get(context, authentication, paths[0]);
    assert.equal(listed.status, 200, JSON.stringify(listed.json));
    const detail = await get(context, authentication, paths[1]);
    assert.equal(detail.status, 200, JSON.stringify(detail.json));
    assert.deepEqual(context.reads.map((entry) => [entry.routeId, entry.parameters]), [
      ["incidents", { state: "open", page: "1", pageSize: "200" }],
      ["incident", { id: INCIDENT_UUID }]
    ]);
  } finally {
    await stop(context);
  }
});

test("an unknown subpath under incidents or detection is 404", async () => {
  const context = await start();
  try {
    const authentication = await claim(context);
    await createEngine(context, authentication);
    for (const pathname of [
      "/api/v2/security/detection/other",
      "/api/v2/security/detection",
      "/api/v2/security/incidents/x/y",
      `/api/v2/security/incidents/${INCIDENT_UUID}/extra`,
      "/api/v2/security/incidents/"
    ]) {
      const response = await get(context, authentication, pathname);
      assert.equal(response.status, 404, `${pathname}: ${JSON.stringify(response.json)}`);
    }
    assert.equal(context.reads.length, 0);
  } finally {
    await stop(context);
  }
});

test("the open-incidents read and detection status stay cached past browsing eviction", async () => {
  let reachable = true;
  const context = await start({
    securityCacheTtlMs: 0,
    read: (input) => {
      if (!reachable) throw new SecurityError(502, "UNREACHABLE", "The security engine could not be reached.");
      return { route: input.routeId, parameters: input.parameters };
    }
  });
  try {
    const authentication = await claim(context);
    await createEngine(context, authentication);
    const open = await get(context, authentication, "/api/v2/security/incidents?state=open&page=1&pageSize=200");
    const status = await get(context, authentication, "/api/v2/security/detection/status");
    const other = await get(context, authentication, "/api/v2/security/incidents?state=closed&page=1&pageSize=200");
    assert.equal(open.json.available, true);
    assert.equal(status.json.available, true);
    assert.equal(other.json.available, true);
    // Browsing: more than the 256 ordinary entries.
    for (let index = 0; index < 270; index += 1) {
      const id = `0a1b2c3d-4e5f-4a6b-8c7d-${String(index).padStart(12, "0")}`;
      const response = await get(context, authentication, `/api/v2/security/incidents/${id}`);
      assert.equal(response.json.available, true);
    }
    reachable = false;
    const openStale = await get(context, authentication, "/api/v2/security/incidents?state=open&page=1&pageSize=200");
    const statusStale = await get(context, authentication, "/api/v2/security/detection/status");
    const otherStale = await get(context, authentication, "/api/v2/security/incidents?state=closed&page=1&pageSize=200");
    for (const [stale, good] of [[openStale, open], [statusStale, status]]) {
      assert.equal(stale.json.available, false);
      assert.equal(stale.json.reason, "UNREACHABLE");
      assert.deepEqual(stale.json.engine, good.json.engine);
      assert.equal(stale.json.lastGoodAt, good.json.fetchedAt);
    }
    // A non-open incident list is ordinary browsing and was evicted.
    assert.equal(otherStale.json.available, false);
    assert.equal(otherStale.json.engine, null);
  } finally {
    await stop(context);
  }
});

test("readSecurityRoute serves the open-incident list and detection status", async () => {
  const context = await start({ read: (input) => ({ route: input.routeId }) });
  try {
    const authentication = await claim(context);
    await createEngine(context, authentication);
    const incidents = await context.controlPlane.readSecurityRoute("incidents", { state: "open", page: 1, pageSize: 200 });
    assert.equal(incidents.available, true);
    assert.deepEqual(incidents.engine, { route: "incidents" });
    const detection = await context.controlPlane.readSecurityRoute("detectionStatus");
    assert.equal(detection.available, true);
    assert.deepEqual(detection.engine, { route: "detectionStatus" });
  } finally {
    await stop(context);
  }
});

test("an upstream 404 for an incident detail comes back as UPSTREAM_ERROR with upstreamStatus 404", async () => {
  const context = await start({
    read: () => {
      const error = new SecurityError(502, "UPSTREAM_ERROR", "The security engine answered 404.");
      error.upstreamStatus = 404;
      throw error;
    }
  });
  try {
    const authentication = await claim(context);
    await createEngine(context, authentication);
    const response = await get(context, authentication, `/api/v2/security/incidents/${INCIDENT_UUID}`);
    assert.equal(response.status, 200, JSON.stringify(response.json));
    assert.equal(response.json.available, false);
    assert.equal(response.json.reason, "UPSTREAM_ERROR");
    assert.equal(response.json.upstreamStatus, 404);
    assert.equal(response.json.engine, null);
  } finally {
    await stop(context);
  }
});

test("GET /api/v2/security/patching returns the engine's patching overview through the cache", async () => {
  const overview = { needsYou: [], enabled: true, patchFromHelmsman: false };
  const context = await start({ read: () => overview });
  try {
    const authentication = await claim(context);
    await createEngine(context, authentication);
    const first = await get(context, authentication, "/api/v2/security/patching");
    assert.equal(first.status, 200, JSON.stringify(first.json));
    assert.equal(first.json.available, true);
    assert.deepEqual(first.json.engine, overview);
    await get(context, authentication, "/api/v2/security/patching");
    assert.deepEqual(context.reads.map(({ routeId, parameters }) => [routeId, parameters]), [["remediationOverview", {}]]);
  } finally {
    await stop(context);
  }
});

test("the patching overview is owner-only and GET-only", async () => {
  const context = await start({ read: () => ({ needsYou: [] }) });
  try {
    const authentication = await claim(context);
    await createEngine(context, authentication);
    const anonymous = await request(context.port, "/api/v2/security/patching", { origin: context.origin });
    assert.equal(anonymous.status, 401);
    const post = await request(context.port, "/api/v2/security/patching", { method: "POST", ...authentication, body: {} });
    assert.equal(post.status, 405);
    const query = await get(context, authentication, "/api/v2/security/patching?vmid=1");
    assert.equal(query.status, 400);
    assert.equal(context.reads.length, 0);
  } finally {
    await stop(context);
  }
});

test("the patching overview stays cached past browsing eviction", async () => {
  let reachable = true;
  const context = await start({
    securityCacheTtlMs: 0,
    read: (input) => {
      if (!reachable) throw new SecurityError(502, "UNREACHABLE", "The security engine could not be reached.");
      return { route: input.routeId };
    }
  });
  try {
    const authentication = await claim(context);
    await createEngine(context, authentication);
    const good = await get(context, authentication, "/api/v2/security/patching");
    for (let index = 0; index < 270; index += 1) {
      const id = `0a1b2c3d-4e5f-4a6b-8c7d-${String(index).padStart(12, "0")}`;
      await get(context, authentication, `/api/v2/security/incidents/${id}`);
    }
    reachable = false;
    const stale = await get(context, authentication, "/api/v2/security/patching");
    assert.equal(stale.json.available, false);
    assert.deepEqual(stale.json.engine, good.json.engine);
  } finally {
    await stop(context);
  }
});

const PATCH_KEY = "hs_patch-key-that-must-stay-encrypted-and-write-only";

function putPatchKey(context, authentication, id, patchKey, method = "PUT") {
  return request(context.port, `/api/v2/infrastructure/services/${id}/patch-key`, {
    method,
    ...authentication,
    ...(method === "PUT" ? { body: { patchKey } } : {})
  });
}

async function engineMetadata(context, authentication, id) {
  const list = await get(context, authentication, "/api/v2/infrastructure/services");
  const services = Array.isArray(list.json) ? list.json : list.json.services || list.json.items || [];
  return { raw: list, service: services.find((entry) => entry.id === id) };
}

test("patch key saves, reports configured, and is never returned", async () => {
  const context = await start();
  try {
    const authentication = await claim(context);
    const engine = await createEngine(context, authentication);
    assert.equal(engine.patchKeyConfigured, false);
    const saved = await putPatchKey(context, authentication, engine.id, PATCH_KEY);
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    assert.deepEqual(saved.json, { patchKeyConfigured: true });
    const { raw, service } = await engineMetadata(context, authentication, engine.id);
    assert.equal(service.patchKeyConfigured, true);
    assert.equal(JSON.stringify(raw.json).includes(PATCH_KEY), false);
  } finally {
    await stop(context);
  }
});

test("saving the connector with a new token keeps the patch key", async () => {
  const context = await start();
  try {
    const authentication = await claim(context);
    const engine = await createEngine(context, authentication);
    await putPatchKey(context, authentication, engine.id, PATCH_KEY);
    const updated = await request(context.port, `/api/v2/infrastructure/services/${engine.id}`, {
      method: "PUT",
      ...authentication,
      body: { credentials: { token: `${SECURITY_TOKEN}-rotated` } }
    });
    assert.equal(updated.status, 200, JSON.stringify(updated.json));
    assert.equal(updated.json.patchKeyConfigured, true);
  } finally {
    await stop(context);
  }
});

test("changing the engine address drops the patch key", async () => {
  const context = await start();
  try {
    const authentication = await claim(context);
    const engine = await createEngine(context, authentication);
    await putPatchKey(context, authentication, engine.id, PATCH_KEY);
    const updated = await request(context.port, `/api/v2/infrastructure/services/${engine.id}`, {
      method: "PUT",
      ...authentication,
      body: { url: "https://security-1.test:9443/", credentials: { token: SECURITY_TOKEN } }
    });
    assert.equal(updated.status, 200, JSON.stringify(updated.json));
    assert.equal(updated.json.patchKeyConfigured, false);
  } finally {
    await stop(context);
  }
});

test("DELETE removes the patch key", async () => {
  const context = await start();
  try {
    const authentication = await claim(context);
    const engine = await createEngine(context, authentication);
    await putPatchKey(context, authentication, engine.id, PATCH_KEY);
    const removed = await putPatchKey(context, authentication, engine.id, null, "DELETE");
    assert.equal(removed.status, 200, JSON.stringify(removed.json));
    assert.deepEqual(removed.json, { patchKeyConfigured: false });
    const { service } = await engineMetadata(context, authentication, engine.id);
    assert.equal(service.patchKeyConfigured, false);
  } finally {
    await stop(context);
  }
});

test("patch key routes need a session with CSRF, a valid key, and a security engine", async () => {
  const context = await start();
  try {
    const authentication = await claim(context);
    const engine = await createEngine(context, authentication);
    const noCsrf = await request(context.port, `/api/v2/infrastructure/services/${engine.id}/patch-key`, {
      method: "PUT", cookie: authentication.cookie, origin: authentication.origin, body: { patchKey: PATCH_KEY }
    });
    assert.equal(noCsrf.status, 403, JSON.stringify(noCsrf.json));
    const anonymous = await request(context.port, `/api/v2/infrastructure/services/${engine.id}/patch-key`, {
      method: "PUT", origin: context.origin, body: { patchKey: PATCH_KEY }
    });
    assert.equal(anonymous.status, 401);
    for (const patchKey of ["", "has space", "x".repeat(5000), 42]) {
      const bad = await putPatchKey(context, authentication, engine.id, patchKey);
      assert.equal(bad.status, 400, `${String(patchKey).slice(0, 10)}: ${JSON.stringify(bad.json)}`);
    }
    const extra = await request(context.port, `/api/v2/infrastructure/services/${engine.id}/patch-key`, {
      method: "PUT", ...authentication, body: { patchKey: PATCH_KEY, other: 1 }
    });
    assert.equal(extra.status, 400);
    const missing = await putPatchKey(context, authentication, "00000000-0000-4000-8000-000000000000", PATCH_KEY);
    assert.equal(missing.status, 404);
    const getMethod = await request(context.port, `/api/v2/infrastructure/services/${engine.id}/patch-key`, { ...authentication });
    assert.equal(getMethod.status, 405);
  } finally {
    await stop(context);
  }
});

test("security cache: expire keeps the last good copy but forces the next read", async () => {
  let at = 0;
  let value = 1;
  const cache = createSecurityCache({ ttlMs: 60_000, now: () => at });
  assert.equal((await cache.get("k", async () => value)).engine, 1);
  value = 2;
  assert.equal((await cache.get("k", async () => value)).engine, 1);
  cache.expire("k");
  at = 1;
  assert.equal((await cache.get("k", async () => value)).engine, 2);
  cache.expire("k");
  const failed = await cache.get("k", async () => { throw new SecurityError(502, "UNREACHABLE", "x"); });
  assert.equal(failed.available, false);
  assert.equal(failed.engine, 2);
  cache.expire("missing");
});

function patchPost(context, authentication, action, body) {
  return request(context.port, `/api/v2/security/patch/${action}`, { method: "POST", ...authentication, body });
}

async function engineWithKey(context) {
  const authentication = await claim(context);
  const engine = await createEngine(context, authentication);
  const saved = await putPatchKey(context, authentication, engine.id, PATCH_KEY);
  assert.equal(saved.status, 200);
  return { authentication, engine };
}

test("patch POSTs need a session, CSRF and the owner; GET job needs a session", async () => {
  const context = await start();
  try {
    const { authentication } = await engineWithKey(context);
    const anonymous = await request(context.port, "/api/v2/security/patch/preview", { method: "POST", origin: context.origin, body: { vmid: 110 } });
    assert.equal(anonymous.status, 401);
    const noCsrf = await request(context.port, "/api/v2/security/patch/preview", { method: "POST", cookie: authentication.cookie, origin: authentication.origin, body: { vmid: 110 } });
    assert.equal(noCsrf.status, 403);
    const anonymousJob = await request(context.port, "/api/v2/security/patch/job/dddddddddddd", { origin: context.origin });
    assert.equal(anonymousJob.status, 401);
    const getPreview = await request(context.port, "/api/v2/security/patch/preview", { ...authentication });
    assert.equal(getPreview.status, 405);
    const unknown = await patchPost(context, authentication, "settings", {});
    assert.equal(unknown.status, 404);
    assert.equal(context.patches.length, 0);
  } finally {
    await stop(context);
  }
});

test("without a patch key the patch routes answer 404 and nothing is sent", async () => {
  const context = await start();
  try {
    const authentication = await claim(context);
    await createEngine(context, authentication);
    const response = await patchPost(context, authentication, "preview", { vmid: 110 });
    assert.equal(response.status, 404);
    assert.equal(response.json.code, "PATCH_KEY_NOT_CONFIGURED");
    assert.equal(context.patches.length, 0);
  } finally {
    await stop(context);
  }
});

test("confirm forwards only jobId and hash, with the patch key, never the read token", async () => {
  const context = await start();
  try {
    const { authentication } = await engineWithKey(context);
    const hash = "b".repeat(64);
    const response = await patchPost(context, authentication, "confirm", { jobId: "dddddddddddd", hash });
    assert.equal(response.status, 200, JSON.stringify(response.json));
    assert.equal(response.json.ok, true);
    assert.equal(context.patches.length, 1);
    assert.equal(context.patches[0].action, "confirm");
    assert.deepEqual(context.patches[0].input, { jobId: "dddddddddddd", hash });
    assert.equal(context.patches[0].patchKey, PATCH_KEY);
    assert.equal(context.patches[0].keys.includes("credentials"), false);
    assert.equal(JSON.stringify(response.json).includes(PATCH_KEY), false);
    const extra = await patchPost(context, authentication, "confirm", { jobId: "dddddddddddd", hash, vmid: 1 });
    assert.equal(extra.status, 400);
    const stopWithOff = await patchPost(context, authentication, "stop", { on: false });
    assert.equal(stopWithOff.status, 400);
    assert.equal(context.patches.length, 1);
  } finally {
    await stop(context);
  }
});

test("each action reaches the engine with its own fields; job is a GET", async () => {
  const context = await start();
  try {
    const { authentication } = await engineWithKey(context);
    assert.equal((await patchPost(context, authentication, "preview", { vmid: 110 })).status, 200);
    assert.equal((await patchPost(context, authentication, "cancel", { jobId: "dddddddddddd" })).status, 200);
    assert.equal((await patchPost(context, authentication, "stop", {})).status, 200);
    assert.equal((await get(context, authentication, "/api/v2/security/patch/job/dddddddddddd")).status, 200);
    assert.deepEqual(context.patches.map(({ action, input }) => [action, input]), [
      ["preview", { vmid: 110 }],
      ["cancel", { jobId: "dddddddddddd" }],
      ["stop", {}],
      ["job", { jobId: "dddddddddddd" }]
    ]);
    const badJob = await get(context, authentication, "/api/v2/security/patch/job/NOPE");
    assert.equal(badJob.status, 404);
  } finally {
    await stop(context);
  }
});

test("after confirm, cancel or stop the patching overview is read fresh", async () => {
  const context = await start({ read: () => ({ needsYou: [], patchFromHelmsman: true }) });
  try {
    const { authentication } = await engineWithKey(context);
    await get(context, authentication, "/api/v2/security/patching");
    await get(context, authentication, "/api/v2/security/patching");
    assert.equal(context.reads.length, 1);
    await patchPost(context, authentication, "stop", {});
    await get(context, authentication, "/api/v2/security/patching");
    assert.equal(context.reads.length, 2);
    await patchPost(context, authentication, "preview", { vmid: 110 });
    await get(context, authentication, "/api/v2/security/patching");
    assert.equal(context.reads.length, 2);
  } finally {
    await stop(context);
  }
});

test("engine refusals answer 409 with the engine's reason; outages answer 502", async () => {
  let failure = null;
  const context = await start({ patch: () => { throw failure; } });
  try {
    const { authentication } = await engineWithKey(context);
    failure = Object.assign(new SecurityError(409, "PATCH_REFUSED", "A patch is already running."), { refusal: { error: "busy", reason: "A patch is already running." } });
    const busy = await patchPost(context, authentication, "preview", { vmid: 110 });
    assert.equal(busy.status, 409);
    assert.equal(busy.json.code, "PATCH_REFUSED");
    assert.equal(busy.json.message, "A patch is already running.");
    failure = new SecurityError(502, "UNREACHABLE", "The security engine could not be reached.");
    const down = await patchPost(context, authentication, "preview", { vmid: 110 });
    assert.equal(down.status, 502);
    assert.equal(down.json.code, "UNREACHABLE");
    failure = new SecurityError(502, "PATCH_KEY_REFUSED", "The security engine refused the saved patch key.");
    const key = await patchPost(context, authentication, "preview", { vmid: 110 });
    assert.equal(key.json.code, "PATCH_KEY_REFUSED");
    failure = new Error(`internal ${PATCH_KEY}`);
    const weird = await patchPost(context, authentication, "preview", { vmid: 110 });
    assert.equal(weird.status, 502);
    assert.equal(JSON.stringify(weird.json).includes(PATCH_KEY), false);
  } finally {
    await stop(context);
  }
});

test("patch events record the action and outcome, never the key, hash or packages", async () => {
  const recorded = [];
  const context = await start({
    eventJournal: { query: () => [], record: (event) => { recorded.push(event); } },
    patch: () => ({ job: { id: "dddddddddddd" }, view: { packages: { update: [{ pkg: "openssl-secret-name" }] } } })
  });
  try {
    const { authentication } = await engineWithKey(context);
    const hash = "c".repeat(64);
    await patchPost(context, authentication, "preview", { vmid: 110 });
    await patchPost(context, authentication, "confirm", { jobId: "dddddddddddd", hash });
    const events = JSON.stringify(recorded);
    assert.match(events, /security_patch/);
    assert.match(events, /confirm/);
    for (const secret of [PATCH_KEY, hash, "openssl-secret-name"]) assert.equal(events.includes(secret), false, secret);
  } finally {
    await stop(context);
  }
});

test("the patching overview says whether this session can patch", async () => {
  let patchFromHelmsman = true;
  const context = await start({ securityCacheTtlMs: 0, read: () => ({ needsYou: [], patchFromHelmsman }) });
  try {
    const authentication = await claim(context);
    const engine = await createEngine(context, authentication);
    let response = await get(context, authentication, "/api/v2/security/patching");
    assert.equal(response.json.patchKeyConfigured, false);
    assert.equal(response.json.canPatch, false);
    await putPatchKey(context, authentication, engine.id, PATCH_KEY);
    response = await get(context, authentication, "/api/v2/security/patching");
    assert.equal(response.json.patchKeyConfigured, true);
    assert.equal(response.json.canPatch, true);
    patchFromHelmsman = false;
    response = await get(context, authentication, "/api/v2/security/patching");
    assert.equal(response.json.canPatch, false);
  } finally {
    await stop(context);
  }
});

test("a job read that reports an ended job refreshes the patching overview", async () => {
  let ended = false;
  const context = await start({
    read: () => ({ needsYou: [], patchFromHelmsman: true }),
    patch: (input) => (input.action === "job"
      ? { job: { id: "dddddddddddd", state: ended ? "done" : "upgrading", outcome: ended ? "done" : null }, running: null }
      : { job: { id: "dddddddddddd" } })
  });
  try {
    const { authentication } = await engineWithKey(context);
    await get(context, authentication, "/api/v2/security/patching");
    await get(context, authentication, "/api/v2/security/patch/job/dddddddddddd");
    await get(context, authentication, "/api/v2/security/patching");
    assert.equal(context.reads.length, 1, "a running job leaves the overview cached");
    ended = true;
    await get(context, authentication, "/api/v2/security/patch/job/dddddddddddd");
    await get(context, authentication, "/api/v2/security/patching");
    assert.equal(context.reads.length, 2, "an ended job makes the next overview read fresh");
  } finally {
    await stop(context);
  }
});

test("a network policy change keeps the patch key", async () => {
  const context = await start();
  try {
    const authentication = await claim(context);
    const engine = await createEngine(context, authentication);
    await putPatchKey(context, authentication, engine.id, PATCH_KEY);
    const policy = await request(context.port, "/api/v2/config", {
      method: "PUT",
      ...authentication,
      body: { allowedCidrs: ["10.0.0.0/8", "192.168.0.0/16"], allowPublicHttps: false }
    });
    assert.equal(policy.status, 200, JSON.stringify(policy.json));
    const { service } = await engineMetadata(context, authentication, engine.id);
    assert.notEqual(service.targetRevision, engine.targetRevision);
    assert.equal(service.patchKeyConfigured, true);
  } finally {
    await stop(context);
  }
});

test("following a job records one event when it ends, not one per read", async () => {
  const recorded = [];
  let reads = 0;
  const context = await start({
    eventJournal: { query: () => [], record: (event) => { recorded.push(event); } },
    patch: (input) => {
      if (input.action !== "job") return { job: { id: "dddddddddddd" } };
      reads += 1;
      if (reads === 3) throw new SecurityError(502, "UNREACHABLE", "The security engine could not be reached.");
      return { job: { id: "dddddddddddd", state: reads >= 5 ? "done" : "upgrading", outcome: reads >= 5 ? "done" : null }, running: null };
    }
  });
  try {
    const { authentication } = await engineWithKey(context);
    for (let index = 0; index < 5; index += 1) await get(context, authentication, "/api/v2/security/patch/job/dddddddddddd");
    const jobEvents = recorded.filter((event) => event.event === "security_patch" && event.operation === "job");
    assert.equal(jobEvents.length, 1, JSON.stringify(jobEvents));
    assert.equal(jobEvents[0].outcome, "succeeded");
  } finally {
    await stop(context);
  }
});
