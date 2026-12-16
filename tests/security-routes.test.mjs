import assert from "node:assert/strict";
import test from "node:test";

import { overviewFixture } from "./fixtures/security-patching.mjs";
import {
  SECURITY_ROUTE_IDS,
  SECURITY_RESPONSE_LIMITS,
  INCIDENT_ID,
  authorizeSecurityRoute,
  normalizeSecurityResponse
} from "../server/security.mjs";

const PLAN_ITEM_ID = "0123456789abcdef";

function rejectsWithCode(fn, code) {
  assert.throws(fn, (error) => {
    assert.equal(error?.code, code, `expected ${code}, got ${error?.code}: ${error?.message}`);
    assert.equal(typeof error.status, "number");
    return true;
  });
}

function planItem(overrides = {}) {
  return {
    id: PLAN_ITEM_ID,
    kind: "host-packages",
    tier: 1,
    effort: "quick",
    target: {
      assetKey: "pve:qemu:101",
      assetName: "media-vm",
      container: null,
      imageRef: null,
      digest: null,
      hostname: null,
      checkId: null
    },
    action: "update the packages",
    why: "known exploited and reachable from the internet",
    counts: { findings: 4, flaws: 3, packages: 2, kev: 1, kevUnknown: 0, likely: 1, fixUnknown: 0 },
    kevCves: ["CVE-2026-0001"],
    evidenceAt: 1_789_000_000_000,
    state: "open",
    stateReason: null,
    firstSeenAt: 1_788_000_000_000,
    lastSeenAt: 1_789_000_000_000,
    escalatedAt: null,
    resolvedAt: null,
    ...overrides
  };
}

test("the route table lists exactly the engine's read-only routes", () => {
  assert.deepEqual([...SECURITY_ROUTE_IDS], [
    "health", "plan", "planItem", "holds", "posture", "assets",
    "asset", "issues", "unknowns", "exposure", "images", "vulnerabilities",
    "incidents", "incident", "detectionStatus", "detectionEvents",
    "remediationOverview"
  ]);
  assert.ok(Object.isFrozen(SECURITY_ROUTE_IDS));
});

test("only the fixed GET routes are allowed", () => {
  assert.deepEqual(authorizeSecurityRoute("plan"), { routeId: "plan", path: "/api/v1/plan" });
  assert.deepEqual(authorizeSecurityRoute("health", "GET", {}), { routeId: "health", path: "/api/v1/health" });
  for (const [routeId, path] of [
    ["holds", "/api/v1/holds"],
    ["posture", "/api/v1/posture"],
    ["assets", "/api/v1/assets"],
    ["issues", "/api/v1/issues"],
    ["unknowns", "/api/v1/unknowns"],
    ["exposure", "/api/v1/exposure"],
    ["images", "/api/v1/images"],
    ["vulnerabilities", "/api/v1/vulnerabilities"]
  ]) {
    assert.deepEqual(authorizeSecurityRoute(routeId), { routeId, path });
  }

  for (const method of ["POST", "PUT", "DELETE", "PATCH", "HEAD", "get", ""]) {
    rejectsWithCode(() => authorizeSecurityRoute("plan", method), "METHOD_NOT_ALLOWED");
  }
  for (const routeId of ["summary", "vulnerabilities/summary", "admin", "", null, undefined, "__proto__", "constructor", "toString"]) {
    rejectsWithCode(() => authorizeSecurityRoute(routeId), "ROUTE_NOT_ALLOWED");
  }
  // Routes without parameters accept none, so nothing can be appended upstream.
  rejectsWithCode(() => authorizeSecurityRoute("plan", "GET", { page: 2 }), "INVALID_PARAMETERS");
  rejectsWithCode(() => authorizeSecurityRoute("holds", "GET", { pageSize: 50 }), "INVALID_PARAMETERS");
  rejectsWithCode(() => authorizeSecurityRoute("posture", "GET", { page: 1 }), "INVALID_PARAMETERS");
  rejectsWithCode(() => authorizeSecurityRoute("plan", "GET", []), "INVALID_PARAMETERS");
  rejectsWithCode(() => authorizeSecurityRoute("plan", "GET", "a=b"), "INVALID_PARAMETERS");
});

