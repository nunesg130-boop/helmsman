import assert from "node:assert/strict";
import { mkdtemp, open, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createAgent } from "../server/agent.mjs";
import { CredentialStore } from "../server/secrets.mjs";
import {
  SECURITY_ALERT_LIMITS,
  createSecurityAlertStore,
  createSecurityWatcher
} from "../server/security-watch.mjs";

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


const START = Date.parse("2026-11-30T14:02:00.000Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const ID_A = "0123456789abcdef";
const ID_B = "fedcba9876543210";
const ID_C = "aaaaaaaaaaaaaaaa";

function item(id, overrides = {}) {
  return {
    id,
    kind: "image-pull",
    tier: 1,
    effort: "quick",
    target: { assetKey: "docker:media", assetName: "media-host", container: "sonarr", imageRef: null, digest: null, hostname: null, checkId: null },
    action: "Pull the newer image",
    why: "Known exploited and reachable from the internet.",
    kevCves: ["CVE-2026-0001", "CVE-2026-0002", "CVE-2026-0003", "CVE-2026-0004"],
    escalatedAt: null,
    evidenceAt: START - HOUR,
    ...overrides
  };
}

function plan(items, overrides = {}) {
  return {
    available: true,
    reason: null,
    fetchedAt: new Date(START).toISOString(),
    lastGoodAt: new Date(START).toISOString(),
    engine: { computedAt: START, stale: false, items, ...overrides }
  };
}

function unavailable(lastGoodAt = null) {
  return { available: false, reason: "UNREACHABLE", fetchedAt: null, lastGoodAt, engine: null };
}

function memoryStore(initial = null) {
  const store = {
    value: initial,
    writes: 0,
    async read() { return store.value === null ? null : structuredClone(store.value); },
    async write(value) {
      store.writes += 1;
      store.value = structuredClone(value);
    }
  };
  return store;
}

function harness({ configured = true, results = [] } = {}) {
  const context = {
    now: START,
    configured,
    current: plan([]),
    pushes: [],
    attempts: 0,
    notifyResult: null,
    store: memoryStore()
  };
  const watcher = createSecurityWatcher({
    readPlan: async () => {
      if (context.current instanceof Error) throw context.current;
      return structuredClone(context.current);
    },
    notify: async (title, message) => {
      context.attempts += 1;
      if (!context.configured) return { sent: false, reason: "not-configured" };
      if (context.notifyResult) return context.notifyResult;
      context.pushes.push({ title, message });
      return { sent: true };
    },
    alertsConfigured: () => context.configured,
    store: context.store,
    clock: () => context.now,
    timeZone: () => "UTC",
    timers: { setInterval: () => ({ unref() {} }), clearInterval: () => {} }
  });
  void results;
  return { watcher, context };
}

test("first read is a silent baseline", async () => {
  const { watcher, context } = harness();
  context.current = plan([item(ID_A), item(ID_B, { tier: 2 })]);
  await watcher.tick();
  assert.deepEqual(context.pushes, []);
  assert.equal(context.attempts, 0);
  // The same plan again: still nothing.
  context.now += 5 * MINUTE;
  await watcher.tick();
  assert.deepEqual(context.pushes, []);
  // An unavailable first read is no baseline: the next good read is.
  const later = harness();
  later.context.current = unavailable();
  await later.watcher.tick();
  later.context.now += 5 * MINUTE;
  later.context.current = plan([item(ID_A)]);
  await later.watcher.tick();
  assert.deepEqual(later.context.pushes, []);
  assert.equal(later.watcher.status().off, false);
});

test("a new tier-1 item alerts once", async () => {
  const { watcher, context } = harness();
  context.current = plan([item(ID_A)]);
  await watcher.tick();
  context.now += 5 * MINUTE;
  context.current = plan([item(ID_A), item(ID_B, { target: { assetName: "nas", container: null } })]);
  await watcher.tick();
  assert.deepEqual(context.pushes, [{
    title: "Security: fix now",
    message: "nas: Pull the newer image. Known exploited and reachable from the internet.\nExploited: CVE-2026-0001, CVE-2026-0002, CVE-2026-0003"
  }]);
  for (let index = 0; index < 3; index += 1) {
    context.now += 5 * MINUTE;
    await watcher.tick();
  }
  assert.equal(context.pushes.length, 1, "alerted once");

  // The label carries the container, and no KEV line without KEV CVEs.
  context.now += 5 * MINUTE;
  context.current = plan([item(ID_A), item(ID_B), item(ID_C, { kevCves: [] })]);
  await watcher.tick();
  assert.equal(context.pushes.length, 2);
  assert.equal(context.pushes[1].message, "media-host [sonarr]: Pull the newer image. Known exploited and reachable from the internet.");

  // Leaving tier 1 and coming back within 7 days does not alert again.
  context.now += 5 * MINUTE;
  context.current = plan([item(ID_A), item(ID_C)]);
  await watcher.tick();
  context.now += 5 * MINUTE;
  context.current = plan([item(ID_A), item(ID_B), item(ID_C)]);
  await watcher.tick();
  assert.equal(context.pushes.length, 2);
  // Coming back after 7 days does.
  context.now += 5 * MINUTE;
  context.current = plan([item(ID_A), item(ID_C)]);
  await watcher.tick();
  context.now += 8 * DAY;
  context.current = plan([item(ID_A), item(ID_B), item(ID_C)]);
  await watcher.tick();
  assert.equal(context.pushes.length, 3);
});

test("an escalated item alerts; the same id doesn't alert again within 7 days", async () => {
  const { watcher, context } = harness();
  context.current = plan([item(ID_A, { escalatedAt: START - DAY })]);
  await watcher.tick();
  assert.equal(context.pushes.length, 0);
  // Escalated again (for example, CISA added a CVE to KEV).
  context.now += 5 * MINUTE;
  context.current = plan([item(ID_A, { escalatedAt: START })]);
  await watcher.tick();
  assert.equal(context.pushes.length, 1);
  assert.equal(context.pushes[0].title, "Security: fix now");
  // Escalated once more two days later: within 7 days, no push.
  context.now += 2 * DAY;
  context.current = plan([item(ID_A, { escalatedAt: context.now })]);
  await watcher.tick();
  assert.equal(context.pushes.length, 1);
  // The same escalation seen after the 7 days have passed is not new.
  context.now += 6 * DAY;
  await watcher.tick();
  assert.equal(context.pushes.length, 1);
  // A newer escalation after 7 days alerts.
  context.now += 5 * MINUTE;
  context.current = plan([item(ID_A, { escalatedAt: context.now })]);
  await watcher.tick();
  assert.equal(context.pushes.length, 2);
  // An item first seen already escalated is simply new.
  context.now += 5 * MINUTE;
  context.current = plan([item(ID_A, { escalatedAt: context.now - 5 * MINUTE }), item(ID_B, { escalatedAt: context.now })]);
  await watcher.tick();
  assert.equal(context.pushes.length, 3);
});

test("tier 2 items never push", async () => {
  const { watcher, context } = harness();
  context.current = plan([item(ID_A)]);
  await watcher.tick();
  context.now += 5 * MINUTE;
  context.current = plan([item(ID_A), item(ID_B, { tier: 2, escalatedAt: context.now }), item(ID_C, { tier: 3 })]);
  await watcher.tick();
  context.now += 5 * MINUTE;
  context.current = plan([item(ID_A), item(ID_B, { tier: 2, escalatedAt: context.now }), item(ID_C, { tier: 4 })]);
  await watcher.tick();
  assert.deepEqual(context.pushes, []);
  // A tier-2 item moving up into tier 1 is new to tier 1, and alerts.
  context.now += 5 * MINUTE;
  context.current = plan([item(ID_A), item(ID_B, { tier: 1 })]);
  await watcher.tick();
  assert.equal(context.pushes.length, 1);
  // Malformed items are ignored.
  context.now += 5 * MINUTE;
  context.current = plan([item(ID_A), item(ID_B), { id: "nope", tier: 1 }, null, item(ID_C, { tier: "1" })]);
  await watcher.tick();
  assert.equal(context.pushes.length, 1);
});

test("engine silent for 45 minutes pushes once, recovery pushes once", async () => {
  const { watcher, context } = harness();
  context.current = plan([item(ID_A)]);
  await watcher.tick();
  // Unreachable, with the last good read at START.
  context.now = START + 10 * MINUTE;
  context.current = unavailable(new Date(START).toISOString());
  await watcher.tick();
  context.now = START + 40 * MINUTE;
  await watcher.tick();
  assert.deepEqual(context.pushes, [], "not yet 45 minutes since the last good read");
  context.now = START + 45 * MINUTE;
  await watcher.tick();
  assert.deepEqual(context.pushes, [{ title: "Security engine not reporting", message: "Security engine not reporting since 14:02" }]);
  for (let index = 0; index < 5; index += 1) {
    context.now += 5 * MINUTE;
    await watcher.tick();
  }
  assert.equal(context.pushes.length, 1, "one push while it stays down");
  // A stale plan is still not reporting.
  context.now += 5 * MINUTE;
  context.current = plan([item(ID_A)], { stale: true });
  await watcher.tick();
  assert.equal(context.pushes.length, 1);
  // It reports again.
  context.now += 5 * MINUTE;
  context.current = plan([item(ID_A)]);
  await watcher.tick();
  assert.deepEqual(context.pushes[1], { title: "Security engine reporting again", message: "Security engine reporting again" });
  context.now += 5 * MINUTE;
  await watcher.tick();
  assert.equal(context.pushes.length, 2);

  // Stale for 30 minutes, then fine: no push either way.
  context.now += 5 * MINUTE;
  context.current = plan([item(ID_A)], { stale: true });
  await watcher.tick();
  context.now += 30 * MINUTE;
  await watcher.tick();
  context.now += 5 * MINUTE;
  context.current = plan([item(ID_A)]);
  await watcher.tick();
  assert.equal(context.pushes.length, 2);

  // Stale measured from the first tick that saw it.
  const staleStart = context.now + 5 * MINUTE;
  context.now = staleStart;
  context.current = plan([item(ID_A)], { stale: true });
  await watcher.tick();
  context.now = staleStart + 44 * MINUTE;
  await watcher.tick();
  assert.equal(context.pushes.length, 2);
  context.now = staleStart + 45 * MINUTE;
  await watcher.tick();
  assert.equal(context.pushes.length, 3);
  assert.equal(context.pushes[2].message, `Security engine not reporting since ${new Date(staleStart).toISOString().slice(11, 16)}`);

  // No engine connected at all is not "engine down".
  const none = harness();
  none.context.current = { available: false, reason: "NOT_CONFIGURED", fetchedAt: null, lastGoodAt: null, engine: null };
  for (let index = 0; index < 20; index += 1) {
    none.context.now += 5 * MINUTE;
    await none.watcher.tick();
  }
  assert.deepEqual(none.context.pushes, []);
});

test("a failed notify is retried next tick and not counted", async () => {
  const { watcher, context } = harness();
  context.current = plan([item(ID_A)]);
  await watcher.tick();
  context.now += 5 * MINUTE;
  context.current = plan([item(ID_A), item(ID_B)]);
  context.notifyResult = { sent: false, reason: "NOTIFY_FAILED" };
  await watcher.tick();
  assert.equal(context.attempts, 1);
  assert.equal(context.pushes.length, 0);
  // Still failing: one attempt per tick, no retry storm.
  context.now += 5 * MINUTE;
  context.notifyResult = { sent: false, reason: "rate-limited" };
  await watcher.tick();
  assert.equal(context.attempts, 2);
  // Home Assistant is back: the alert goes out once, and counts from now.
  context.now += 5 * MINUTE;
  context.notifyResult = null;
  await watcher.tick();
  assert.equal(context.pushes.length, 1);
  context.now += 5 * MINUTE;
  await watcher.tick();
  assert.equal(context.pushes.length, 1);

  // A throwing read or notify never escapes a tick.
  context.current = new Error("boom");
  context.now += 5 * MINUTE;
  await watcher.tick();
  context.current = plan([item(ID_A), item(ID_B), item(ID_C)]);
  context.notifyResult = null;
  const broken = createSecurityWatcher({
    readPlan: async () => plan([item(ID_A)]),
    notify: async () => { throw new Error("down"); },
    store: memoryStore({ version: 1, baselined: true, alertsOff: false, items: {}, down: null }),
    clock: () => START,
    timers: { setInterval: () => null, clearInterval: () => {} }
  });
  await broken.tick();

  // A failed down push is retried; a failed recovery push is retried too.
  const down = harness();
  down.context.current = plan([item(ID_A)]);
  await down.watcher.tick();
  down.context.current = unavailable();
  down.context.now += 5 * MINUTE;
  await down.watcher.tick();
  down.context.now += 45 * MINUTE;
  down.context.notifyResult = { sent: false, reason: "NOTIFY_FAILED" };
  await down.watcher.tick();
  down.context.now += 5 * MINUTE;
  down.context.notifyResult = null;
  await down.watcher.tick();
  assert.equal(down.context.pushes.length, 1);
  down.context.now += 5 * MINUTE;
  down.context.current = plan([item(ID_A)]);
  down.context.notifyResult = { sent: false, reason: "NOTIFY_FAILED" };
  await down.watcher.tick();
  down.context.now += 5 * MINUTE;
  down.context.notifyResult = null;
  await down.watcher.tick();
  assert.deepEqual(down.context.pushes.map(({ title }) => title), ["Security engine not reporting", "Security engine reporting again"]);
});

test("no notify target: alerts are off, nothing is sent, and items are absorbed silently", async () => {
  const { watcher, context } = harness({ configured: false });
  context.current = plan([item(ID_A)]);
  await watcher.tick();
  context.now += 5 * MINUTE;
  context.current = plan([item(ID_A), item(ID_B)]);
  await watcher.tick();
  context.current = unavailable();
  context.now += 2 * HOUR;
  await watcher.tick();
  assert.equal(context.attempts, 0);
  assert.equal(watcher.status().off, true);
  assert.equal(context.store.value.alertsOff, true);
  // Turned on later: what appeared while alerts were off is not news.
  context.configured = true;
  context.current = plan([item(ID_A), item(ID_B)]);
  context.now += 5 * MINUTE;
  await watcher.tick();
  assert.deepEqual(context.pushes, []);
  assert.equal(watcher.status().off, false);
  assert.equal(context.store.value.alertsOff, false);
});

test("alert state survives a restart and old records are pruned", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "helmsman-security-alerts-"));
  try {
    let now = START;
    const pushes = [];
    const make = async () => createSecurityWatcher({
      readPlan: async () => current,
      notify: async (title, message) => { pushes.push({ title, message }); return { sent: true }; },
      store: await createSecurityAlertStore({ dataDir }),
      clock: () => now,
      timers: { setInterval: () => null, clearInterval: () => {} }
    });
    let current = plan([item(ID_A)]);
    let watcher = await make();
    await watcher.tick();
    current = plan([item(ID_A), item(ID_B)]);
    now += 5 * MINUTE;
    await watcher.tick();
    assert.equal(pushes.length, 1);
    const file = path.join(dataDir, "security-alerts.json");
    assert.equal((await fileMode(file)) & 0o777, 0o600);
    const saved = JSON.parse(await readText(file));
    assert.equal(saved.baselined, true);
    assert.deepEqual(Object.keys(saved.items).sort(), [ID_A, ID_B]);

    // After a restart: no second baseline, no repeat.
    watcher = await make();
    now += 5 * MINUTE;
    await watcher.tick();
    assert.equal(pushes.length, 1);

    // ID_B gone for 30 days is forgotten; ID_A seen throughout is kept.
    current = plan([item(ID_A)]);
    now += SECURITY_ALERT_LIMITS.pruneAfterMs + MINUTE;
    await watcher.tick();
    const pruned = JSON.parse(await readText(file));
    assert.deepEqual(Object.keys(pruned.items), [ID_A]);

    // A damaged file starts again with a silent baseline.
    await writeText(file, "{not json");
    watcher = await make();
    current = plan([item(ID_A), item(ID_C)]);
    now += 5 * MINUTE;
    await watcher.tick();
    assert.equal(pushes.length, 1);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("a 31-day outage keeps the alert records: recovery sends no flood", async () => {
  const { watcher, context } = harness();
  context.current = plan([item(ID_A), item(ID_B)]);
  await watcher.tick();
  assert.deepEqual(Object.keys(context.store.value.items).sort(), [ID_A, ID_B]);
  // The engine stops answering for 31 days; the cache keeps serving the last
  // good plan marked unavailable, then nothing at all.
  context.current = { ...plan([item(ID_A), item(ID_B)]), available: false, reason: "UNREACHABLE" };
  for (let day = 1; day <= 31; day += 1) {
    context.now = START + day * DAY;
    await watcher.tick();
  }
  assert.deepEqual(Object.keys(context.store.value.items).sort(), [ID_A, ID_B], "no pruning while the engine isn't reporting");
  // Stale engine data is no evidence either.
  context.current = plan([item(ID_A), item(ID_B)], { stale: true });
  context.now += DAY;
  await watcher.tick();
  assert.deepEqual(Object.keys(context.store.value.items).sort(), [ID_A, ID_B], "no pruning on a stale plan");
  const downPushes = context.pushes.filter(({ title }) => title !== "Security: fix now");
  context.current = plan([item(ID_A), item(ID_B)]);
  context.now += 5 * MINUTE;
  await watcher.tick();
  assert.deepEqual(context.pushes.filter(({ title }) => title === "Security: fix now"), [], "the same items are not news after recovery");
  assert.equal(context.pushes.length, downPushes.length + 1, "only the one recovery push");
});

test("a baselined state with every record pruned while blind re-baselines silently", async () => {
  // As an earlier version left it: records pruned during an outage, no
  // record of the last good read.
  const store = memoryStore({ version: 1, baselined: true, alertsOff: false, items: {}, down: null });
  const pushes = [];
  let now = START;
  let current = plan([item(ID_A), item(ID_B), item(ID_C)]);
  const watcher = createSecurityWatcher({
    readPlan: async () => structuredClone(current),
    notify: async (title, message) => { pushes.push({ title, message }); return { sent: true }; },
    store,
    clock: () => now,
    timers: { setInterval: () => null, clearInterval: () => {}, setTimeout: () => null, clearTimeout: () => {} }
  });
  await watcher.tick();
  assert.deepEqual(pushes, [], "silent re-baseline");
  // After that, a really new tier-1 item does alert.
  current = plan([item(ID_A), item(ID_B), item(ID_C), item("bbbbbbbbbbbbbbbb")]);
  now += 5 * MINUTE;
  await watcher.tick();
  assert.equal(pushes.length, 1);
});

test("with good reads throughout, an empty record set still alerts on a new item", async () => {
  const { watcher, context } = harness();
  context.current = plan([]);
  await watcher.tick();
  for (let day = 1; day <= 31; day += 1) {
    context.now = START + day * DAY;
    await watcher.tick();
  }
  context.current = plan([item(ID_A)]);
  context.now += 5 * MINUTE;
  await watcher.tick();
  assert.equal(context.pushes.length, 1, "a quiet month is not blindness: the new item is news");
});

test("start runs on a 5-minute unref'd interval and stop clears it", async () => {
  const calls = [];
  let unrefCalled = false;
  const watcher = createSecurityWatcher({
    readPlan: async () => plan([]),
    notify: async () => ({ sent: true }),
    store: memoryStore(),
    timers: {
      setInterval: (callback, ms) => { calls.push(["set", ms]); return { unref() { unrefCalled = true; } }; },
      clearInterval: () => calls.push(["clear"])
    }
  });
  watcher.start();
  watcher.start();
  await watcher.stop();
  assert.deepEqual(calls, [["set", 300_000], ["clear"]]);
  assert.equal(unrefCalled, true);
});

// Fake timers: callbacks run only when the test advances the clock.
function fakeTimers() {
  const pending = [];
  let now = 0;
  let nextId = 1;
  const add = (kind, callback, ms) => {
    const timer = { id: nextId++, kind, callback, ms, at: now + ms, cleared: false, unrefed: false, unref() { timer.unrefed = true; return timer; } };
    pending.push(timer);
    return timer;
  };
  const clear = (timer) => { if (timer) timer.cleared = true; };
  return {
    pending,
    timers: {
      setTimeout: (callback, ms) => add("timeout", callback, ms),
      clearTimeout: clear,
      setInterval: (callback, ms) => add("interval", callback, ms),
      clearInterval: clear
    },
    // Runs every due callback, in time order, up to `ms` from now.
    async advance(ms) {
      const until = now + ms;
      for (;;) {
        const due = pending.filter((timer) => !timer.cleared && timer.at <= until).sort((left, right) => left.at - right.at)[0];
        if (!due) break;
        now = due.at;
        if (due.kind === "timeout") due.cleared = true;
        else due.at += due.ms;
        due.callback();
        await new Promise((resolve) => setImmediate(resolve));
      }
      now = until;
    }
  };
}

test("start also checks once about 30 seconds in, unref'd, without overlapping the interval", async () => {
  const fake = fakeTimers();
  let reads = 0;
  let release = null;
  const watcher = createSecurityWatcher({
    readPlan: async () => {
      reads += 1;
      if (reads === 1) await new Promise((resolve) => { release = resolve; });
      return plan([]);
    },
    notify: async () => ({ sent: true }),
    store: memoryStore(),
    intervalMs: 40_000,
    timers: fake.timers
  });
  watcher.start();
  const startup = fake.pending.find((timer) => timer.kind === "timeout");
  assert.ok(startup, "a one-off startup check is scheduled");
  assert.equal(startup.ms, 30_000);
  assert.equal(startup.unrefed, true, "the startup check never keeps the process alive");
  assert.equal(fake.pending.find((timer) => timer.kind === "interval").unrefed, true);
  await fake.advance(29_999);
  assert.equal(reads, 0, "nothing before 30 seconds");
  await fake.advance(1);
  assert.equal(reads, 1, "the startup check ran at 30 seconds");
  // The interval fires at 40 s while the startup read is still waiting: it
  // shares that check rather than starting a second one.
  await fake.advance(10_000);
  assert.equal(reads, 1, "no overlapping read");
  release();
  await new Promise((resolve) => setImmediate(resolve));
  await fake.advance(40_000);
  assert.equal(reads, 2, "the interval carries on after");
  await watcher.stop();
  assert.ok(fake.pending.every((timer) => timer.cleared), "stop clears both timers");
});

test("stop before the startup check cancels it", async () => {
  const fake = fakeTimers();
  let reads = 0;
  const watcher = createSecurityWatcher({
    readPlan: async () => { reads += 1; return plan([]); },
    notify: async () => ({ sent: true }),
    store: memoryStore(),
    timers: fake.timers
  });
  watcher.start();
  await watcher.stop();
  await fake.advance(10 * MINUTE);
  assert.equal(reads, 0);
});

test("stop does not wait for a slow engine read, and nothing is written after it", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const store = memoryStore();
  const watcher = createSecurityWatcher({
    readPlan: async () => { await gate; return plan([item(ID_A)]); },
    notify: async () => ({ sent: true }),
    store,
    timers: { setInterval: () => null, clearInterval: () => {} }
  });
  const pending = watcher.tick();
  await watcher.stop();
  release();
  await pending;
  assert.equal(store.writes, 0);
  await watcher.tick();
  assert.equal(store.writes, 0);
});

