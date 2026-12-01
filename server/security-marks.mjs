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
// days lapses. A mark is never evidence of a fix: it never changes the plan,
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
const CONFIRMED_DISPLAY_MS = 24 * 60 * 60 * 1_000;
const ITEM_ID = /^[0-9a-f]{16}$/u;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;
const MAX_KIND_LENGTH = 64;
const MAX_DIGEST_LENGTH = 200;
const MAX_RESOLUTION_LENGTH = 80;
const STORED_STATES = new Set(["waiting", "contradicted", "updated-upstream", "confirmed"]);

export const SECURITY_MARK_LIMITS = Object.freeze({
  entries: MAX_ENTRIES,
  lapseMs: LAPSE_MS,
  confirmedDisplayMs: CONFIRMED_DISPLAY_MS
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
    && STORED_STATES.has(value.state)
    && (value.state === "confirmed"
      ? canonicalTimestamp(value.confirmedAt) !== null
      : value.confirmedAt === undefined);
}

function storedMark(mark) {
  return {
    itemId: mark.itemId,
    markedAt: mark.markedAt,
    evidenceAt: mark.evidenceAt,
    kind: mark.kind,
    digest: mark.digest,
    state: mark.state,
    ...(mark.state === "confirmed" ? { confirmedAt: mark.confirmedAt } : {})
  };
}

function markView(mark, state, message = SECURITY_MARK_MESSAGES[state]) {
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
  return { present, resolved };
}

function resolutionText(value) {
  const text = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/gu, " ").trim();
  return text.length > MAX_RESOLUTION_LENGTH ? `${text.slice(0, MAX_RESOLUTION_LENGTH - 1)}…` : text;
}

/**
 * createSecurityMarkStore({ dataDir, guard, clock })
 *   → { add(itemId, evidenceAt, { kind, digest }), remove(itemId),
 *       reconcile(plan, now) → Map<itemId, { state, markedAt, message }>,
 *       size(), flush() }
 *
 * `reconcile` takes the engine's plan body, or null when the engine is
 * unavailable. Its state changes are written in the background; `flush()`
 * resolves once every pending write has settled.
 */
export async function createSecurityMarkStore(options = {}) {
  const dataDir = options.dataDir;
  if (typeof dataDir !== "string" || !path.isAbsolute(dataDir)) {
    throw new Error("The security mark store requires an absolute data directory.");
  }
  const clock = typeof options.clock === "function" ? options.clock : Date.now;
  const guard = typeof options.guard === "function" ? options.guard : async () => {};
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
     * The state of every mark against one plan. Marks that lapse or are
     * replaced by another resolution are returned once and then dropped;
     * confirmed marks are returned for 24 hours and then dropped. With no
     * plan (engine unavailable) every mark keeps its last state and nothing
     * lapses or confirms; the lapse clock keeps running and is evaluated
     * when evidence returns.
     */
    reconcile(plan, now) {
      const at = nowMs(now);
      const evidence = planEvidence(plan);
      const views = new Map();
      let changed = false;

      const drop = (mark) => {
        marks.delete(mark.itemId);
        changed = true;
      };
      const setState = (mark, state, extra = {}) => {
        if (mark.state === state) return;
        const next = { ...mark, state, ...extra };
        if (state !== "confirmed") delete next.confirmedAt;
        marks.set(mark.itemId, next);
        changed = true;
      };

      for (const mark of [...marks.values()]) {
        if (mark.state === "confirmed") {
          if (at - canonicalTimestamp(mark.confirmedAt) >= CONFIRMED_DISPLAY_MS) {
            drop(mark);
            continue;
          }
          // The item came back after its fix: the mark has nothing left to say.
          if (evidence?.present.has(mark.itemId)) {
            drop(mark);
            continue;
          }
          views.set(mark.itemId, markView(mark, "confirmed"));
          continue;
        }

        if (!evidence) {
          views.set(mark.itemId, markView(mark, mark.state));
          continue;
        }

        const item = evidence.present.get(mark.itemId);
        if (item) {
          const newer = Number.isFinite(item.evidenceAt)
            && (mark.evidenceAt === null || item.evidenceAt > mark.evidenceAt);
          if (newer) {
            const currentDigest = isPlainObject(item.target) ? item.target.digest : null;
            const pulled = item.kind === "image-pull"
              && typeof mark.digest === "string"
              && typeof currentDigest === "string" && currentDigest !== ""
              && currentDigest !== mark.digest;
            const state = pulled ? "updated-upstream" : "contradicted";
            setState(mark, state);
            views.set(mark.itemId, markView(mark, state));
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
            if (resolution.resolution === "fixed") {
              setState(mark, "confirmed", { confirmedAt: new Date(at).toISOString() });
              views.set(mark.itemId, markView(mark, "confirmed"));
            } else {
              drop(mark);
              views.set(mark.itemId, markView(mark, "other", resolutionText(resolution.resolution)));
            }
            continue;
          }
        }

        // No newer evidence for this item in this plan (unchanged, in the
        // waiting-on-a-fix group, absent without a resolution, or cut off
        // by truncation). A mark contradicted by an earlier scan stays so;
        // a waiting mark lapses after two days.
        if (mark.state === "contradicted" || mark.state === "updated-upstream") {
          views.set(mark.itemId, markView(mark, mark.state));
          continue;
        }
        if (at - canonicalTimestamp(mark.markedAt) >= LAPSE_MS) {
          drop(mark);
          views.set(mark.itemId, markView(mark, "lapsed"));
          continue;
        }
        setState(mark, "waiting");
        views.set(mark.itemId, markView(mark, "waiting"));
      }

      if (changed) persist().catch(() => {});
      return views;
    }
  };
}
