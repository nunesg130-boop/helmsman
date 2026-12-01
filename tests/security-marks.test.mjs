import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, open, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createControlPlane, ControlPlaneError } from "../server/control-plane.mjs";
import { StateStore } from "../server/state.mjs";
import { SecurityError } from "../server/security.mjs";
import {
  SECURITY_MARK_LIMITS,
  SECURITY_MARK_MESSAGES,
  createSecurityMarkStore
} from "../server/security-marks.mjs";

// File helpers that work through one open handle, so a test never checks a
// path and then uses it again by name (CodeQL js/file-system-race).
async function fileMode(file) {
  const handle = await open(file, "r");
  try { return (await handle.stat()).mode; } finally { await handle.close(); }
}
async function readText(file) {
  const handle = await open(file, "r");
  try { return await handle.readFile("utf8"); } finally { await handle.close(); }
}
async function writeText(file, text, mode = 0o600) {
  const handle = await open(file, "w", mode);
  try { await handle.writeFile(text); } finally { await handle.close(); }
}


const START = Date.parse("2026-11-30T10:00:00.000Z");
const HOUR = 60 * 60 * 1_000;
const DAY = 24 * HOUR;
const ID = "0123456789abcdef";
const OTHER_ID = "fedcba9876543210";
const EVIDENCE = START - 6 * HOUR;

function item(overrides = {}) {
  return {
    id: ID,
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
    evidenceAt: EVIDENCE,
    state: "open",
    stateReason: null,
    firstSeenAt: EVIDENCE - DAY,
    escalatedAt: null,
    ...overrides
  };
}

function plan({ items = [item()], resolved = [], waiting = [], truncated } = {}) {
  return {
    computedAt: START,
    stale: false,
    posture: { state: "scored", confirmed: 71, pessimistic: 64 },
    counts: { "fix-now": 1, "this-week": 0, routine: 0, waiting: waiting.length },
    byEffort: { quick: 1, work: 0 },
    items,
    ...(truncated === undefined ? {} : { truncated }),
    waiting,
    sinceLastWeek: { new: [], escalated: [], resolved },
    meta: {}
  };
}

function resolvedItem(resolution, overrides = {}) {
  return item({ evidenceAt: EVIDENCE + HOUR, resolvedAt: EVIDENCE + HOUR, resolution, ...overrides });
}