test("plan item ids must be 16 hex characters", () => {
  rejectsWithCode(() => authorizeSecurityRoute("planItem", "GET", { id: "abc" }), "INVALID_PARAMETERS");
  for (const id of [undefined, null, 123, "0123456789ABCDEF", "0123456789abcdeg", `${PLAN_ITEM_ID}0`, `${PLAN_ITEM_ID}\n`, "../../admin/1234"]) {
    rejectsWithCode(() => authorizeSecurityRoute("planItem", "GET", { id }), "INVALID_PARAMETERS");
  }
  rejectsWithCode(() => authorizeSecurityRoute("planItem", "GET", { id: PLAN_ITEM_ID, extra: "1" }), "INVALID_PARAMETERS");
  assert.deepEqual(
    authorizeSecurityRoute("planItem", "GET", { id: PLAN_ITEM_ID }),
    { routeId: "planItem", path: `/api/v1/plan/${PLAN_ITEM_ID}` }
  );
});

test("asset keys are URI-encoded and bounded", () => {
  assert.deepEqual(
    authorizeSecurityRoute("asset", "GET", { key: "pve:qemu:101" }),
    { routeId: "asset", path: "/api/v1/assets/pve%3Aqemu%3A101" }
  );
  assert.equal(
    authorizeSecurityRoute("asset", "GET", { key: "docker/host a?x=1#y" }).path,
    "/api/v1/assets/docker%2Fhost%20a%3Fx%3D1%23y"
  );
  assert.equal(authorizeSecurityRoute("asset", "GET", { key: "k".repeat(200) }).path.length, "/api/v1/assets/".length + 200);
  for (const key of [undefined, null, "", 7, "k".repeat(201), ".", "..", "bad\u0000key", "bad\nkey", "\uD800", "a\uDC00b"]) {
    rejectsWithCode(() => authorizeSecurityRoute("asset", "GET", { key }), "INVALID_PARAMETERS");
  }
  rejectsWithCode(() => authorizeSecurityRoute("asset", "GET", { key: "a", id: PLAN_ITEM_ID }), "INVALID_PARAMETERS");
});

test("list routes and plan item detail accept bounded paging only", () => {
  for (const [routeId, path] of [
    ["assets", "/api/v1/assets"],
    ["issues", "/api/v1/issues"],
    ["unknowns", "/api/v1/unknowns"]
  ]) {
    assert.deepEqual(authorizeSecurityRoute(routeId, "GET", { page: 2, pageSize: 200 }), { routeId, path: `${path}?page=2&pageSize=200` });
    assert.equal(authorizeSecurityRoute(routeId, "GET", { pageSize: "1" }).path, `${path}?pageSize=1`);
    assert.equal(authorizeSecurityRoute(routeId, "GET", { page: undefined }).path, path);
    for (const parameters of [
      { page: 0 }, { page: -1 }, { page: 1.5 }, { page: "2&x=1" }, { page: 1_000_001 },
      { pageSize: 0 }, { pageSize: 201 }, { pageSize: "ten" },
      { limit: 10 }, { offset: 0 }, { key: "a" }
    ]) {
      rejectsWithCode(() => authorizeSecurityRoute(routeId, "GET", parameters), "INVALID_PARAMETERS");
    }
  }
  assert.deepEqual(
    authorizeSecurityRoute("planItem", "GET", { id: PLAN_ITEM_ID, page: 3, pageSize: 25 }),
    { routeId: "planItem", path: `/api/v1/plan/${PLAN_ITEM_ID}?page=3&pageSize=25` }
  );
  rejectsWithCode(() => authorizeSecurityRoute("planItem", "GET", { id: PLAN_ITEM_ID, pageSize: 500 }), "INVALID_PARAMETERS");
  rejectsWithCode(() => authorizeSecurityRoute("planItem", "GET", { page: 1 }), "INVALID_PARAMETERS");
  rejectsWithCode(() => authorizeSecurityRoute("asset", "GET", { key: "a", page: 1 }), "INVALID_PARAMETERS");
  rejectsWithCode(() => authorizeSecurityRoute("vulnerabilities", "GET", { page: 1 }), "INVALID_PARAMETERS");
});

