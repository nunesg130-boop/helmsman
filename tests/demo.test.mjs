import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { startDemo } from "../scripts/demo.mjs";

// Keeps `npm run demo` working: if an API or probe shape changes, the demo's
// fake services must change with it or this test fails.

function request(demo, pathname, method = "GET", payload = undefined, auth = null) {
  const body = payload === undefined ? null : Buffer.from(JSON.stringify(payload), "utf8");
  return new Promise((resolve, reject) => {
    const outgoing = http.request({
      hostname: "127.0.0.1",
      port: demo.port,
      path: pathname,
      method,
      headers: {
        Host: `127.0.0.1:${demo.port}`,
        Origin: demo.origin,
        ...(auth?.cookie ? { Cookie: auth.cookie } : {}),
        ...(auth?.csrf ? { "X-Helmsman-CSRF": auth.csrf } : {}),
        ...(body ? { "Content-Type": "application/json", "Content-Length": String(body.length) } : {})
      }
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => {
        const bytes = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(bytes.toString("utf8")); } catch { json = null; }
        resolve({ status: response.statusCode, headers: response.headers, json, bytes });
      });
    });
    outgoing.on("error", reject);
    outgoing.end(body || undefined);
  });
}

test("the demo configures itself and every fake service reports healthy", { timeout: 60_000 }, async () => {
  const demo = await startDemo({ port: 0 });
  try {
    const rejected = await request(demo, "/api/v2/auth/jellyfin/login", "POST", {
      username: demo.username,
      password: "wrong",
      deviceName: "Demo test",
      origin: demo.origin
    });
    assert.equal(rejected.status, 401);

    const login = await request(demo, "/api/v2/auth/jellyfin/login", "POST", {
      username: demo.username,
      password: demo.password,
      deviceName: "Demo test",
      origin: demo.origin
    });
    assert.equal(login.status, 201, JSON.stringify(login.json));
    const auth = { cookie: String(login.headers["set-cookie"][0]).split(";", 1)[0], csrf: login.json.csrfToken };

    const snapshot = await request(demo, "/api/v2/operations/snapshot", "GET", undefined, auth);
    assert.equal(snapshot.status, 200);
    const services = snapshot.json.services;
    assert.deepEqual(
      services.map(({ id }) => id).sort(),
      ["bazarr", "jellyfin", "prowlarr", "qbittorrent", "radarr", "seerr", "sonarr"]
    );
    for (const service of services) {
      assert.equal(service.state, "healthy", `${service.id}: ${JSON.stringify(service.checks?.filter(({ ok }) => !ok))}`);
    }

    const media = snapshot.json.media;
    const stages = new Set(media.records.map(({ lifecycle }) => lifecycle?.stage));
    for (const stage of ["requested", "monitored", "downloading", "available"]) {
      assert.equal(stages.has(stage), true, `the demo shows a ${stage} title`);
    }
    assert.ok(media.requests.length > 0);
    assert.ok(media.activity.length > 0);
    assert.ok(media.calendar.length > 0);
    assert.ok(media.home.continueWatching.length > 0);

    const artwork = media.records.find(({ artworkUrl }) => artworkUrl);
    const image = await request(demo, artwork.artworkUrl, "GET", undefined, auth);
    assert.equal(image.status, 200);
    assert.match(String(image.headers["content-type"]), /^image\/png/u);

    assert.equal(snapshot.json.infrastructure.state, "healthy");
    assert.equal(snapshot.json.infrastructure.targetCount, 1);
    const engine = snapshot.json.infrastructure.services.find(({ type }) => type === "security");
    assert.equal(engine?.state, "healthy", "the demo security engine reports a current plan");
    assert.equal(engine.connectionState, "connected");
    const plan = await request(demo, "/api/v2/security/plan", "GET", undefined, auth);
    assert.equal(plan.status, 200, JSON.stringify(plan.json));
    const planItems = plan.json.engine.items;
    assert.deepEqual([...new Set(planItems.map(({ tier }) => tier))].sort(), [1, 2, 3], "the demo plan has every tier");
    assert.deepEqual([...new Set(planItems.map(({ effort }) => effort))].sort(), ["quick", "work"]);
    assert.ok(planItems.some(({ state }) => state === "unverified"), "one item is unverified");
    assert.ok(plan.json.engine.waiting.length > 0, "a waiting group is listed");
    assert.equal(plan.json.engine.stale, false);
    const holds = await request(demo, "/api/v2/security/holds", "GET", undefined, auth);
    assert.ok(holds.json.engine.items.some(({ expiringSoon }) => expiringSoon), "a hold ends within 7 days");

    const manual = await request(demo, "/api/v2/manual", "GET", undefined, auth);
    assert.match(manual.json.manual.markdown, /^# Homelab manual/u);
    const map = await request(demo, "/api/v2/network-map", "GET", undefined, auth);
    assert.ok(map.json.networkMap.map.items.length > 5);

    // The demo seeds a launchpad that shows every tile type, unmanaged
    // services beside managed ones, and a linked container.
    const launchpad = await request(demo, "/api/v2/launchpad", "GET", undefined, auth);
    assert.equal(launchpad.status, 200);
    assert.equal(launchpad.json.error, null);
    const tiles = launchpad.json.model.pages.flatMap((page) => page.groups.flatMap((group) => group.tiles));
    assert.deepEqual([...new Set(tiles.map((tile) => tile.type))].sort(), ["folder", "iframe", "link", "note", "search"]);
    assert.ok(tiles.some((tile) => tile.managed?.kind === "container" && tile.managed.name === "sonarr"));
    assert.ok(tiles.some((tile) => tile.managed?.kind === "workload"));
    assert.ok(tiles.some((tile) => tile.type === "link" && !tile.managed), "an unmanaged service is on the launchpad");
    assert.ok(!JSON.stringify(launchpad.json.model).includes("emoji:"), "the demo follows the no-emoji design rule");
  } finally {
    await demo.stop();
  }
});

test("the demo agent explains an outage, proposes a fix, and notifies once", { timeout: 60_000 }, async () => {
  const demo = await startDemo({ port: 0, autonomy: false });
  try {
    const anonymous = await request(demo, "/api/v2/agent");
    assert.equal(anonymous.status, 401);
    const login = await request(demo, "/api/v2/auth/jellyfin/login", "POST", {
      username: demo.username,
      password: demo.password,
      deviceName: "Agent test",
      origin: demo.origin
    });
    const auth = { cookie: String(login.headers["set-cookie"][0]).split(";", 1)[0], csrf: login.json.csrfToken };
    const noCsrf = await request(demo, "/api/v2/agent/settings", "PUT", { autonomy: true }, { cookie: auth.cookie });
    assert.equal(noCsrf.status, 403);

    const before = demo.notifications.length;
    demo.breakService("sonarr");
    for (let index = 0; index < 3; index += 1) await request(demo, "/api/v2/operations/refresh", "POST", {}, auth);
    await demo.broker.agent.idle();
    let agent = (await request(demo, "/api/v2/agent", "GET", undefined, auth)).json;
    const incident = agent.notes.find((note) => note.kind === "incident");
    assert.equal(incident.title, "Sonarr: down");
    assert.equal(incident.model, "demo-model");
    assert.deepEqual(incident.toolsUsed, ["list_workloads", "propose_action"]);
    assert.equal(agent.proposals.length, 1);
    assert.equal(agent.proposals[0].target, "container sonarr");
    assert.deepEqual(demo.notifications.slice(before).map(({ title }) => title), ["Sonarr: down"]);

    const approved = await request(demo, `/api/v2/agent/proposals/${agent.proposals[0].id}`, "POST", { decision: "approve" }, auth);
    assert.equal(approved.status, 200, JSON.stringify(approved.json));
    for (let index = 0; index < 2; index += 1) await request(demo, "/api/v2/operations/refresh", "POST", {}, auth);
    await demo.broker.agent.idle();
    agent = (await request(demo, "/api/v2/agent", "GET", undefined, auth)).json;
    assert.equal(agent.notes[0].title, "Sonarr recovered");
    assert.deepEqual(demo.notifications.slice(before).map(({ title }) => title), ["Sonarr: down", "Sonarr recovered"]);

    const asked = await request(demo, "/api/v2/agent/ask", "POST", { question: "How is everything?" }, auth);
    assert.equal(asked.status, 200);
    assert.match(asked.json.answer, /Media: healthy/u);
  } finally {
    await demo.stop();
  }
});

test("Prowlarr indexers can be listed and tested without exposing their settings", { timeout: 60_000 }, async () => {
  const demo = await startDemo({ port: 0 });
  try {
    const login = await request(demo, "/api/v2/auth/jellyfin/login", "POST", { username: demo.username, password: demo.password, deviceName: "Prowlarr test", origin: demo.origin });
    const auth = { cookie: String(login.headers["set-cookie"][0]).split(";", 1)[0], csrf: login.json.csrfToken };
    assert.equal((await request(demo, "/api/v2/prowlarr/indexers")).status, 401);

    let listed = await request(demo, "/api/v2/prowlarr/indexers", "GET", undefined, auth);
    assert.equal(listed.status, 200, JSON.stringify(listed.json));
    assert.deepEqual(listed.json.indexers.map(({ name, failing }) => [name, failing]), [
      ["Example Private Tracker", false],
      ["Example Public Tracker", false],
      ["Example Usenet", false]
    ]);
    assert.deepEqual(listed.json.applications.map(({ name }) => name), ["Radarr", "Sonarr"]);
    assert.equal(listed.bytes.toString("utf8").includes(demo.demoIndexerSecret), false, "no indexer or app secret reaches the browser");

    demo.failIndexer("Example Public Tracker");
    await request(demo, "/api/v2/operations/refresh", "POST", {}, auth);
    listed = await request(demo, "/api/v2/prowlarr/indexers", "GET", undefined, auth);
    const failing = listed.json.indexers[0];
    assert.equal(failing.name, "Example Public Tracker");
    assert.equal(failing.failing, true);
    const targetRevision = listed.json.targetRevision;

    const act = (body, session = auth) => request(demo, "/api/v2/actions/prowlarr", "POST", body, session);
    const failed = await act({ operation: "testIndexer", indexerId: failing.id, targetRevision });
    assert.equal(failed.status, 200, JSON.stringify(failed.json));
    assert.deepEqual(failed.json, { ok: true, operation: "testIndexer", indexerId: failing.id, passed: false, message: "Unable to connect to indexer: the site answered with a Cloudflare challenge" });
    const passed = await act({ operation: "testIndexer", indexerId: listed.json.indexers[1].id, targetRevision });
    assert.equal(passed.json.passed, true);

    const all = await act({ operation: "testAllIndexers", targetRevision });
    assert.deepEqual(all.json.results.map(({ ok }) => ok), [false, true, true]);
    assert.equal((await act({ operation: "syncApps", targetRevision })).json.ok, true);
    assert.deepEqual((await act({ operation: "testApps", targetRevision })).json.results.map(({ ok }) => ok), [true, true]);

    assert.equal((await act({ operation: "testIndexer", indexerId: failing.id, targetRevision }, { cookie: auth.cookie })).status, 403, "CSRF is required");
    assert.equal((await act({ operation: "testIndexer", indexerId: failing.id, targetRevision: "00000000-0000-4000-8000-000000000000" })).json.code, "TARGET_CHANGED");
    assert.equal((await act({ operation: "deleteIndexer", indexerId: failing.id, targetRevision })).status, 400);
    assert.equal((await act({ operation: "testAllIndexers", indexerId: failing.id, targetRevision })).status, 400);
    assert.equal((await act({ operation: "testIndexer", indexerId: 999, targetRevision })).json.code, "ACTION_TARGET_CHANGED");

    // The agent's entry point only tests.
    await assert.rejects(demo.broker.controlPlane.performAction("prowlarr", { operation: "syncApps", targetRevision }), { code: "INVALID_ACTION_TARGET" });
  } finally {
    await demo.stop();
  }
});

test("app files are cached by revalidation and compressed; API responses are not", { timeout: 60_000 }, async () => {
  const { gunzipSync } = await import("node:zlib");
  const { readFile } = await import("node:fs/promises");
  const demo = await startDemo({ port: 0 });
  const get = (pathname, headers = {}) => new Promise((resolve, reject) => {
    const outgoing = http.request({ hostname: "127.0.0.1", port: demo.port, path: pathname, method: "GET", headers: { Host: `127.0.0.1:${demo.port}`, ...headers } }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, bytes: Buffer.concat(chunks) }));
    });
    outgoing.on("error", reject);
    outgoing.end();
  });
  try {
    const original = await readFile(new URL("../src/app-v5.js", import.meta.url));
    const compressed = await get("/src/app-v5.js", { "Accept-Encoding": "gzip, deflate, br" });
    assert.equal(compressed.status, 200);
    assert.equal(compressed.headers["content-encoding"], "gzip");
    assert.equal(compressed.headers["cache-control"], "private, no-cache");
    assert.equal(compressed.headers.vary, "Accept-Encoding");
    assert.ok(compressed.bytes.length < original.length / 2, "compressed to well under half");
    assert.deepEqual(gunzipSync(compressed.bytes), original);
    assert.ok(compressed.headers["content-security-policy"], "security headers stay");

    const unchanged = await get("/src/app-v5.js", { "Accept-Encoding": "gzip", "If-None-Match": compressed.headers.etag });
    assert.equal(unchanged.status, 304);
    assert.equal(unchanged.bytes.length, 0);

    const plain = await get("/src/app-v5.js");
    assert.equal(plain.headers["content-encoding"], undefined);
    assert.notEqual(plain.headers.etag, compressed.headers.etag, "each encoding has its own ETag");
    assert.deepEqual(plain.bytes, original);
    assert.equal((await get("/src/app-v5.js", { "Accept-Encoding": "gzip;q=0" })).headers["content-encoding"], undefined, "gzip refused by q=0");

    const image = await get("/assets/helmsman-logo.png", { "Accept-Encoding": "gzip" });
    assert.equal(image.headers["content-encoding"], undefined, "images are not recompressed");
    assert.equal((await get("/assets/services/sonarr.svg", { "Accept-Encoding": "gzip" })).headers["cache-control"], "private, max-age=86400");

    const api = await get("/api/v2/status", { "Accept-Encoding": "gzip" });
    assert.match(api.headers["cache-control"], /no-store/u);
    assert.equal(api.headers["content-encoding"], undefined, "API responses, which can carry tokens, are never compressed");
  } finally {
    await demo.stop();
  }
});

