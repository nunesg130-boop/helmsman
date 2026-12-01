import { constants as fsConstants } from "node:fs";
import { chmod, mkdir, open, rename, unlink } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import path from "node:path";

// The owner's "done" marks on security fix-plan items (spec §5.4).
//
// A mark records when the owner said an item was done and the item's
// `evidenceAt` (when its target was last really re-examined) at that moment.
// Each time the plan is read the marks are reconciled against the engine's
// real scans: a newer scan that still finds the problem contradicts the mark,
// a resolution confirms or replaces it, and a mark nothing confirms within two
// days lapses. Outcomes (confirmed, lapsed, other) stay visible for a day,
// or until the owner dismisses them, and are then dropped. A mark is never evidence of a fix: it never changes the plan,
// its tiers, its counts or posture, and it never reaches the engine.
//
// The store lives beside state.json in its own file, like the acknowledgement
// store, so the security-critical broker state schema is untouched. It holds
// only plan item ids, times, an item kind and an image digest.

const FILE_NAME = "security-marks.json";
const FILE_VERSION = 1;
const MAX_ENTRIES = 200;
const MAX_FILE_BYTES = 256 * 1024;
const LAPSE_MS = 172_800_000;
const OUTCOME_DISPLAY_MS = 24 * 60 * 60 * 1_000;
const ITEM_ID = /^[0-9a-f]{16}$/u;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;
const MAX_KIND_LENGTH = 64;
const MAX_DIGEST_LENGTH = 200;
const MAX_RESOLUTION_LENGTH = 80;
const OPEN_STATES = new Set(["waiting", "contradicted", "updated-upstream"]);
const END_STATES = new Set(["confirmed", "lapsed", "other"]);

export const SECURITY_MARK_LIMITS = Object.freeze({
  entries: MAX_ENTRIES,
  lapseMs: LAPSE_MS,
  outcomeDisplayMs: OUTCOME_DISPLAY_MS
});

// Shown beside a marked item. `other` shows the engine's resolution text.
export const SECURITY_MARK_MESSAGES = Object.freeze({
  waiting: "Done, waiting for a scan to confirm",
  confirmed: "Confirmed fixed",
  contradicted: "Still present after you marked it done",
  "updated-upstream": "Updated; waiting on the image maker",
  lapsed: "No scan confirmed this"
});

export function isSecurityItemId(value) {
  return typeof value === "string" && ITEM_ID.test(value);
}

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function validEvidence(value) {
  return value === null || (Number.isSafeInteger(value) && value >= 0);
}

function optionalText(value, maximum) {
  return value === null
    || (typeof value === "string" && value.length >= 1 && value.length <= maximum && !CONTROL.test(value));
}

function canonicalTimestamp(value) {
  if (typeof value !== "string" || value.length > 40) return null;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === value ? milliseconds : null;
}

function validMark(value) {
  return isPlainObject(value)
    && isSecurityItemId(value.itemId)
    && canonicalTimestamp(value.markedAt) !== null
    && validEvidence(value.evidenceAt)
    && optionalText(value.kind, MAX_KIND_LENGTH)
    && optionalText(value.digest, MAX_DIGEST_LENGTH)
    && (value.absentSince === undefined || canonicalTimestamp(value.absentSince) !== null)
    && (OPEN_STATES.has(value.state)
      ? value.endedAt === undefined && value.resolution === undefined
      : END_STATES.has(value.state)
        && canonicalTimestamp(value.endedAt) !== null
        && (value.state === "other"
          ? optionalText(value.resolution, MAX_RESOLUTION_LENGTH) && value.resolution !== null
          : value.resolution === undefined));
}

function storedMark(mark) {
  return {
    itemId: mark.itemId,
    markedAt: mark.markedAt,
    evidenceAt: mark.evidenceAt,
    kind: mark.kind,
    digest: mark.digest,
    state: mark.state,
    ...(mark.absentSince ? { absentSince: mark.absentSince } : {}),
    ...(END_STATES.has(mark.state) ? { endedAt: mark.endedAt } : {}),
    ...(mark.state === "other" ? { resolution: mark.resolution } : {})
  };
}

