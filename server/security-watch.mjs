import { constants as fsConstants } from "node:fs";
import { chmod, mkdir, open, rename, unlink } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import path from "node:path";

// The security watcher (spec §5.5). It polls the engine's fix plan through
// the control plane and sends Home Assistant pushes, on their own budget, for:
// - a tier-1 ("fix now") item that is new to tier 1 or has escalated since
//   it was last seen, at most once per item id per 7 days;
// - the engine not reporting (unreachable or stale) for 45 minutes, once,
//   and once more when it reports again.
// The first good read after setup is a silent baseline. A push that fails or
// is rate-limited is not recorded, so it is tried again on the next poll.
// While no notify target is set up, alerts are off: nothing is sent, and
// what appears meanwhile is absorbed silently, so turning alerts on later
// does not flood the phone with old news.
//
// The watcher only reads. It never changes the plan, the engine or the
// owner's done-marks. Its state lives beside state.json in its own file and
// holds only plan item ids and times.

const FILE_NAME = "security-alerts.json";
const FILE_VERSION = 1;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_ITEMS = 1_000;
const INTERVAL_MS = 300_000;
// One check soon after start, so an outage or a new fix-now item is not left
// waiting for the first full interval after a restart.
const STARTUP_DELAY_MS = 30_000;
const REPEAT_MS = 7 * 24 * 60 * 60 * 1_000;
const DOWN_AFTER_MS = 45 * 60 * 1_000;
const PRUNE_AFTER_MS = 30 * 24 * 60 * 60 * 1_000;
const MAX_KEV_LISTED = 3;
const ITEM_ID = /^[0-9a-f]{16}$/u;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/gu;

export const SECURITY_ALERT_LIMITS = Object.freeze({
  intervalMs: INTERVAL_MS,
  startupDelayMs: STARTUP_DELAY_MS,
  repeatMs: REPEAT_MS,
  downAfterMs: DOWN_AFTER_MS,
  pruneAfterMs: PRUNE_AFTER_MS
});

export const SECURITY_ALERT_TITLES = Object.freeze({
  fixNow: "Security: fix now",
  down: "Security engine not reporting",
  recovered: "Security engine reporting again"
});

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

const isTime = (value) => Number.isSafeInteger(value) && value >= 0;
const optionalTime = (value) => value === null || isTime(value);

// `lastGoodReadAt`: the last current (available, not stale) plan read, or
// null when unknown (a file written before it was recorded).
function emptyState() {
  return { version: FILE_VERSION, baselined: false, alertsOff: false, items: {}, down: null, lastGoodReadAt: null };
}

// A record per item id: `inTier1` is the baseline (tier 1 at the last good
// read), `escalatedAt` the last value seen, `alertedAt` the last push sent,
// `seenAt` the last read the item was in the plan at all.
function validRecord(value) {
  return isPlainObject(value)
    && typeof value.inTier1 === "boolean"
    && optionalTime(value.escalatedAt)
    && optionalTime(value.alertedAt)
    && isTime(value.seenAt);
}

function validDown(value) {
  return value === null
    || (isPlainObject(value) && isTime(value.since) && typeof value.notified === "boolean");
}

function normalizeState(value) {
  if (!isPlainObject(value) || value.version !== FILE_VERSION
    || typeof value.baselined !== "boolean" || typeof value.alertsOff !== "boolean"
    || !isPlainObject(value.items) || !validDown(value.down)
    || (value.lastGoodReadAt !== undefined && !optionalTime(value.lastGoodReadAt))) {
    return emptyState();
  }
  const items = {};
  for (const [id, record] of Object.entries(value.items).slice(0, MAX_ITEMS)) {
    if (ITEM_ID.test(id) && validRecord(record)) {
      items[id] = { inTier1: record.inTier1, escalatedAt: record.escalatedAt, alertedAt: record.alertedAt, seenAt: record.seenAt };
    }
  }
  return {
    version: FILE_VERSION,
    baselined: value.baselined,
    alertsOff: value.alertsOff,
    items,
    down: value.down ? { since: value.down.since, notified: value.down.notified } : null,
    lastGoodReadAt: value.lastGoodReadAt ?? null
  };
}