async function demoLogin(demo) {
  const login = await request(demo, "/api/v2/auth/jellyfin/login", "POST", { username: demo.username, password: demo.password, deviceName: "Demo test", origin: demo.origin });
  assert.equal(login.status, 201);
  return { cookie: String(login.headers["set-cookie"][0]).split(";", 1)[0], csrf: login.json.csrfToken };
}

test("Radarr and Sonarr indexers can be listed and tested without exposing their keys", { timeout: 60_000 }, async () => {
  const demo = await startDemo({ port: 0 });
  try {
    const auth = await demoLogin(demo);
    demo.failIndexer("Example Public Tracker");
    await request(demo, "/api/v2/operations/refresh", "POST", {}, auth);
    for (const service of ["radarr", "sonarr"]) {
      const listed = await request(demo, `/api/v2/${service}/indexers`, "GET", undefined, auth);
      assert.equal(listed.status, 200, JSON.stringify(listed.json));
      assert.equal(listed.bytes.toString("utf8").includes(demo.demoIndexerSecret), false, "no indexer key reaches the browser");
      assert.deepEqual(listed.json.indexers.map(({ name, failing }) => [name, failing]), [
        ["Example Public Tracker (Prowlarr)", true],
        ["Example Private Tracker (Prowlarr)", false],
        ["Example Usenet (Prowlarr)", false]
      ]);
      const targetRevision = listed.json.targetRevision;
      const single = await request(demo, "/api/v2/actions/arr-indexers", "POST", { service, operation: "testIndexer", indexerId: 1, targetRevision }, auth);
      assert.equal(single.status, 200, JSON.stringify(single.json));
      assert.equal(single.json.passed, false);
      assert.match(single.json.message, /Unable to connect to indexer/u);
      const all = await request(demo, "/api/v2/actions/arr-indexers", "POST", { service, operation: "testAllIndexers", targetRevision }, auth);
      assert.deepEqual(all.json.results.map(({ id, ok }) => [id, ok]), [[1, false], [2, true], [3, true]]);
      const forged = await request(demo, "/api/v2/actions/arr-indexers", "POST", { service, operation: "testAllIndexers", targetRevision }, { cookie: auth.cookie });
      assert.equal(forged.status, 403, "CSRF is required");
    }
    const wrong = await request(demo, "/api/v2/actions/arr-indexers", "POST", { service: "prowlarr", operation: "testAllIndexers", targetRevision: "00000000-0000-4000-8000-000000000000" }, auth);
    assert.equal(wrong.status, 400);
    assert.equal((await request(demo, "/api/v2/bazarr/indexers", "GET", undefined, auth)).status, 404);
  } finally {
    await demo.stop();
  }
});