function markView(mark, state = mark.state) {
  const message = state === "other" ? mark.resolution : SECURITY_MARK_MESSAGES[state];
  return { state, markedAt: mark.markedAt, message };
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
  if (Buffer.byteLength(serialized) > MAX_FILE_BYTES) throw new Error("Security marks exceeded their size limit.");
  const temporary = path.join(dataDir, `.security-marks-${process.pid}-${randomBytes(8).toString("hex")}.tmp`);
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

// The evidence one plan offers about marked items, or null when the plan
// is not a usable engine body (engine unavailable: no evidence either way).
function planEvidence(plan) {
  if (!isPlainObject(plan) || !Array.isArray(plan.items)) return null;
  const present = new Map();
  for (const item of plan.items) {
    if (isPlainObject(item) && isSecurityItemId(item.id) && !present.has(item.id)) present.set(item.id, item);
  }
  // Latest resolution per id from the engine's "since last week" list.
  const resolved = new Map();
  const resolvedList = isPlainObject(plan.sinceLastWeek) && Array.isArray(plan.sinceLastWeek.resolved)
    ? plan.sinceLastWeek.resolved
    : [];
  for (const item of resolvedList) {
    if (!isPlainObject(item) || !isSecurityItemId(item.id)) continue;
    if (typeof item.resolution !== "string" || item.resolution.trim() === "") continue;
    const previous = resolved.get(item.id);
    const at = Number.isFinite(item.resolvedAt) ? item.resolvedAt : -Infinity;
    const previousAt = previous && Number.isFinite(previous.resolvedAt) ? previous.resolvedAt : -Infinity;
    if (!previous || at > previousAt) resolved.set(item.id, item);
  }
  const waiting = new Set();
  for (const item of Array.isArray(plan.waiting) ? plan.waiting : []) {
    if (isPlainObject(item) && isSecurityItemId(item.id)) waiting.add(item.id);
  }
  return { present, resolved, waiting };
}

function resolutionText(value) {
  const text = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/gu, " ").trim();
  return (text.length > MAX_RESOLUTION_LENGTH ? `${text.slice(0, MAX_RESOLUTION_LENGTH - 1)}…` : text) || "unknown";
}

/**
 * createSecurityMarkStore({ dataDir, guard, clock, log })
 *   → { add(itemId, evidenceAt, { kind, digest }), remove(itemId),
 *       reconcile(plan, now) → Map<itemId, { state, markedAt, message }>,
 *       size(), flush() }
 *
 * `reconcile` takes the engine's plan body, or null when the engine is
 * unavailable. Its state changes are written in the background (a failed
 * write is logged); `flush()` resolves once every pending write has settled.
 */