test("vulnerability queries accept only known keys and a bounded limit", () => {
  const route = authorizeSecurityRoute("vulnerabilities", "GET", {
    offset: 50,
    limit: 200,
    severity: "critical",
    fix: "fix-available-not-applied",
    kev: true,
    source: "grype",
    asset: "pve:qemu:101"
  });
  assert.equal(route.routeId, "vulnerabilities");
  const url = new URL(route.path, "https://engine.invalid");
  assert.equal(url.pathname, "/api/v1/vulnerabilities");
  assert.deepEqual([...url.searchParams.keys()], ["asset", "source", "kev", "fix", "severity", "limit", "offset"]);
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    asset: "pve:qemu:101",
    source: "grype",
    kev: "true",
    fix: "fix-available-not-applied",
    severity: "critical",
    limit: "200",
    offset: "50"
  });
  assert.equal(authorizeSecurityRoute("vulnerabilities", "GET", { kev: "false", limit: "1" }).path, "/api/v1/vulnerabilities?kev=false&limit=1");
  assert.equal(authorizeSecurityRoute("vulnerabilities", "GET", { asset: undefined }).path, "/api/v1/vulnerabilities");

  for (const parameters of [
    { limit: 201 },
    { limit: 0 },
    { limit: -1 },
    { limit: 1.5 },
    { limit: "50; drop" },
    { offset: -1 },
    { offset: "x" },
    { severity: "urgent" },
    { fix: "maybe" },
    { source: "nessus" },
    { kev: "yes" },
    { asset: "k".repeat(201) },
    { asset: "a\u0000" },
    { asset: "\uD800" },
    { urgent: "true" },
    { possiblyUrgent: "true" },
    { page: 1 },
    { pageSize: 10 }
  ]) {
    rejectsWithCode(() => authorizeSecurityRoute("vulnerabilities", "GET", parameters), "INVALID_PARAMETERS");
  }
  rejectsWithCode(
    () => authorizeSecurityRoute("vulnerabilities", "GET", JSON.parse('{"__proto__": {"limit": 5}}')),
    "INVALID_PARAMETERS"
  );
});