async function readFileSafely(filePath) {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0);
  let handle;
  try {
    handle = await open(filePath, flags);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.size > MAX_FILE_BYTES) return null;
    const bytes = Buffer.alloc(metadata.size);
    const { bytesRead } = await handle.read(bytes, 0, metadata.size, 0);
    if (bytesRead !== metadata.size) return null;
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

async function atomicWrite(dataDir, filePath, value) {
  const serialized = `${JSON.stringify(value)}\n`;
  if (Buffer.byteLength(serialized) > MAX_FILE_BYTES) throw new Error("Security alert state exceeded its size limit.");
  const temporary = path.join(dataDir, `.security-alerts-${process.pid}-${randomBytes(8).toString("hex")}.tmp`);
  const flags = fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW || 0);
  const handle = await open(temporary, flags, 0o600);
  try {
    await handle.writeFile(serialized, { encoding: "utf8" });
    await handle.sync();
    await handle.close();
    await chmod(temporary, 0o600);
    await rename(temporary, filePath);
  } catch (error) {
    await handle.close().catch(() => {});
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

/**
 * createSecurityAlertStore({ dataDir, guard }) → { read(), write(state) }
 * The watcher's state file, written atomically with mode 0600.
 */
export async function createSecurityAlertStore(options = {}) {
  const dataDir = options.dataDir;
  if (typeof dataDir !== "string" || !path.isAbsolute(dataDir)) {
    throw new Error("The security alert store requires an absolute data directory.");
  }
  const guard = typeof options.guard === "function" ? options.guard : async () => {};
  const filePath = path.join(dataDir, FILE_NAME);
  let writeChain = Promise.resolve();
  await guard();
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  return {
    async read() {
      await guard();
      return readFileSafely(filePath);
    },
    write(value) {
      const snapshot = structuredClone(value);
      const operation = writeChain.catch(() => {}).then(async () => {
        await guard();
        await atomicWrite(dataDir, filePath, snapshot);
      });
      writeChain = operation.then(() => {}, () => {});
      return operation;
    }
  };
}

function clean(value, maximum) {
  const text = String(value ?? "").replace(CONTROL, " ").trim();
  return text.length > maximum ? `${text.slice(0, maximum - 1)}…` : text;
}

function itemLabel(target) {
  const name = clean(isPlainObject(target) ? target.assetName : "", 80) || "unknown";
  const container = isPlainObject(target) ? clean(target.container, 80) : "";
  return container ? `${name} [${container}]` : name;
}

/** `<label>: <action>. <why>` and, with KEV CVEs, `Exploited: <up to 3>`. */
export function securityAlertMessage(item) {
  const action = clean(item.action, 160).replace(/[.\s]+$/u, "") || "unknown";
  const why = clean(item.why, 220);
  let message = `${itemLabel(item.target)}: ${action}.${why ? ` ${why}` : ""}`;
  const kev = (Array.isArray(item.kevCves) ? item.kevCves : [])
    .filter((cve) => typeof cve === "string" && cve.trim() !== "")
    .slice(0, MAX_KEV_LISTED)
    .map((cve) => clean(cve, 32));
  if (kev.length) message += `\nExploited: ${kev.join(", ")}`;
  return message;
}

function clockTime(ms, timeZone) {
  const format = (zone) => new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit", minute: "2-digit", hourCycle: "h23", ...(zone ? { timeZone: zone } : {})
  }).format(new Date(ms));
  try {
    return format(timeZone);
  } catch {
    return format("UTC");
  }
}