export async function createSecurityMarkStore(options = {}) {
  const dataDir = options.dataDir;
  if (typeof dataDir !== "string" || !path.isAbsolute(dataDir)) {
    throw new Error("The security mark store requires an absolute data directory.");
  }
  const clock = typeof options.clock === "function" ? options.clock : Date.now;
  const guard = typeof options.guard === "function" ? options.guard : async () => {};
  const log = typeof options.log === "function" ? options.log : () => {};
  const filePath = path.join(dataDir, FILE_NAME);
  const marks = new Map();
  let writeChain = Promise.resolve();

  await guard();
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const loaded = await readFileSafely(filePath);
  if (isPlainObject(loaded) && loaded.version === FILE_VERSION && Array.isArray(loaded.marks)) {
    for (const mark of loaded.marks.slice(0, MAX_ENTRIES)) {
      if (validMark(mark) && !marks.has(mark.itemId)) marks.set(mark.itemId, storedMark(mark));
    }
  }

  function nowMs(value) {
    return Math.trunc(Number(value === undefined ? clock() : value));
  }

  function persist() {
    const snapshot = { version: FILE_VERSION, marks: [...marks.values()].map(storedMark) };
    const operation = writeChain.catch(() => {}).then(async () => {
      await guard();
      await atomicWrite(dataDir, filePath, snapshot);
    });
    writeChain = operation.then(() => {}, () => {});
    return operation;
  }

  return {
    size() {
      return marks.size;
    },

    flush() {
      return writeChain;
    },

    async add(itemId, evidenceAt, details = {}) {
      const kind = details?.kind ?? null;
      const digest = details?.digest ?? null;
      if (!isSecurityItemId(itemId) || !validEvidence(evidenceAt)
        || !optionalText(kind, MAX_KIND_LENGTH) || !optionalText(digest, MAX_DIGEST_LENGTH)) {
        throw new TypeError("That item cannot be marked done.");
      }
      if (!marks.has(itemId) && marks.size >= MAX_ENTRIES) {
        const error = new Error("Too many items are marked done. Unmark some before marking more.");
        error.code = "SECURITY_MARK_LIMIT";
        throw error;
      }
      const mark = {
        itemId,
        markedAt: new Date(nowMs()).toISOString(),
        evidenceAt,
        kind,
        digest,
        state: "waiting"
      };
      marks.set(itemId, mark);
      await persist();
      return markView(mark, mark.state);
    },

    async remove(itemId) {
      if (!isSecurityItemId(itemId) || !marks.delete(itemId)) return false;
      await persist();
      return true;
    },

    /**
     * The state of every mark against one plan. Repeatable: two calls with
     * the same plan and clock return the same views. Outcomes (confirmed,
     * lapsed, other) are kept as end states and returned for 24 hours, or
     * until the owner removes them, then dropped.
     *
     * With no plan (engine unavailable) every mark keeps its last state and
     * nothing lapses or confirms. A stale plan still carries real
     * resolutions and contradictions, but it is no evidence that nothing
     * was scanned, so nothing lapses on it. The lapse clock keeps running
     * either way and is evaluated when current evidence returns.
     */
    reconcile(plan, now) {
      const at = nowMs(now);
      const atIso = new Date(at).toISOString();
      const evidence = planEvidence(plan);
      const canLapse = evidence !== null && plan.stale !== true;
      const absenceKnown = evidence !== null && plan.truncated !== true;
      const views = new Map();
      let changed = false;

      const drop = (mark) => {
        marks.delete(mark.itemId);
        changed = true;
      };
      const update = (mark, fields) => {
        const next = { ...mark, ...fields };
        for (const key of Object.keys(next)) if (next[key] === undefined) delete next[key];
        if (JSON.stringify(storedMark(next)) !== JSON.stringify(storedMark(mark))) {
          marks.set(mark.itemId, next);
          changed = true;
        }
        return next;
      };
      const end = (mark, state, resolution) => views.set(mark.itemId, markView(update(mark, {
        state,
        endedAt: atIso,
        absentSince: undefined,
        resolution: state === "other" ? resolution : undefined
      })));
      const show = (mark, state, fields = {}) => views.set(mark.itemId, markView(update(mark, { state, ...fields })));

      for (const mark of [...marks.values()]) {
        if (END_STATES.has(mark.state)) {
          if (at - canonicalTimestamp(mark.endedAt) >= OUTCOME_DISPLAY_MS) {
            drop(mark);
            continue;
          }
          // A confirmed item that came back: the confirmation no longer holds.
          if (mark.state === "confirmed" && evidence?.present.has(mark.itemId)) {
            drop(mark);
            continue;
          }
          views.set(mark.itemId, markView(mark));
          continue;
        }

        if (!evidence) {
          views.set(mark.itemId, markView(mark));
          continue;
        }

        const item = evidence.present.get(mark.itemId);
        if (item) {
          const newer = Number.isFinite(item.evidenceAt)
            && (mark.evidenceAt === null || item.evidenceAt > mark.evidenceAt);
          if (newer) {
            // The kind recorded when the owner marked the item decides, so a
            // later reclassification cannot turn a contradiction into
            // "updated"; the current kind is used only if none was recorded.
            const kind = mark.kind ?? item.kind;
            const currentDigest = isPlainObject(item.target) ? item.target.digest : null;
            const pulled = kind === "image-pull"
              && typeof mark.digest === "string"
              && typeof currentDigest === "string" && currentDigest !== ""
              && currentDigest !== mark.digest;
            show(mark, pulled ? "updated-upstream" : "contradicted", { absentSince: undefined });
            continue;
          }
        } else {
          const resolution = evidence.resolved.get(mark.itemId);
          // A resolution counts only if it came from an examination after
          // the one the owner was looking at when they marked the item.
          const after = !resolution
            || !Number.isFinite(resolution.resolvedAt)
            || mark.evidenceAt === null
            || resolution.resolvedAt > mark.evidenceAt;
          if (resolution && after) {
            if (resolution.resolution === "fixed") end(mark, "confirmed");
            else end(mark, "other", resolutionText(resolution.resolution));
            continue;
          }
        }

        // No newer evidence for this item in this plan (unchanged, in the
        // waiting-on-a-fix group, absent without a resolution, or cut off
        // by truncation).
        const inWaitingGroup = evidence.waiting.has(mark.itemId);
        const absent = !item && !inWaitingGroup;
        if (mark.state === "contradicted" || mark.state === "updated-upstream") {
          // A contradiction stays until the item resolves, unless the item
          // has been gone from the plan, unresolved, for the lapse period.
          let absentSince = mark.absentSince;
          if (!absent) absentSince = undefined;
          else if (absenceKnown && !absentSince) absentSince = atIso;
          if (canLapse && absenceKnown && absentSince && at - canonicalTimestamp(absentSince) >= LAPSE_MS) {
            end(mark, "lapsed");
            continue;
          }
          show(mark, mark.state, { absentSince });
          continue;
        }
        // An item cut off a truncated plan might carry newer evidence we
        // cannot see, so its absence is no reason to lapse either.
        if (canLapse && (!absent || absenceKnown) && at - canonicalTimestamp(mark.markedAt) >= LAPSE_MS) {
          end(mark, "lapsed");
          continue;
        }
        show(mark, "waiting", { absentSince: undefined });
      }

      if (changed) {
        persist().catch((error) => {
          log(`Helmsman could not save security done-marks: ${error?.code || "write failed"}.`);
        });
      }
      return views;
    }
  };
}