test("debug logging records checks and requests, can be downloaded, and turns off", { timeout: 60_000 }, async () => {
  const demo = await startDemo({ port: 0 });
  try {
    const auth = await demoLogin(demo);
    assert.equal((await request(demo, "/api/v2/logs/settings", "GET", undefined, auth)).json.level, "normal");
    assert.equal((await request(demo, "/api/v2/logs/settings", "PUT", { debug: true }, { cookie: auth.cookie })).status, 403);
    assert.equal((await request(demo, "/api/v2/logs/settings", "PUT", { debug: true, hours: 0 }, auth)).status, 400);
    const on = await request(demo, "/api/v2/logs/settings", "PUT", { debug: true, hours: 2 }, auth);
    assert.equal(on.json.level, "debug");
    await request(demo, "/api/v2/operations/refresh", "POST", {}, auth);
    const requests = await request(demo, "/api/v2/logs?category=request&limit=200", "GET", undefined, auth);
    assert.ok(requests.json.entries.length > 10, "service requests are logged");
    assert.ok(requests.json.entries.every(({ level, route }) => level === "debug" && route.startsWith("/")));
    const checks = await request(demo, "/api/v2/logs?category=health&level=debug", "GET", undefined, auth);
    assert.ok(checks.json.entries.some(({ event }) => event === "check.completed"));
    const exported = await request(demo, "/api/v2/logs/export?level=debug", "GET", undefined, auth);
    assert.equal(exported.status, 200);
    assert.match(exported.headers["content-disposition"], /^attachment; filename="helmsman-logs-\d{8}-\d{4}\.jsonl"$/u);
    const lines = exported.bytes.toString("utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.ok(lines.length > 10 && lines.every(({ level }) => level === "debug"));
    assert.equal((await request(demo, "/api/v2/logs/export?limit=5", "GET", undefined, auth)).status, 400);
    assert.equal((await request(demo, "/api/v2/logs/export")).status, 401, "sign-in required");
    const output = await request(demo, "/api/v2/logs/output", "GET", undefined, auth);
    assert.equal(output.status, 200);
    assert.ok(Array.isArray(output.json.lines));
    const off = await request(demo, "/api/v2/logs/settings", "PUT", { debug: false }, auth);
    assert.equal(off.json.level, "normal");
    const countBefore = (await request(demo, "/api/v2/logs?category=request&limit=200", "GET", undefined, auth)).json.entries.length;
    await request(demo, "/api/v2/operations/refresh", "POST", {}, auth);
    assert.equal((await request(demo, "/api/v2/logs?category=request&limit=200", "GET", undefined, auth)).json.entries.length, countBefore, "nothing more at the normal level");
  } finally {
    await demo.stop();
  }
});

test("the demo security engine can report a stale plan", { timeout: 60_000 }, async () => {
  const demo = await startDemo({ port: 0, staleSecurity: true });
  try {
    const login = await request(demo, "/api/v2/auth/jellyfin/login", "POST", {
      username: demo.username,
      password: demo.password,
      deviceName: "Stale test",
      origin: demo.origin
    });
    const auth = { cookie: String(login.headers["set-cookie"][0]).split(";", 1)[0], csrf: login.json.csrfToken };
    const plan = await request(demo, "/api/v2/security/plan", "GET", undefined, auth);
    assert.equal(plan.status, 200, JSON.stringify(plan.json));
    assert.equal(plan.json.engine.stale, true);
  } finally {
    await demo.stop();
  }
});

async function demoOwner(demo, deviceName) {
  const login = await request(demo, "/api/v2/auth/jellyfin/login", "POST", {
    username: demo.username,
    password: demo.password,
    deviceName,
    origin: demo.origin
  });
  assert.equal(login.status, 201, JSON.stringify(login.json));
  return { cookie: String(login.headers["set-cookie"][0]).split(";", 1)[0], csrf: login.json.csrfToken };
}

test("the demo security engine can be down, with Helmsman's last good data under the banner", { timeout: 60_000 }, async () => {
  const demo = await startDemo({ port: 0, securityDown: true });
  try {
    const auth = await demoOwner(demo, "Security down test");
    const plan = await request(demo, "/api/v2/security/plan", "GET", undefined, auth);
    assert.equal(plan.status, 200, JSON.stringify(plan.json));
    assert.equal(plan.json.available, false, "the engine is not reporting");
    assert.equal(plan.json.reason, "UNREACHABLE");
    assert.equal(typeof plan.json.lastGoodAt, "string", "Helmsman still has its last good plan");
    assert.ok(Number.isFinite(Date.parse(plan.json.lastGoodAt)));
    assert.ok(plan.json.engine.items.length > 0, "the last good plan is served, marked unavailable");
    const holds = await request(demo, "/api/v2/security/holds", "GET", undefined, auth);
    assert.equal(holds.json.available, false);
    assert.ok(holds.json.engine.items.length > 0);
    const machines = await request(demo, "/api/v2/security/in-depth/machines?page=1&pageSize=200", "GET", undefined, auth);
    assert.equal(machines.json.available, false);
    assert.ok(machines.json.engine.items.length > 0, "In Depth's machine list has last good data too");
    // No mark is made against last good data.
    const mark = await request(demo, "/api/v2/security/marks", "POST", { itemId: plan.json.engine.items[0].id, evidenceAt: plan.json.engine.items[0].evidenceAt }, auth);
    assert.equal(mark.status, 409, JSON.stringify(mark.json));
    assert.equal(mark.json.code, "SECURITY_PLAN_UNAVAILABLE");
  } finally {
    await demo.stop();
  }
});

test("the demo security engine answers machine detail like a real asset", { timeout: 60_000 }, async () => {
  const demo = await startDemo({ port: 0 });
  try {
    const auth = await demoOwner(demo, "Asset test");
    const machine = await request(demo, "/api/v2/security/in-depth/machine/lxc-db", "GET", undefined, auth);
    assert.equal(machine.status, 200, JSON.stringify(machine.json));
    assert.equal(machine.json.available, true, JSON.stringify(machine.json));
    const detail = machine.json.engine;
    assert.equal(detail.asset.assetKey, "lxc-db");
    assert.equal(detail.asset.name, "Database host");
    assert.equal(detail.asset.class, "lxc");
    const states = new Set(detail.checks.map(({ state }) => state));
    for (const state of ["issue", "unknown", "ok"]) assert.ok(states.has(state), `a ${state} check is listed`);
    assert.ok(detail.checks.every(({ assetKey, checkId, reason }) => assetKey === "lxc-db" && checkId && typeof reason === "string"));
    assert.ok(detail.software.length > 0);
    assert.ok(detail.containers.items.some(({ name }) => name === "postgres"));
    const findings = await request(demo, "/api/v2/security/in-depth/vulnerabilities?asset=vm-media&limit=20&offset=0", "GET", undefined, auth);
    assert.equal(findings.json.available, true, JSON.stringify(findings.json));
    assert.ok(findings.json.engine.items.length > 0);
    assert.ok(findings.json.engine.items.every(({ assetKey }) => assetKey === "vm-media"));
    const unknown = await request(demo, "/api/v2/security/in-depth/machine/no-such-machine", "GET", undefined, auth);
    assert.equal(unknown.json.available, false, "an unknown machine is not invented");
  } finally {
    await demo.stop();
  }
});

test("the demo security engine answers incidents, detail, detection status and events", { timeout: 60_000 }, async () => {
  const demo = await startDemo({ port: 0 });
  try {
    const auth = await demoOwner(demo, "Incident test");
    const get = (path) => request(demo, `/api/v2/security/${path}`, "GET", undefined, auth);
    const open = await get("incidents?state=open&page=1&pageSize=50");
    assert.equal(open.json.available, true, JSON.stringify(open.json));
    const items = open.json.engine.items;
    assert.equal(items.length, 3);
    assert.equal(open.json.engine.total, 3);
    const burst = items.find(({ kind }) => kind === "login_burst");
    assert.equal(burst.title, "Many failed logins");
    assert.equal(burst.notification, "sent");
    assert.equal(burst.assets.length, 2);
    const port = items.find(({ kind }) => kind === "new_port");
    assert.equal(port.ping, false);
    assert.ok(port.unknownReason);
    assert.equal(port.title, "New listening port");
    const route = items.find(({ kind }) => kind === "new_way_in");
    assert.ok(route.wayKey);
    assert.ok(items.every(({ id, state }) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(id) && state === "open"));

    const accepted = await get("incidents?state=accepted");
    assert.equal(accepted.json.engine.items.length, 1);
    assert.equal(accepted.json.engine.items[0].closeReason, "accepted: testing a new service");
    const closed = await get("incidents?state=closed");
    const reasons = new Set(closed.json.engine.items.map(({ closeReason }) => closeReason));
    for (const reason of ["quiet", "cleared", "route gone", "confirmed by owner"]) assert.ok(reasons.has(reason), reason);
    const paged = await get("incidents?page=2&pageSize=2");
    assert.equal(paged.json.engine.items.length, 2);
    assert.equal(paged.json.engine.page, 2);

    const detail = await get(`incidents/${burst.id}`);
    assert.equal(detail.json.available, true, JSON.stringify(detail.json));
    const timeline = detail.json.engine.timeline;
    assert.ok(timeline.length >= 3);
    assert.ok(timeline.every((entry, index) => index === 0 || timeline[index - 1].at <= entry.at), "oldest first");
    assert.ok(timeline.some(({ kind, summary }) => kind === "notify_sent" && summary === "notification sent (discord)"));
    assert.ok(timeline.some(({ summary }) => /failed login for admin/u.test(summary)));
    const missing = await get("incidents/00000000-0000-4000-8000-00000000dead");
    assert.equal(missing.json.available, false, "an unknown incident is not invented");

    const status = (await get("detection/status")).json.engine;
    assert.equal(status.sources.find(({ name }) => name === "caddy").state, "unknown");
    assert.ok(status.sources.find(({ name }) => name === "caddy").lastOkAt);
    assert.deepEqual(status.sources.map(({ name }) => name).sort(), ["alerts", "caddy", "cloudflare", "dns"]);
    assert.deepEqual(status.probes.map(({ name }) => name).sort(), ["dns.answers", "dns.blocking"]);
    assert.equal(status.wireguard.state, "ok");
    assert.ok(status.wireguard.peers.length > 0 && status.wireguard.peers.every(({ key }) => key.length === 8));
    assert.equal(status.router.state, "unknown");
    assert.equal(status.routerVpn.state, "unknown");
    assert.equal(status.notify.discord.configured, true);
    assert.equal(status.notify.homeAssistant.configured, false);

    const events = (await get("detection/events?days=7&page=1&pageSize=50")).json.engine;
    assert.ok(events.items.some(({ kind, count }) => kind === "file_change" && count > 0));
    assert.ok(events.items.length >= 3);
  } finally {
    await demo.stop();
  }
});

test("the demo incident routes serve last-good data when the engine is down", { timeout: 60_000 }, async () => {
  const demo = await startDemo({ port: 0, securityDown: true });
  try {
    const auth = await demoOwner(demo, "Incident down test");
    const list = await request(demo, "/api/v2/security/incidents?state=open&page=1&pageSize=200", "GET", undefined, auth);
    assert.equal(list.json.available, false);
    assert.equal(list.json.engine.items.length, 3, "the last good open incidents are served");
    const status = await request(demo, "/api/v2/security/detection/status", "GET", undefined, auth);
    assert.equal(status.json.available, false);
    assert.ok(status.json.engine.sources.length > 0);
    const events = await request(demo, "/api/v2/security/detection/events?days=7&page=1&pageSize=200", "GET", undefined, auth);
    assert.ok(events.json.engine.items.length > 0);
  } finally {
    await demo.stop();
  }
});

async function edgeStatusFrom(options) {
  const demo = await startDemo({ port: 0, ...options });
  try {
    const login = await request(demo, "/api/v2/auth/jellyfin/login", "POST", {
      username: demo.username,
      password: demo.password,
      deviceName: "Edge test",
      origin: demo.origin
    });
    const auth = { cookie: String(login.headers["set-cookie"][0]).split(";", 1)[0], csrf: login.json.csrfToken };
    const status = await request(demo, "/api/v2/security/detection/status", "GET", undefined, auth);
    assert.equal(status.status, 200, JSON.stringify(status.json));
    return status.json.engine;
  } finally {
    await demo.stop();
  }
}

test("demo detection status carries edge per the spec", { timeout: 60_000 }, async () => {
  const { edge } = await edgeStatusFrom({});
  assert.equal(edge.crowdsec.state, "ok");
  assert.equal(edge.crowdsec.activeBans.length, 3);
  assert.equal(edge.crowdsec.activeCount, 8);
  assert.equal(edge.crowdsec.activeBans.filter((ban) => ban.unblockCommand === null).length, 1);
  assert.equal(edge.allowlist.state, "ok");
  assert.equal(edge.readiness.filter((row) => row.state === "issue").length, 1);
  assert.equal(edge.readiness.filter((row) => row.state === "excluded").length, 1);
  assert.equal(edge.activeBlocks.length, 2);
  const everywhere = edge.activeBlocks.find((block) => block.tier === "everywhere");
  const local = edge.activeBlocks.find((block) => block.tier === "local");
  assert.equal(everywhere.machines.length, 3);
  assert.equal(typeof everywhere.expiresAt, "number");
  assert.equal(local.expiresAt, null);
  assert.match(local.unblockCommand, /^cd \/var\/ossec && echo '.*' \| active-response\/bin\/firewall-drop$/u);
});

test("--edge-unknown makes CrowdSec and the alerts source unknown", { timeout: 60_000 }, async () => {
  const engine = await edgeStatusFrom({ edgeUnknown: true });
  assert.equal(engine.edge.crowdsec.state, "unknown");
  assert.equal(engine.edge.crowdsec.activeCount, null);
  assert.equal(engine.sources.find((source) => source.name === "alerts").state, "unknown");
});

test("demo edge uses only placeholder addresses and names", { timeout: 60_000 }, async () => {
  const { edge } = await edgeStatusFrom({});
  const json = JSON.stringify(edge);
  const placeholder = /^(192\.0\.2|198\.51\.100|203\.0\.113|10\.20\.0)\./u;
  for (const [ip] of json.matchAll(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/gu)) assert.match(ip, placeholder, ip);
  for (const [host] of json.matchAll(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)+\.(?:com|net|org|io)\b/gu)) assert.match(host, /\.example\.com$/u, host);
});