// ---------------------------------------------------------------- agent --

const INSTANCE_ID = "12345678-1234-4234-8234-123456789abc";

async function agentHarness(t) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "helmsman-security-agent-"));
  const credentialStore = new CredentialStore(dataDir, { instanceId: INSTANCE_ID });
  await credentialStore.initialize();
  const context = { now: START, pushes: [], modelCalls: 0 };
  const send = async ({ targetResolution, method, path: requestPath, body, bearerToken }) => {
    const host = targetResolution.target.hostname;
    if (host === "ai.test") {
      if (requestPath === "/v1/models") return { status: 200, json: { data: [{ id: "qwen2.5:3b" }] } };
      context.modelCalls += 1;
      return { status: 200, json: { choices: [{ message: { role: "assistant", content: `Check-in note ${context.modelCalls}.` } }] } };
    }
    if (host === "ha.test") {
      if (bearerToken !== "ha-token") return { status: 401, json: null };
      if (method === "GET") return { status: 200, json: { message: "API running." } };
      context.pushes.push({ path: requestPath, ...body });
      return { status: 200, json: [] };
    }
    throw new Error(`unexpected host ${host}`);
  };
  // An unhealthy snapshot, so every manual check-in sends a push.
  const unhealthy = {
    version: 1,
    generatedAt: new Date(START).toISOString(),
    overall: { state: "down", serviceCount: 1, affectedServiceCount: 1 },
    services: [{ id: "sonarr", label: "Sonarr", state: "down", connectionState: "connected", checks: [] }],
    pipeline: { stages: [] },
    infrastructure: { state: "healthy", environmentCount: 0, serviceCount: 0, environments: [], services: [], portainer: [] },
    incidents: { open: [], recent: [] },
    media: { home: {}, activity: [], requests: [], calendar: [] }
  };
  const agent = await createAgent({
    dataDir,
    credentialStore,
    lookup: async () => [{ address: "10.1.0.20", family: 4 }],
    policy: () => ({ allowedCidrs: [], allowPublicHttps: false, revision: 1 }),
    snapshot: () => unhealthy,
    performAction: async () => ({ ok: true }),
    send,
    clock: () => context.now,
    timers: { setInterval: () => null, clearInterval: () => {} }
  });
  t.after(async () => {
    await agent.stop();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
  });
  agent.start();
  return { agent, context };
}