test("responses keep documented fields only and are capped", () => {
  const plan = normalizeSecurityResponse("plan", {
    computedAt: 1_789_000_000_000,
    stale: false,
    secretInternal: "drop me",
    counts: { "fix-now": 1, "this-week": 0, routine: 0, waiting: 0, bogus: 9 },
    byEffort: { quick: 1, work: 0 },
    items: [planItem({ debug: { raw: "x" }, target: { ...planItem().target, password: "hunter2" } })],
    waiting: [],
    sinceLastWeek: { new: [], escalated: [], resolved: [planItem({ resolution: "fixed", resolvedAt: 1 })] },
    meta: { urgencyRules: 3, epssModelVersion: "v2025", comparison: { rules2: {}, rules3: {} }, sources: { findingsStale: false, kevStale: false, epssStale: false, exposureStatus: "ok" } },
    posture: {
      version: 2,
      state: "incomplete",
      confirmed: null,
      pessimistic: null,
      incompleteReasons: ["the exposure map is stale"],
      deductions: [],
      unknowns: { urgencyUnknown: 3, exposureUnknown: 1, gateUnknown: 0, heuristic: 0 },
      coverage: { inScope: 4, withoutFreshCoverage: 1 },
      rules: { urgency: 3, score: 2 },
      exposureStatus: "stale",
      findingsStale: false,
      kevStale: false
    }
  });
  assert.equal(Object.hasOwn(plan, "secretInternal"), false);
  assert.deepEqual(plan.counts, { "fix-now": 1, "this-week": 0, routine: 0, waiting: 0 });
  assert.deepEqual(plan.items[0], planItem());
  assert.equal(plan.sinceLastWeek.resolved[0].resolution, "fixed");
  assert.deepEqual(plan.meta, { urgencyRules: 3, epssModelVersion: "v2025", sources: { findingsStale: false, kevStale: false, epssStale: false, exposureStatus: "ok" } });
  // Unknown stays unknown: nulls are kept as null, never turned into zero.
  assert.equal(plan.posture.confirmed, null);
  assert.equal(plan.posture.exposureStatus, "stale");

  // A never-computed plan stays null rather than becoming an empty plan.
  const never = normalizeSecurityResponse("plan", { computedAt: null, stale: true, counts: null, byEffort: null, items: null, waiting: null, sinceLastWeek: null, meta: null });
  assert.equal(never.items, null);
  assert.equal(never.counts, null);

  // Wrong types become null (unknown) rather than being coerced.
  const coerced = normalizeSecurityResponse("health", { ok: "yes", version: 3, lastCycleAt: "soon", reason: null, extra: 1 });
  assert.deepEqual(coerced, { ok: null, version: null, lastCycleAt: null, reason: null });

  // Strings are capped at 512 characters.
  const long = normalizeSecurityResponse("health", { ok: false, version: "1", lastCycleAt: 1, reason: "r".repeat(5_000) });
  assert.equal(Array.from(long.reason).length, SECURITY_RESPONSE_LIMITS.maximumStringLength);
  assert.equal(SECURITY_RESPONSE_LIMITS.maximumStringLength, 512);

  // Arrays are capped at 500.
  const issues = normalizeSecurityResponse("issues", {
    items: Array.from({ length: 900 }, (_, index) => ({ assetKey: `a${index}`, assetName: "n", checkId: "c", reason: "r", since: 1, evaluatedAt: 2, evidence: [1] })),
    page: 1,
    pageSize: 900,
    total: 900
  });
  assert.equal(issues.items.length, SECURITY_RESPONSE_LIMITS.maximumArrayLength);
  assert.equal(SECURITY_RESPONSE_LIMITS.maximumArrayLength, 500);
  assert.equal(issues.total, 900);
  assert.deepEqual(Object.keys(issues.items[0]), ["assetKey", "assetName", "checkId", "reason", "since", "evaluatedAt"]);

  // Asset detail: software beyond the cap is reported as truncated, raw evidence is dropped.
  const asset = normalizeSecurityResponse("asset", {
    asset: { assetKey: "pve:qemu:101", class: "guest", name: "media-vm", sources: { pve: { vmid: 101, node: "pve1", type: "qemu", token: "x" }, wazuh: { id: "003" } }, ambiguousReason: null, lastSeenAt: 1 },
    checks: [{ assetKey: "pve:qemu:101", assetName: "media-vm", assetClass: "guest", checkId: "ssh_root", state: "issue", reason: "r", evidence: [{ raw: "secret" }], roaming: false, evaluatedAt: 1, lastOkAt: null, stateSince: 1 }],
    software: Array.from({ length: 700 }, (_, index) => ({ name: `p${index}`, version: "1", arch: "amd64" })),
    softwareTruncated: false,
    softwareCollectedAt: 1,
    softwareStale: false,
    ports: { items: [{ protocol: "tcp", localIp: "0.0.0.0", localPort: 22, process: "sshd", pid: 1, inode: 9 }], collectedAt: 1, stale: false },
    containers: { items: [{ name: "web", image: "nginx", imageId: "sha256:1", state: "running", status: "Up", ports: [{ privatePort: 80, publicPort: 8080, type: "tcp", ip: "0.0.0.0" }], labels: { a: 1 } }], collectedAt: 1, stale: true }
  });
  assert.equal(asset.software.length, 500);
  assert.equal(asset.softwareTruncated, true);
  assert.deepEqual(asset.asset.sources, { pve: { vmid: 101, node: "pve1", type: "qemu" }, wazuh: { id: "003" } });
  assert.equal(Object.hasOwn(asset.checks[0], "evidence"), false);
  assert.deepEqual(asset.ports.items[0], { protocol: "tcp", localIp: "0.0.0.0", localPort: 22, process: "sshd", pid: 1 });
  assert.equal(Object.hasOwn(asset.containers.items[0], "labels"), false);

  // Vulnerability items keep the finding and annotation fields only.
  const vulns = normalizeSecurityResponse("vulnerabilities", {
    items: [{
      source: "grype", assetKey: "a", assetName: "A", container: "web", image: "nginx:1", cve: "CVE-2026-1",
      pkg: { name: "openssl", version: "3", arch: null, type: "deb", purl: "pkg:x" },
      severity: "high", cvss: 7.5, fixState: "fix-available-not-applied", fixedVersion: "3.1", lowConfidence: false,
      detectedAt: 1, firstSeenAt: 1, lastConfirmedAt: 1, kev: null, ransomware: null, epss: null, likely: null, threatDataStale: true,
      exposure: "unknown", exposureBasis: "x", possibleExposure: null, gate: "unknown", via: null,
      urgent: null, possiblyUrgent: true, urgencyWhy: "unknown", accepted: { id: "h1", reason: "lab only", context: { x: 1 } },
      raw: { secret: 1 }
    }],
    total: 1, limit: 50, offset: 0, exposureStatus: "ok",
    collection: { status: "failed", lastSuccessAt: null, lastError: "GET https://wazuh.lan:55000/x?token=abcdef1234567890 failed: Bearer abcdef123456 rejected" },
    images: null, findingsStale: true, feeds: { kev: null, epss: { fetchedAt: 1, count: 2, url: "x" } }, kevStale: true, epssStale: false, threatDataStale: true
  });
  assert.equal(Object.hasOwn(vulns.items[0], "raw"), false);
  assert.deepEqual(vulns.items[0].pkg, { name: "openssl", version: "3", arch: null, type: "deb" });
  assert.deepEqual(vulns.items[0].accepted, { id: "h1", reason: "lab only" });
  assert.equal(vulns.items[0].kev, null);
  assert.equal(vulns.images, null);
  assert.deepEqual(vulns.feeds, { kev: null, epss: { fetchedAt: 1, count: 2 } });
  assert.doesNotMatch(vulns.collection.lastError, /abcdef1234567890|abcdef123456/u);

  // The whole normalised body is limited to 1 MiB, and is rejected above it.
  const huge = {
    items: Array.from({ length: 500 }, () => ({
      source: "grype", assetKey: "k".repeat(512), assetName: "n".repeat(512), cve: "c".repeat(512),
      urgencyWhy: "w".repeat(512), fixedVersion: "f".repeat(512)
    })),
    total: 500
  };
  rejectsWithCode(() => normalizeSecurityResponse("vulnerabilities", huge), "TOO_LARGE");

  rejectsWithCode(() => normalizeSecurityResponse("summary", {}), "ROUTE_NOT_ALLOWED");
  for (const payload of [null, [], "text", 5]) {
    rejectsWithCode(() => normalizeSecurityResponse("plan", payload), "UPSTREAM_ERROR");
  }
});

