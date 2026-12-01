import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createControlPlane, ControlPlaneError } from "../server/control-plane.mjs";
import { StateStore } from "../server/state.mjs";
import { SecurityError } from "../server/security.mjs";
import { createSecurityCache } from "../server/security-cache.mjs";

const SECURITY_TOKEN = "hs_read-only-engine-token-that-must-remain-encrypted";
const SECURITY_PIN = "ef".repeat(32);
const PLAN_ID = "0123456789abcdef";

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
async function start({ read, ...extra } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "helmsman-security-control-"));
  const store = new StateStore(root);
  await store.initialize();
  const setupToken = await store.rotateUnclaimedSetupToken();
  const reads = [];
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
    assert.deepEqual(missing.json, { available: false, reason: "NOT_CONFIGURED", fetchedAt: null, lastGoodAt: null, engine: null });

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