test("demo patching overview shows what needs you, and the demo can patch", { timeout: 60_000 }, async () => {
  const demo = await startDemo({ port: 0 });
  try {
    const auth = await demoOwner(demo, "Patching test");
    const overview = await request(demo, "/api/v2/security/patching", "GET", undefined, auth);
    assert.equal(overview.status, 200, JSON.stringify(overview.json));
    assert.equal(overview.json.available, true);
    assert.equal(overview.json.canPatch, true);
    assert.ok(overview.json.engine.needsYou.length > 0);
    assert.ok(overview.json.engine.needsYou.some(({ kind }) => kind === "waiting"));
    assert.ok(overview.json.engine.waiting.length > 0);
    assert.ok(overview.json.engine.recent.some(({ origin }) => origin === "helmsman"));
    assert.equal(overview.json.engine.stop.any, false);
  } finally {
    await demo.stop();
  }
});

test("demo preview then confirm reaches Patched", { timeout: 60_000 }, async () => {
  const demo = await startDemo({ port: 0 });
  try {
    const auth = await demoOwner(demo, "Patch flow test");
    const overview = await request(demo, "/api/v2/security/patching", "GET", undefined, auth);
    const target = overview.json.engine.waiting.find((row) => row.nothingToPatch !== true);
    const preview = await request(demo, "/api/v2/security/patch/preview", "POST", { vmid: target.vmid }, auth);
    assert.equal(preview.status, 200, JSON.stringify(preview.json));
    assert.equal(preview.json.view.ok, true);
    assert.ok(preview.json.view.packages.update.length > 0);
    const confirm = await request(demo, "/api/v2/security/patch/confirm", "POST", { jobId: preview.json.view.jobId, hash: preview.json.view.hash }, auth);
    assert.equal(confirm.status, 200, JSON.stringify(confirm.json));
    let job = null;
    const states = [];
    for (let poll = 0; poll < 10 && !job?.outcome; poll += 1) {
      const answer = await request(demo, `/api/v2/security/patch/job/${preview.json.view.jobId}`, "GET", undefined, auth);
      assert.equal(answer.status, 200, JSON.stringify(answer.json));
      job = answer.json.job;
      states.push(job.state);
    }
    assert.equal(job.outcome, "done");
    assert.ok(states.includes("upgrading"));
    const again = await request(demo, "/api/v2/security/patch/confirm", "POST", { jobId: preview.json.view.jobId, hash: preview.json.view.hash }, auth);
    assert.equal(again.status, 409);
    assert.equal(again.json.code, "PATCH_REFUSED");
    const stopOn = await request(demo, "/api/v2/security/patch/stop", "POST", {}, auth);
    assert.equal(stopOn.status, 200, JSON.stringify(stopOn.json));
    const stopped = await request(demo, "/api/v2/security/patching", "GET", undefined, auth);
    assert.equal(stopped.json.engine.stop.any, true);
    const refused = await request(demo, "/api/v2/security/patch/preview", "POST", { vmid: target.vmid }, auth);
    assert.equal(refused.status, 409);
    assert.match(refused.json.message, /emergency stop is on/i);
  } finally {
    await demo.stop();
  }
});

test("--patch-stopped shows the stop", { timeout: 60_000 }, async () => {
  const demo = await startDemo({ port: 0, patchStopped: true });
  try {
    const auth = await demoOwner(demo, "Patch stopped test");
    const overview = await request(demo, "/api/v2/security/patching", "GET", undefined, auth);
    assert.equal(overview.json.engine.stop.any, true);
    assert.equal(overview.json.engine.needsYou[0].kind, "stop");
  } finally {
    await demo.stop();
  }
});