test("every route has a normaliser that drops unknown top-level fields", () => {
  for (const routeId of SECURITY_ROUTE_IDS) {
    const normalized = normalizeSecurityResponse(routeId, { __unexpected: "x", constructor: "y" });
    assert.deepEqual(Object.keys(normalized), [], routeId);
  }
  const exposure = normalizeSecurityResponse("exposure", {
    configured: true, status: "ok", collectedAt: 1,
    services: [{ hostname: "app.example.test", path: null, paths: [{ entry: "forward", reachable: "unknown", gate: "none", gateReason: null, secret: 1 }], gate: "none", gateReason: null, upstream: "10.0.0.5:80", assetKey: "a", assetName: "A", container: null, process: null, listening: null, exposure: "internet", publicDns: true, jwtRequired: null, reason: "r", tunnelRules: [{}] }],
    problems: [{ kind: "dangling_route", origin: "caddy", hostname: "h", upstream: "u", assetKey: null, assetName: null, reason: "r" }],
    sources: { caddy: "ok", cloudflare: "missing", router: "declared", inventory: "ok" },
    machines: [{ assetKey: "a", assetName: "A", exposure: "lan", role: null, directForwards: [{ wanPort: 443, lanPort: 443, protocol: "tcp" }], reason: "r" }],
    router: { portForwards: 2, upnp: false, dmz: false, ipv6Inbound: null },
    declaredAddresses: [{ assetKey: "a", assetName: "A", ips: ["10.0.0.5"] }]
  });
  assert.equal(Object.hasOwn(exposure.services[0], "tunnelRules"), false);
  assert.equal(exposure.services[0].paths[0].reachable, "unknown");
  assert.equal(Object.hasOwn(exposure.services[0].paths[0], "secret"), false);
  assert.deepEqual(exposure.machines[0].directForwards, [{ wanPort: 443, lanPort: 443, protocol: "tcp" }]);
  assert.equal(exposure.router.ipv6Inbound, null);

  const images = normalizeSecurityResponse("images", {
    configured: true,
    collection: { status: "ok", lastSuccessAt: 1, lastError: null },
    db: { built: "2026-11-29", status: "ok", stale: false, reason: null, collectedAt: 1 },
    hosts: [{ assetKey: "docker:h", assetName: "h", listing: "ok", collectedAt: 1, images: [{ container: "web", imageRef: "nginx:1", repo: "nginx", digest: "sha256:abc", status: "scanned", reason: null, scannedAt: 1, dbBuilt: "x", findings: 3, counts: { total: 3, critical: 1, high: 1, kev: null, kevUnknown: 2 }, env: ["A=B"] }] }]
  });
  assert.equal(Object.hasOwn(images.hosts[0].images[0], "env"), false);
  assert.equal(images.hosts[0].images[0].counts.kev, null);
  assert.equal(images.hosts[0].images[0].digest, "sha256:abc");

  const holds = normalizeSecurityResponse("holds", { items: [{ id: "h1", kind: "accept", assetKey: "a", assetName: "A", checkId: null, product: "openssl", version: "3", reason: "r", expiresAt: null, expired: false, expiringSoon: false, context: {} }] });
  assert.deepEqual(Object.keys(holds.items[0]), ["id", "kind", "assetKey", "assetName", "checkId", "product", "version", "reason", "expiresAt", "expired", "expiringSoon"]);

  const detail = normalizeSecurityResponse("planItem", { item: planItem({ extra: 1 }), findings: { items: [], page: 1, pageSize: 50, total: 0 } });
  assert.deepEqual(detail.item, planItem());
  assert.deepEqual(detail.findings, { items: [], page: 1, pageSize: 50, total: 0 });
});