async function withStore(run, { now = START } = {}) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "helmsman-marks-"));
  const clock = { now };
  try {
    const store = await createSecurityMarkStore({ dataDir, clock: () => clock.now });
    try {
      await run({ store, dataDir, clock });
    } finally {
      await store.flush();
    }
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

function view(map, id = ID) {
  return map.get(id);
}

// --- One test per table row -------------------------------------------------

test("waiting: the item is still in the plan with no newer evidence", async () => {
  await withStore(async ({ store }) => {
    await store.add(ID, EVIDENCE);
    const marks = store.reconcile(plan(), START + HOUR);
    assert.deepEqual(view(marks), {
      state: "waiting",
      markedAt: new Date(START).toISOString(),
      message: "Done, waiting for a scan to confirm"
    });
    // Evidence equal to the mark's is not newer.
    assert.equal(view(store.reconcile(plan({ items: [item({ evidenceAt: EVIDENCE })] }), START + 2 * HOUR)).state, "waiting");
  });
});

test("confirmed: resolved as fixed, shown for 24 hours, then the mark is dropped", async () => {
  await withStore(async ({ store }) => {
    await store.add(ID, EVIDENCE);
    const fixed = plan({ items: [], resolved: [resolvedItem("fixed")] });
    const first = store.reconcile(fixed, START + HOUR);
    assert.deepEqual(view(first), {
      state: "confirmed",
      markedAt: new Date(START).toISOString(),
      message: "Confirmed fixed"
    });
    // Still shown within 24 hours, even once the item leaves sinceLastWeek.
    assert.equal(view(store.reconcile(plan({ items: [] }), START + HOUR + 23 * HOUR)).state, "confirmed");
    // Gone after 24 hours.
    assert.equal(store.reconcile(fixed, START + HOUR + DAY).has(ID), false);
    assert.equal(store.reconcile(fixed, START + HOUR + DAY + 1).has(ID), false);
    await store.flush();
    assert.equal(store.size(), 0);
  });
});

test("contradicted: the item is still present after a newer scan", async () => {
  await withStore(async ({ store }) => {
    await store.add(ID, EVIDENCE);
    const marks = store.reconcile(plan({ items: [item({ evidenceAt: EVIDENCE + HOUR })] }), START + HOUR);
    assert.deepEqual(view(marks), {
      state: "contradicted",
      markedAt: new Date(START).toISOString(),
      message: "Still present after you marked it done"
    });
    // A contradiction is newer evidence, so it does not lapse.
    const later = store.reconcile(plan({ items: [item({ evidenceAt: EVIDENCE + HOUR })] }), START + 3 * DAY);
    assert.equal(view(later).state, "contradicted");
  });
});

test("updated-upstream: an image-pull item whose digest changed is still flagged by its scan", async () => {
  await withStore(async ({ store }) => {
    const target = { ...item().target, container: "jellyfin", imageRef: "jellyfin/jellyfin:latest", digest: "sha256:old" };
    await store.add(ID, EVIDENCE, { kind: "image-pull", digest: "sha256:old" });
    // The kind recorded at mark time decides, not a later reclassification.
    await store.add("1111111111111111", EVIDENCE, { kind: "host-packages", digest: "sha256:old" });
    const reclassified = item({ id: "1111111111111111", kind: "image-pull", target: { ...target, digest: "sha256:new" }, evidenceAt: EVIDENCE + HOUR });
    assert.equal(view(store.reconcile(plan({ items: [reclassified] }), START + HOUR), "1111111111111111").state, "contradicted");
    // With no kind recorded, the current kind is used.
    await store.add("2222222222222222", EVIDENCE, { kind: null, digest: "sha256:old" });
    const unrecorded = item({ id: "2222222222222222", kind: "image-pull", target: { ...target, digest: "sha256:new" }, evidenceAt: EVIDENCE + HOUR });
    assert.equal(view(store.reconcile(plan({ items: [unrecorded] }), START + HOUR), "2222222222222222").state, "updated-upstream");
    const pulled = item({ kind: "image-pull", target: { ...target, digest: "sha256:new" }, evidenceAt: EVIDENCE + HOUR });
    assert.deepEqual(view(store.reconcile(plan({ items: [pulled] }), START + HOUR)), {
      state: "updated-upstream",
      markedAt: new Date(START).toISOString(),
      message: "Updated; waiting on the image maker"
    });
    // Same digest after a newer scan: the pull did not happen, so it is contradicted.
    const notPulled = item({ kind: "image-pull", target, evidenceAt: EVIDENCE + HOUR });
    assert.equal(view(store.reconcile(plan({ items: [notPulled] }), START + 2 * HOUR)).state, "contradicted");
    // An unknown digest at mark time never counts as a change.
    await store.add(OTHER_ID, EVIDENCE, { kind: "image-pull", digest: null });
    const unknown = item({ id: OTHER_ID, kind: "image-pull", target: { ...target, digest: "sha256:new" }, evidenceAt: EVIDENCE + HOUR });
    assert.equal(view(store.reconcile(plan({ items: [unknown] }), START + 3 * HOUR), OTHER_ID).state, "contradicted");
  });
});

test("lapsed: two days with no newer evidence; shown for 24 hours, then the mark is dropped", async () => {
  const LAPSE = SECURITY_MARK_LIMITS.lapseMs;
  await withStore(async ({ store }) => {
    await store.add(ID, EVIDENCE);
    assert.equal(LAPSE, 172_800_000);
    assert.equal(view(store.reconcile(plan(), START + LAPSE - 1)).state, "waiting");
    const expected = { state: "lapsed", markedAt: new Date(START).toISOString(), message: "No scan confirmed this" };
    // Repeatable: two consecutive reads with the same plan and clock agree.
    assert.deepEqual(view(store.reconcile(plan(), START + LAPSE)), expected);
    assert.deepEqual(view(store.reconcile(plan(), START + LAPSE)), expected);
    // Still shown up to 24 hours after it lapsed, whatever the plan says.
    assert.deepEqual(view(store.reconcile(null, START + LAPSE + DAY - 1)), expected);
    assert.deepEqual(view(store.reconcile(plan(), START + LAPSE + DAY - 1)), expected);
    assert.equal(store.reconcile(plan(), START + LAPSE + DAY).has(ID), false);
    await store.flush();
    assert.equal(store.size(), 0);
  });
  await withStore(async ({ store }) => {
    await store.add(ID, EVIDENCE);
    assert.equal(view(store.reconcile(plan(), START + LAPSE)).state, "lapsed");
    // The owner dismisses it early with the ordinary unmark.
    assert.equal(await store.remove(ID), true);
    assert.equal(store.reconcile(plan(), START + LAPSE + 1).has(ID), false);
  });
});

test("other: another resolution shows its text for 24 hours, then the mark is dropped", async () => {
  for (const resolution of ["accepted", "excluded", "no longer running", "machine removed", "reclassified", "no longer applies"]) {
    await withStore(async ({ store }) => {
      await store.add(ID, EVIDENCE);
      const resolvedPlan = plan({ items: [], resolved: [resolvedItem(resolution)] });
      const expected = { state: "other", markedAt: new Date(START).toISOString(), message: resolution };
      assert.deepEqual(view(store.reconcile(resolvedPlan, START + HOUR)), expected);
      assert.deepEqual(view(store.reconcile(resolvedPlan, START + HOUR)), expected);
      // Kept with its text even once the resolution leaves sinceLastWeek.
      assert.deepEqual(view(store.reconcile(plan({ items: [] }), START + HOUR + DAY - 1)), expected);
      assert.equal(store.reconcile(resolvedPlan, START + HOUR + DAY).has(ID), false);
    });
  }
  await withStore(async ({ store, dataDir }) => {
    await store.add(ID, EVIDENCE);
    store.reconcile(plan({ items: [], resolved: [resolvedItem("accepted")] }), START + HOUR);
    await store.flush();
    // The text survives a restart.
    const reloaded = await createSecurityMarkStore({ dataDir, clock: () => START + 2 * HOUR });
    assert.equal(view(reloaded.reconcile(null, START + 2 * HOUR)).message, "accepted");
    // The owner dismisses it early.
    assert.equal(await reloaded.remove(ID), true);
    assert.equal(reloaded.reconcile(plan(), START + 3 * HOUR).has(ID), false);
  });
});

// --- Controller rulings -----------------------------------------------------

test("absent from the plan and not resolved: the mark keeps waiting, never guessed fixed", async () => {
  await withStore(async ({ store }) => {
    await store.add(ID, EVIDENCE);
    assert.equal(view(store.reconcile(plan({ items: [] }), START + HOUR)).state, "waiting");
    // A truncated plan cannot show absence either.
    assert.equal(view(store.reconcile(plan({ items: [], truncated: true }), START + 2 * HOUR)).state, "waiting");
    assert.equal(view(store.reconcile(plan({ items: [], truncated: true }), START + 3 * DAY)).state, "waiting");
    // A resolution from before the owner's mark is not evidence for it.
    const old = plan({ items: [], resolved: [resolvedItem("fixed", { resolvedAt: EVIDENCE - HOUR })] });
    assert.equal(view(store.reconcile(old, START + 3 * HOUR)).state, "waiting");
    // Absent with no evidence for two days lapses like any other waiting mark.
    assert.equal(view(store.reconcile(plan({ items: [] }), START + SECURITY_MARK_LIMITS.lapseMs)).state, "lapsed");
  });
});

test("engine unavailable: marks keep their last state; the lapse is evaluated when evidence returns", async () => {
  await withStore(async ({ store }) => {
    await store.add(ID, EVIDENCE);
    await store.add(OTHER_ID, EVIDENCE);
    const contradictedPlan = plan({ items: [item(), item({ id: OTHER_ID, evidenceAt: EVIDENCE + HOUR })] });
    assert.equal(view(store.reconcile(contradictedPlan, START + HOUR), OTHER_ID).state, "contradicted");
    // No evidence either way: nothing lapses, nothing confirms, last states kept.
    const offline = store.reconcile(null, START + 5 * DAY);
    assert.equal(view(offline).state, "waiting");
    assert.equal(view(offline, OTHER_ID).state, "contradicted");
    // Evidence returns showing a fix: evidence wins over the elapsed clock.
    const fixed = store.reconcile(plan({ items: [], resolved: [resolvedItem("fixed")] }), START + 5 * DAY + 1);
    assert.equal(view(fixed).state, "confirmed");
  });
  await withStore(async ({ store }) => {
    await store.add(ID, EVIDENCE);
    assert.equal(view(store.reconcile(null, START + 3 * DAY)).state, "waiting");
    // Evidence returns with nothing newer: the clock already ran out.
    assert.equal(view(store.reconcile(plan(), START + 3 * DAY + 1)).state, "lapsed");
  });
});

test("a stale engine plan is no evidence for lapsing; a fresh plan afterwards is", async () => {
  await withStore(async ({ store }) => {
    await store.add(ID, EVIDENCE);
    const stale = { ...plan(), stale: true };
    for (const day of [1, 2, 3]) {
      assert.equal(view(store.reconcile(stale, START + day * DAY)).state, "waiting", `day ${day}`);
    }
    assert.equal(view(store.reconcile({ ...plan({ items: [] }), stale: true }, START + 3 * DAY)).state, "waiting");
    // Contradictions and resolutions in a stale plan still count.
    await store.add(OTHER_ID, EVIDENCE);
    const staleContradiction = { ...plan({ items: [item(), item({ id: OTHER_ID, evidenceAt: EVIDENCE + HOUR })] }), stale: true };
    assert.equal(view(store.reconcile(staleContradiction, START + 3 * DAY), OTHER_ID).state, "contradicted");
    // Fresh plan: the lapse is evaluated then.
    assert.equal(view(store.reconcile(plan(), START + 3 * DAY + 1)).state, "lapsed");
  });
  await withStore(async ({ store }) => {
    await store.add(ID, EVIDENCE);
    const staleFixed = { ...plan({ items: [], resolved: [resolvedItem("fixed")] }), stale: true };
    assert.equal(view(store.reconcile(staleFixed, START + 3 * DAY)).state, "confirmed");
  });
});

test("a contradicted mark whose item stays gone and unresolved for two days lapses", async () => {
  const LAPSE = SECURITY_MARK_LIMITS.lapseMs;
  await withStore(async ({ store }) => {
    await store.add(ID, EVIDENCE);
    assert.equal(view(store.reconcile(plan({ items: [item({ evidenceAt: EVIDENCE + HOUR })] }), START + HOUR)).state, "contradicted");
    // Gone from the plan with no resolution: the clock starts now.
    const gone = START + 2 * HOUR;
    assert.equal(view(store.reconcile(plan({ items: [] }), gone)).state, "contradicted");
    // Neither truncation nor the engine being unavailable moves it.
    assert.equal(view(store.reconcile(plan({ items: [], truncated: true }), gone + LAPSE)).state, "contradicted");
    assert.equal(view(store.reconcile(null, gone + LAPSE)).state, "contradicted");
    assert.equal(view(store.reconcile({ ...plan({ items: [] }), stale: true }, gone + LAPSE)).state, "contradicted");
    assert.equal(view(store.reconcile(plan({ items: [] }), gone + LAPSE - 1)).state, "contradicted");
    assert.equal(view(store.reconcile(plan({ items: [] }), gone + LAPSE)).state, "lapsed");
  });
  await withStore(async ({ store }) => {
    await store.add(ID, EVIDENCE);
    store.reconcile(plan({ items: [item({ evidenceAt: EVIDENCE + HOUR })] }), START + HOUR);
    store.reconcile(plan({ items: [] }), START + 2 * HOUR);
    // It comes back: the absence clock resets.
    store.reconcile(plan({ items: [item({ evidenceAt: EVIDENCE + HOUR })] }), START + 3 * HOUR);
    assert.equal(view(store.reconcile(plan({ items: [] }), START + 2 * HOUR + LAPSE)).state, "contradicted");
    // Present (unchanged) for longer than two days: still contradicted.
    assert.equal(view(store.reconcile(plan({ items: [item({ evidenceAt: EVIDENCE + HOUR })] }), START + 10 * DAY)).state, "contradicted");
  });
});

test("background write failures are logged, not swallowed", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "helmsman-marks-"));
  const logged = [];
  let failing = false;
  try {
    const store = await createSecurityMarkStore({
      dataDir,
      guard: async () => {
        if (failing) throw Object.assign(new Error("read-only"), { code: "EROFS" });
      },
      log: (message) => logged.push(message)
    });
    await store.add(ID, EVIDENCE);
    failing = true;
    store.reconcile(plan({ items: [item({ evidenceAt: EVIDENCE + HOUR })] }), START + HOUR);
    await store.flush();
    assert.equal(logged.length, 1);
    assert.match(logged[0], /security done-marks/u);
    assert.match(logged[0], /EROFS/u);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

// --- Brief's extra tests ----------------------------------------------------

test("a mark survives the item becoming unverified or changing tier", async () => {
  await withStore(async ({ store }) => {
    await store.add(ID, EVIDENCE);
    const unverified = item({ state: "unverified", stateReason: "can't confirm, data out of date", tier: 2 });
    assert.equal(view(store.reconcile(plan({ items: [unverified] }), START + HOUR)).state, "waiting");
    assert.equal(view(store.reconcile(plan({ items: [item({ tier: 3, effort: "work" })] }), START + 2 * HOUR)).state, "waiting");
    // Moving to the waiting-on-a-fix group (no evidenceAt) keeps the mark too.
    const waitingGroup = plan({ items: [], waiting: [{ id: ID, target: item().target, counts: item().counts, kevCves: [] }] });
    assert.equal(view(store.reconcile(waitingGroup, START + 3 * HOUR)).state, "waiting");
    await store.flush();
    assert.equal(store.size(), 1);
  });
});

test("marks never change posture or counts", async () => {
  await withStore(async ({ store }) => {
    await store.add(ID, EVIDENCE);
    await store.add(OTHER_ID, EVIDENCE);
    const input = plan({ items: [item(), item({ id: OTHER_ID, evidenceAt: EVIDENCE + HOUR })] });
    const before = structuredClone(input);
    Object.freeze(input.posture);
    Object.freeze(input.counts);
    store.reconcile(input, START + HOUR);
    store.reconcile(input, START + 3 * DAY);
    assert.deepEqual(input, before);
  });
});

test("invalid item ids and over-limit adds are refused", async () => {
  await withStore(async ({ store }) => {
    for (const bad of ["", "0123456789ABCDEF", "0123456789abcde", "0123456789abcdef0", "../../etc/passwd", null, 7]) {
      await assert.rejects(store.add(bad, EVIDENCE), TypeError);
    }
    for (const bad of [-1, 1.5, "1", Number.NaN, Infinity, {}]) {
      await assert.rejects(store.add(ID, bad), TypeError);
    }
    await assert.rejects(store.add(ID, EVIDENCE, { kind: "x".repeat(200) }), TypeError);
    await assert.rejects(store.add(ID, EVIDENCE, { digest: "line\nbreak" }), TypeError);
    assert.equal(SECURITY_MARK_LIMITS.entries, 200);
    for (let index = 0; index < 200; index += 1) {
      await store.add(index.toString(16).padStart(16, "0"), EVIDENCE);
    }
    await assert.rejects(store.add(ID, EVIDENCE), (error) => error.code === "SECURITY_MARK_LIMIT");
    // Re-marking an existing item replaces it and is still allowed at the limit.
    await store.add("0".repeat(16), EVIDENCE + HOUR);
    assert.equal(store.size(), 200);
    assert.equal(await store.remove("not-an-id"), false);
    assert.equal(await store.remove(ID), false);
    assert.equal(await store.remove("0".repeat(16)), true);
    assert.equal(store.size(), 199);
  });
});

test("the file is written atomically and reloaded", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "helmsman-marks-"));
  let now = START;
  const guarded = [];
  try {
    const store = await createSecurityMarkStore({ dataDir, clock: () => now, guard: async () => { guarded.push(1); } });
    await store.add(ID, EVIDENCE, { kind: "image-pull", digest: "sha256:old" });
    await store.add(OTHER_ID, null);
    const file = path.join(dataDir, "security-marks.json");
    const saved = JSON.parse(await readText(file));
    assert.equal(saved.version, 1);
    assert.deepEqual(saved.marks.find((mark) => mark.itemId === ID), {
      itemId: ID,
      markedAt: new Date(START).toISOString(),
      evidenceAt: EVIDENCE,
      kind: "image-pull",
      digest: "sha256:old",
      state: "waiting"
    });
    assert.equal((await fileMode(file)) & 0o777, 0o600);
    assert.deepEqual((await readdir(dataDir)).filter((name) => name.endsWith(".tmp")), []);
    assert.ok(guarded.length >= 3);

    // A state change made by reconcile is persisted and survives a restart.
    now = START + HOUR;
    store.reconcile(plan({ items: [item({ evidenceAt: EVIDENCE + HOUR }), item({ id: OTHER_ID, evidenceAt: null })] }), now);
    await store.flush();
    const reloaded = await createSecurityMarkStore({ dataDir, clock: () => now });
    assert.equal(reloaded.size(), 2);
    const offline = reloaded.reconcile(null, now);
    assert.equal(offline.get(ID).state, "contradicted");
    assert.equal(offline.get(OTHER_ID).state, "waiting");

    // Corrupt or hostile files load as empty rather than failing.
    await writeText(file, "{ not json");
    assert.equal((await createSecurityMarkStore({ dataDir })).size(), 0);
    await writeText(file, JSON.stringify({ version: 1, marks: [{ itemId: "../x", markedAt: "2026-11-30T10:00:00.000Z", evidenceAt: 1, kind: null, digest: null, state: "waiting" }] }));
    assert.equal((await createSecurityMarkStore({ dataDir })).size(), 0);
    await writeText(file, JSON.stringify({ version: 2, marks: [] }));
    assert.equal((await createSecurityMarkStore({ dataDir })).size(), 0);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("state messages are the spec's, verbatim", () => {
  assert.deepEqual({ ...SECURITY_MARK_MESSAGES }, {
    waiting: "Done, waiting for a scan to confirm",
    confirmed: "Confirmed fixed",
    contradicted: "Still present after you marked it done",
    "updated-upstream": "Updated; waiting on the image maker",
    lapsed: "No scan confirmed this"
  });
});

// --- Browser API ------------------------------------------------------------

const SECURITY_TOKEN = "hs_read-only-engine-token-that-must-remain-encrypted";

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
        resolve({ status: response.statusCode, json: bytes.length ? JSON.parse(bytes.toString("utf8")) : null });
      });
    });
    outgoing.on("error", reject);
    outgoing.end(body || undefined);
  });
}