function parseTime(value) {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * createSecurityWatcher({ readPlan, notify, store, clock, intervalMs,
 *   alertsConfigured, timeZone, log, timers }) → { start(), stop(), tick(), status() }
 *
 * start() polls every `intervalMs` and once STARTUP_DELAY_MS after starting;
 * `timers` may supply setInterval, clearInterval, setTimeout, clearTimeout.
 *
 * readPlan() resolves to the control plane's `{ available, reason, engine,
 * lastGoodAt }`; notify(title, message) to `{ sent, reason }`. A tick never
 * throws; ticks never overlap.
 */
export function createSecurityWatcher(options = {}) {
  const { readPlan, notify, store } = options;
  if (typeof readPlan !== "function" || typeof notify !== "function" || !store
    || typeof store.read !== "function" || typeof store.write !== "function") {
    throw new Error("The security watcher needs a plan reader, a notifier and a store.");
  }
  const clock = typeof options.clock === "function" ? options.clock : Date.now;
  const intervalMs = Number.isSafeInteger(options.intervalMs) && options.intervalMs > 0 ? options.intervalMs : INTERVAL_MS;
  const alertsConfigured = typeof options.alertsConfigured === "function" ? options.alertsConfigured : null;
  const timeZone = typeof options.timeZone === "function" ? options.timeZone : () => "UTC";
  const log = typeof options.log === "function" ? options.log : () => {};
  const timers = {
    setInterval: options.timers?.setInterval || setInterval,
    clearInterval: options.timers?.clearInterval || clearInterval,
    setTimeout: options.timers?.setTimeout || setTimeout,
    clearTimeout: options.timers?.clearTimeout || clearTimeout
  };

  let state = null;
  let running = null;
  let handle = null;
  let startupHandle = null;
  let started = false;
  let stopped = false;
  let writing = null;

  async function loadState() {
    if (state) return state;
    try {
      state = normalizeState(await store.read());
    } catch {
      log("Helmsman could not read its security alert state; starting with a new baseline.");
      state = emptyState();
    }
    return state;
  }

  function configured() {
    if (!alertsConfigured) return null;
    try {
      return Boolean(alertsConfigured());
    } catch {
      return false;
    }
  }

  // Sends one push. Returns true only when it was sent; a target that is not
  // set up turns alerts off.
  async function send(title, message) {
    let result;
    try {
      result = await notify(title, message);
    } catch {
      result = { sent: false, reason: "NOTIFY_FAILED" };
    }
    if (result?.reason === "not-configured") state.alertsOff = true;
    else if (result?.sent === true) state.alertsOff = false;
    return result?.sent === true;
  }

  async function watchItems(engine, now, quiet) {
    const items = Array.isArray(engine.items) ? engine.items : [];
    const tier1 = new Map();
    const present = new Set();
    for (const item of items) {
      if (!isPlainObject(item) || typeof item.id !== "string" || !ITEM_ID.test(item.id)) continue;
      present.add(item.id);
      if (item.tier === 1 && !tier1.has(item.id)) tier1.set(item.id, item);
    }
    for (const id of present) {
      if (state.items[id]) state.items[id].seenAt = now;
    }
    // A truncated plan cannot show that an item left tier 1.
    if (engine.truncated !== true) {
      for (const [id, record] of Object.entries(state.items)) {
        if (record.inTier1 && !tier1.has(id)) record.inTier1 = false;
      }
    }

    // Every record gone and no current read for the prune window (or none
    // recorded): the watcher has been blind, so what is in the plan now is
    // not news. Baseline again, silently.
    const blind = state.lastGoodReadAt === null || now - state.lastGoodReadAt >= PRUNE_AFTER_MS;
    const baseline = !state.baselined || (Object.keys(state.items).length === 0 && blind);
    let sending = !baseline && !quiet;
    for (const [id, item] of tier1) {
      const record = state.items[id];
      const escalatedAt = isTime(item.escalatedAt) ? item.escalatedAt : null;
      const isNew = !record || !record.inTier1;
      const escalated = Boolean(record) && escalatedAt !== null
        && (record.escalatedAt === null || escalatedAt > record.escalatedAt);
      const recent = Boolean(record) && record.alertedAt !== null && now - record.alertedAt < REPEAT_MS;
      const absorb = () => {
        state.items[id] = { inTier1: true, escalatedAt, alertedAt: record?.alertedAt ?? null, seenAt: now };
      };
      if (!(isNew || escalated) || recent || baseline || quiet) {
        absorb();
        continue;
      }
      // One failed or rate-limited push ends this poll's sending: the rest
      // wait for the next poll, with nothing recorded for them.
      if (!sending) {
        if (state.alertsOff) absorb();
        continue;
      }
      if (await send(SECURITY_ALERT_TITLES.fixNow, securityAlertMessage(item))) {
        absorb();
        state.items[id].alertedAt = now;
      } else {
        sending = false;
        if (state.alertsOff) absorb();
      }
    }
    state.baselined = true;
  }

  function prune(now) {
    const entries = Object.entries(state.items).filter(([, record]) => now - record.seenAt < PRUNE_AFTER_MS);
    entries.sort(([, left], [, right]) => right.seenAt - left.seenAt);
    state.items = Object.fromEntries(entries.slice(0, MAX_ITEMS));
  }

  async function watchHealth(result, now, quiet) {
    const down = result.available !== true || !isPlainObject(result.engine) || result.engine.stale === true;
    if (down) {
      if (!state.down) {
        const lastGood = result.available !== true ? parseTime(result.lastGoodAt) : null;
        state.down = { since: lastGood !== null && lastGood < now ? lastGood : now, notified: false };
      }
      if (!state.down.notified && !quiet && now - state.down.since >= DOWN_AFTER_MS) {
        const since = clockTime(state.down.since, timeZone());
        if (await send(SECURITY_ALERT_TITLES.down, `Security engine not reporting since ${since}`)) {
          state.down.notified = true;
        }
      }
      return;
    }
    if (!state.down) return;
    if (!state.down.notified || quiet) {
      state.down = null;
      return;
    }
    if (await send(SECURITY_ALERT_TITLES.recovered, SECURITY_ALERT_TITLES.recovered) || state.alertsOff) {
      state.down = null;
    }
  }

  async function runTick() {
    const now = clock();
    await loadState();
    const before = JSON.stringify(state);
    const known = configured();
    if (known !== null) state.alertsOff = !known;
    // Without a way to ask, the watcher learns that alerts are off from the
    // notifier's answer, so it keeps asking.
    const quiet = known === null ? false : state.alertsOff;
    let result = null;
    try {
      result = await readPlan();
    } catch {
      result = { available: false, reason: "ENGINE_ERROR", lastGoodAt: null, engine: null };
    }
    if (!isPlainObject(result)) result = { available: false, reason: "ENGINE_ERROR", lastGoodAt: null, engine: null };

    if (result.reason === "NOT_CONFIGURED") {
      // No engine connected: nothing to watch, and nothing is "down".
      state.down = null;
    } else {
      await watchHealth(result, now, quiet);
      if (result.available === true && isPlainObject(result.engine)) {
        await watchItems(result.engine, now, known === null ? false : state.alertsOff);
      }
    }
    // Only a current plan is evidence that an item has gone: while the engine
    // is unavailable or stale, nothing is pruned, so a long outage cannot
    // turn every old item into news when it ends.
    if (result.available === true && isPlainObject(result.engine) && result.engine.stale !== true) {
      prune(now);
      // Hour precision is plenty against a 30-day window, and keeps an
      // unchanged plan from rewriting the file on every poll.
      if (state.lastGoodReadAt === null || now - state.lastGoodReadAt >= 3_600_000 || now < state.lastGoodReadAt) {
        state.lastGoodReadAt = now;
      }
    }
    // Nothing is written once stop() has been called.
    if (!stopped && JSON.stringify(state) !== before) {
      writing = Promise.resolve().then(() => store.write(state)).catch((error) => {
        log(`Helmsman could not save its security alert state: ${error?.code || "write failed"}.`);
      });
      await writing;
      writing = null;
    }
  }

  function tick() {
    if (stopped) return Promise.resolve();
    if (running) return running;
    running = runTick()
      .catch(() => { log("Security watch check failed."); })
      .finally(() => { running = null; });
    return running;
  }

  return {
    tick,
    status() {
      const known = configured();
      if (known !== null) return { off: !known };
      return { off: state ? state.alertsOff : false };
    },
    start() {
      if (started) return;
      started = true;
      handle = timers.setInterval(() => { void tick(); }, intervalMs);
      handle?.unref?.();
      // tick() shares a check already running, so this never overlaps one
      // from the interval.
      startupHandle = timers.setTimeout(() => {
        startupHandle = null;
        void tick();
      }, STARTUP_DELAY_MS);
      startupHandle?.unref?.();
    },
    // Resolves once no write is in progress. A poll still waiting on the
    // engine is not waited for: it finishes in memory only.
    async stop() {
      started = false;
      stopped = true;
      if (handle) timers.clearInterval(handle);
      if (startupHandle) timers.clearTimeout(startupHandle);
      handle = null;
      startupHandle = null;
      await writing;
    }
  };
}