test("incidents route builds fixed paths and refuses anything else", () => {
  assert.equal(authorizeSecurityRoute("incidents", "GET", {}).path, "/api/v1/incidents");
  assert.equal(authorizeSecurityRoute("incidents", "GET", { state: "open", page: 1, pageSize: 200 }).path,
    "/api/v1/incidents?state=open&page=1&pageSize=200");
  assert.equal(authorizeSecurityRoute("incidents", "GET", { pageSize: 5, page: 2, state: "closed" }).path,
    "/api/v1/incidents?state=closed&page=2&pageSize=5");
  for (const bad of [{ state: "all" }, { state: 1 }, { pageSize: 201 }, { page: 0 }, { since: "1" }]) {
    rejectsWithCode(() => authorizeSecurityRoute("incidents", "GET", bad), "INVALID_PARAMETERS");
  }
});

test("incident route accepts only a lower-case UUID", () => {
  const id = "0b8f6c1e-3c2a-4d1b-9e2f-0123456789ab";
  assert.ok(INCIDENT_ID.test(id));
  assert.equal(authorizeSecurityRoute("incident", "GET", { id }).path, `/api/v1/incidents/${id}`);
  for (const bad of ["..", ".", id.toUpperCase(), `${id}/x`, "", "a".repeat(36), undefined, 7]) {
    rejectsWithCode(() => authorizeSecurityRoute("incident", "GET", { id: bad }), "INVALID_PARAMETERS");
  }
  rejectsWithCode(() => authorizeSecurityRoute("incident", "GET", { id, page: 1 }), "INVALID_PARAMETERS");
});