// The request helper above drops headers; the claim needs its cookie.
function claimWithHeaders(port, origin, setupToken) {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify({ setupToken, deviceName: "Marks test browser", origin, allowedCidrs: ["10.0.0.0/8"], allowPublicHttps: false }));
    const outgoing = http.request({
      hostname: "127.0.0.1",
      port,
      path: "/api/v2/setup/claim",
      method: "POST",
      headers: { Host: `127.0.0.1:${port}`, Origin: origin, "Content-Type": "application/json", "Content-Length": String(body.length) }
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => {
        const json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        resolve({ status: response.statusCode, cookie: response.headers["set-cookie"][0].split(";", 1)[0], csrf: json.csrfToken });
      });
    });
    outgoing.on("error", reject);
    outgoing.end(body);
  });
}

async function startWithOwner(read, { marksStore, log } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "helmsman-marks-control-"));
  const store = new StateStore(root);
  await store.initialize();
  const setupToken = await store.rotateUnclaimedSetupToken();
  const marks = marksStore || await createSecurityMarkStore({ dataDir: root });
  const controlPlane = await createControlPlane({
    stateStore: store,
    dataDir: root,
    version: "test",
    securityMarks: marks,
    ...(log ? { log } : {}),
    securityCacheTtlMs: 0,
    lookup: async () => [{ address: "10.20.30.70", family: 4 }],
    executeSecurityRead: async (input) => read(input)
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
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const claimed = await claimWithHeaders(port, origin, setupToken);
  assert.equal(claimed.status, 201);
  const owner = { origin, cookie: claimed.cookie, csrf: claimed.csrf };
  const created = await request(port, "/api/v2/infrastructure/services", {
    method: "POST",
    ...owner,
    body: {
      type: "security",
      displayName: "Security engine",
      url: "https://security-1.test:8443/",
      enabled: true,
      monitoringEnabled: true,
      authMode: "bearer",
      tlsMode: "pinned",
      certificateFingerprint: "ef".repeat(32),
      credentials: { token: SECURITY_TOKEN }
    }
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  return {
    marks,
    port,
    owner,
    async stop() {
      await new Promise((resolve) => server.close(resolve));
      await controlPlane.close();
      await marks.flush?.();
      await rm(root, { recursive: true, force: true });
    }
  };
}

test("marks API: CSRF required, current items only, merged into /plan as a copy", async () => {
  const engine = plan();
  let reachable = true;
  const context = await startWithOwner(() => {
    if (!reachable) throw new SecurityError(502, "UNREACHABLE", "The security engine could not be reached.");
    return engine;
  });
  try {
    const { port, owner } = context;
    const post = (body, auth = owner) => request(port, "/api/v2/security/marks", { method: "POST", ...auth, body });

    // Without a session: 401. With a session but no CSRF token: refused.
    assert.equal((await request(port, "/api/v2/security/marks", { method: "POST", origin: owner.origin, body: { itemId: ID, evidenceAt: EVIDENCE } })).status, 401);
    const noCsrf = await post({ itemId: ID, evidenceAt: EVIDENCE }, { origin: owner.origin, cookie: owner.cookie });
    assert.equal(noCsrf.status, 403, JSON.stringify(noCsrf.json));
    const deleteNoCsrf = await request(port, `/api/v2/security/marks/${ID}`, { method: "DELETE", origin: owner.origin, cookie: owner.cookie });
    assert.equal(deleteNoCsrf.status, 403, JSON.stringify(deleteNoCsrf.json));
    assert.equal(context.marks.size(), 0);

    // Bad input.
    assert.equal((await post({ itemId: "nope", evidenceAt: EVIDENCE })).json.code, "INVALID_SECURITY_MARK");
    assert.equal((await post({ itemId: ID, evidenceAt: "yesterday" })).json.code, "INVALID_SECURITY_MARK");
    assert.equal((await post({ itemId: ID, evidenceAt: EVIDENCE, extra: 1 })).status, 400);
    assert.equal((await post({ itemId: OTHER_ID, evidenceAt: EVIDENCE })).json.code, "SECURITY_ITEM_NOT_CURRENT");
    assert.equal((await post({ itemId: ID, evidenceAt: EVIDENCE - 1 })).json.code, "SECURITY_ITEM_CHANGED");
    assert.equal(context.marks.size(), 0);
    assert.equal((await request(port, "/api/v2/security/marks", { ...owner })).status, 405);

    // A good mark.
    const added = await post({ itemId: ID, evidenceAt: EVIDENCE });
    assert.equal(added.status, 201, JSON.stringify(added.json));
    assert.equal(added.json.mark.state, "waiting");
    assert.equal(added.json.mark.message, "Done, waiting for a scan to confirm");

    const first = await request(port, "/api/v2/security/plan", owner);
    assert.equal(first.status, 200, JSON.stringify(first.json));
    assert.equal(first.json.marks[ID].state, "waiting");
    // The engine's plan is untouched: no marks inside it, posture and counts unchanged.
    assert.deepEqual(first.json.engine, plan());
    assert.equal(Object.hasOwn(engine, "marks"), false);
    assert.equal(Object.hasOwn(engine.items[0], "mark"), false);

    // Engine unreachable: last good plan served, marks keep their state.
    reachable = false;
    const offline = await request(port, "/api/v2/security/plan", owner);
    assert.equal(offline.json.available, false);
    assert.equal(offline.json.marks[ID].state, "waiting");
    reachable = true;

    // Unmark.
    assert.equal((await request(port, `/api/v2/security/marks/${OTHER_ID}`, { method: "DELETE", ...owner })).json.code, "SECURITY_MARK_NOT_FOUND");
    assert.equal((await request(port, "/api/v2/security/marks/NOT-HEX", { method: "DELETE", ...owner })).status, 404);
    const removed = await request(port, `/api/v2/security/marks/${ID}`, { method: "DELETE", ...owner });
    assert.equal(removed.status, 200, JSON.stringify(removed.json));
    assert.deepEqual((await request(port, "/api/v2/security/plan", owner)).json.marks, {});
  } finally {
    await context.stop();
  }
});

test("marks API: no mark is made against a last-good plan while the engine isn't reporting", async () => {
  const engine = plan();
  let reachable = true;
  const context = await startWithOwner(() => {
    if (!reachable) throw new SecurityError(502, "UNREACHABLE", "The security engine could not be reached.");
    return engine;
  });
  try {
    const { port, owner } = context;
    // Prime the last-good cache with a successful plan read.
    assert.equal((await request(port, "/api/v2/security/plan", owner)).json.available, true);
    reachable = false;
    const refused = await request(port, "/api/v2/security/marks", { method: "POST", ...owner, body: { itemId: ID, evidenceAt: EVIDENCE } });
    assert.equal(refused.status, 409, JSON.stringify(refused.json));
    assert.equal(refused.json.code, "SECURITY_PLAN_UNAVAILABLE");
    assert.equal(context.marks.size(), 0, "nothing was marked");
    reachable = true;
    assert.equal((await request(port, "/api/v2/security/marks", { method: "POST", ...owner, body: { itemId: ID, evidenceAt: EVIDENCE } })).status, 201);
  } finally {
    await context.stop();
  }
});

test("marks are null, not empty, when they cannot be reconciled; the failure is logged", async () => {
  const logged = [];
  const broken = {
    add: async () => { throw new Error("unused"); },
    remove: async () => false,
    reconcile: () => { throw Object.assign(new Error("boom"), { code: "MARKS_BROKEN" }); }
  };
  const context = await startWithOwner(() => plan(), { marksStore: broken, log: (message) => logged.push(message) });
  try {
    const response = await request(context.port, "/api/v2/security/plan", context.owner);
    assert.equal(response.status, 200, JSON.stringify(response.json));
    assert.equal(response.json.available, true);
    assert.equal(response.json.marks, null);
    assert.ok(logged.some((message) => /security done-marks/u.test(message) && /MARKS_BROKEN/u.test(message)), JSON.stringify(logged));
  } finally {
    await context.stop();
  }
});