async function api(agent, method, pathname, body = undefined) {
  let sent = null;
  await agent.handleApi({ method }, null, new URL(`http://helmsman.test${pathname}`), {
    readJson: async () => body ?? {},
    sendJson: (_response, status, payload) => { sent = { status, payload }; }
  });
  return sent;
}

test("security pushes use their own budget, not the agent's", async (t) => {
  const { agent, context } = await agentHarness(t);
  assert.deepEqual(await agent.notifySecurity("Security: fix now", "x"), { sent: false, reason: "not-configured" });
  assert.equal(agent.securityAlerts().configured, false);
  await api(agent, "PUT", "/api/v2/agent/ai", { url: "http://ai.test:11434/v1", model: "qwen2.5:3b" });
  await api(agent, "PUT", "/api/v2/agent/notify", { url: "http://ha.test:8123", service: "mobile_app_phone", token: "ha-token" });
  await api(agent, "PUT", "/api/v2/agent/settings", { enabled: true, autonomy: false, timeZone: "America/New_York" });
  assert.equal(agent.securityAlerts().configured, true);
  assert.equal(agent.securityAlerts().timeZone, "America/New_York");

  // Six security pushes an hour; the seventh waits.
  for (let index = 0; index < 6; index += 1) {
    assert.deepEqual(await agent.notifySecurity("Security: fix now", `item ${index}`), { sent: true });
  }
  assert.deepEqual(await agent.notifySecurity("Security: fix now", "item 6"), { sent: false, reason: "rate-limited" });
  assert.equal(context.pushes.length, 6);
  assert.ok(context.pushes.every((push) => push.path === "/api/services/notify/mobile_app_phone"));
  // Each alert keeps its own notification on the phone.
  assert.equal(new Set(context.pushes.map((push) => push.data.tag)).size, 6);

  // The agent's own 20 an hour are untouched by them.
  const runCheckIns = async (count) => {
    for (let index = 0; index < count; index += 1) {
      await api(agent, "POST", "/api/v2/agent/run", { job: "checkIn" });
      await agent.idle();
    }
  };
  await runCheckIns(25);
  const agentPushes = context.pushes.length - 6;
  assert.equal(agentPushes, 20, "the agent's full budget is still available");

  // And the agent's exhausted budget does not stop security pushes.
  context.now += 3_600_000;
  await runCheckIns(25);
  assert.equal(context.pushes.length, 6 + 40);
  assert.deepEqual(await agent.notifySecurity("Security: fix now", "after the agent's budget"), { sent: true });
});