test("detection routes", () => {
  assert.equal(authorizeSecurityRoute("detectionStatus", "GET", {}).path, "/api/v1/detection/status");
  rejectsWithCode(() => authorizeSecurityRoute("detectionStatus", "GET", { x: "1" }), "INVALID_PARAMETERS");
  assert.equal(authorizeSecurityRoute("detectionEvents", "GET", { days: 7, page: 1, pageSize: 100 }).path,
    "/api/v1/detection/events?days=7&page=1&pageSize=100");
  assert.equal(authorizeSecurityRoute("detectionEvents", "GET", {}).path, "/api/v1/detection/events");
  for (const days of [0, 8, "x"]) rejectsWithCode(() => authorizeSecurityRoute("detectionEvents", "GET", { days }), "INVALID_PARAMETERS");
  rejectsWithCode(() => authorizeSecurityRoute("detectionEvents", "GET", { state: "open" }), "INVALID_PARAMETERS");
  rejectsWithCode(() => authorizeSecurityRoute("incidents", "POST", {}), "METHOD_NOT_ALLOWED");
});

test("incident schemas keep documented fields only", () => {
  const out = normalizeSecurityResponse("incident", { id: "x", kind: "login_burst", title: "Many failed logins", secret: "s",
    assets: [{ assetKey: "k", assetName: "n", ip: "1.2.3.4" }], ping: "yes", wayKey: "w",
    timeline: [{ at: 1, kind: "auth_fail", assetName: "n", summary: "failed login", raw: "log" }] });
  assert.equal(out.secret, undefined); assert.equal(out.assets[0].ip, undefined);
  assert.equal(out.ping, null); assert.equal(out.timeline[0].raw, undefined);
  assert.equal(out.wayKey, "w");
  const list = normalizeSecurityResponse("incidents", { items: [{ id: "x", state: "open", ping: true, extra: 1 }], page: 1, pageSize: 200, total: 1 });
  assert.equal(list.items[0].ping, true); assert.equal(list.items[0].extra, undefined); assert.equal(list.total, 1);
});

test("detection status redacts free-text errors and keeps only known channels", () => {
  const out = normalizeSecurityResponse("detectionStatus", {
    sources: [{ name: "alerts", state: "issue", reason: "GET " + "https://" + "u:p@host/x failed", lastOkAt: 1, extra: 1 }],
    probes: [{ name: "dns.answers", state: "ok", reason: "passing", lastOkAt: 2 }],
    wireguard: { state: "ok", reason: null, peers: [{ key: "abcd", lastHandshakeAgoS: 12, endpoint: "1.2.3.4:5" }], lastOkAt: 3 },
    router: { state: "unknown", reason: "r" }, routerVpn: { state: "unknown", reason: "v" },
    notify: { discord: { configured: true, lastOkAt: 1, lastError: "https://discord.com/api/webhooks/123456789012345678/Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4zAb7cDe0fGh3iJk6lMn9oPq2rSt5uVw8x" }, slack: { configured: true }, homeAssistant: { configured: false, lastOkAt: null, lastError: null } }
  });
  assert.doesNotMatch(out.sources[0].reason, /u:p/u);
  assert.doesNotMatch(out.notify.discord.lastError, /Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4zAb7cDe0fGh3iJk6lMn9oPq2rSt5uVw8x/u);
  assert.equal(out.notify.slack, undefined);
  assert.equal(out.notify.homeAssistant.configured, false);
  assert.equal(out.sources[0].extra, undefined);
  assert.equal(out.probes[0].name, "dns.answers");
  assert.deepEqual(out.wireguard.peers, [{ key: "abcd", lastHandshakeAgoS: 12 }]);
  assert.equal(out.router.reason, "r"); assert.equal(out.routerVpn.state, "unknown");
});

test("detection events keep item and file-change fields and are capped", () => {
  const out = normalizeSecurityResponse("detectionEvents", {
    items: [{ id: "e1", at: 1, kind: "auth_fail", assetKey: "k", assetName: "n", summary: "s", detail: "x" },
      { kind: "file_change", assetKey: "k", assetName: "n", day: "2026-12-01", count: 4 }],
    page: 1, pageSize: 50, total: 2
  });
  assert.equal(out.items[0].detail, undefined);
  assert.equal(out.items[1].day, "2026-12-01"); assert.equal(out.items[1].count, 4);
  const many = Array.from({ length: 600 }, (_, i) => ({ id: String(i), kind: "auth_fail" }));
  assert.equal(normalizeSecurityResponse("detectionEvents", { items: many }).items.length, 500);
  assert.equal(normalizeSecurityResponse("incidents", { items: many }).items.length, 500);
});

test("remediationOverview authorizes only GET with no parameters", () => {
  assert.deepEqual(authorizeSecurityRoute("remediationOverview"), { routeId: "remediationOverview", path: "/api/v1/remediation/overview" });
  rejectsWithCode(() => authorizeSecurityRoute("remediationOverview", "GET", { vmid: "1" }), "INVALID_PARAMETERS");
  rejectsWithCode(() => authorizeSecurityRoute("remediationOverview", "POST"), "METHOD_NOT_ALLOWED");
});

test("remediation overview normalizer keeps documented fields only", () => {
  const fixture = overviewFixture();
  const sent = { ...fixture, extra: 1, recent: fixture.recent.map((job) => ({ ...job, reason: "runner tail: openssl 3.0.17" })) };
  const normalized = normalizeSecurityResponse("remediationOverview", sent);
  assert.equal(Object.hasOwn(normalized, "extra"), false);
  assert.equal(Object.hasOwn(normalized.recent[0], "reason"), false);
  assert.deepEqual(normalized, fixture);
});

test("remediation overview keeps an unknown needsYou kind with its text", () => {
  const normalized = normalizeSecurityResponse("remediationOverview", overviewFixture({ needsYou: [{ kind: "new_kind", text: "T", secret: 1 }] }));
  assert.deepEqual(normalized.needsYou, [{ kind: "new_kind", text: "T" }]);
});

test("remediation overview: norco stop may be unknown; strings and arrays are capped", () => {
  const long = "x".repeat(SECURITY_RESPONSE_LIMITS.maximumStringLength + 50);
  const normalized = normalizeSecurityResponse("remediationOverview", overviewFixture({
    stop: { any: true, engine: false, norco: "unknown" },
    needsYou: Array.from({ length: SECURITY_RESPONSE_LIMITS.maximumArrayLength + 5 }, () => ({ kind: "waiting", text: long }))
  }));
  assert.equal(normalized.stop.norco, "unknown");
  assert.equal(normalized.needsYou.length, SECURITY_RESPONSE_LIMITS.maximumArrayLength);
  assert.equal(normalized.needsYou[0].text.length, SECURITY_RESPONSE_LIMITS.maximumStringLength);
  const odd = normalizeSecurityResponse("remediationOverview", overviewFixture({ stop: { any: true, engine: false, norco: "maybe" } }));
  assert.equal(odd.stop.norco, null);
});

test("remediation overview that is not an object is refused", () => {
  rejectsWithCode(() => normalizeSecurityResponse("remediationOverview", [1]), "UPSTREAM_ERROR");
});
