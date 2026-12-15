import { SECURITY_SCHEMA, SecurityError, normalizeSecuritySchema } from "./security.mjs";

// The patch actions Helmsman may ask the helmsman-security engine for, with
// the engine's separate patch key (engine PR #44, docs/remediation.md,
// "Helmsman"): Preview, Patch now (confirm), Cancel a preview, Emergency stop
// ON, and following one job. A fixed table: the method, path and body are
// built here from validated fields; nothing from the browser passes through.
// Never here, by design: stop OFF, snapshots, settings, the apt check.

export const PATCH_ACTIONS = Object.freeze(["preview", "confirm", "cancel", "stop", "job"]);

const JOB_ID = /^[0-9a-f]{12}$/u;
const HASH = /^[0-9a-f]{64}$/u;
const ERROR_CODE = /^[a-z][a-z_]{0,39}$/u;
const MAXIMUM_REASON = 300;
const FALLBACK_REASON = "The security engine refused that.";

function refuse(message) {
  throw new SecurityError(400, "INVALID_PATCH_ACTION", message);
}

function recordOf(input) {
  if (input === undefined || input === null) return {};
  if (typeof input !== "object" || Array.isArray(input)) refuse("Patch action input must be an object.");
  return input;
}

function jobId(value) {
  if (typeof value !== "string" || !JOB_ID.test(value)) refuse("That is not a patch job id.");
  return value;
}

/**
 * One patch action as the engine expects it: `{action, method, path, body}`.
 * Throws INVALID_PATCH_ACTION for an unknown action or a malformed field.
 */
export function authorizePatchAction(action, input) {
  if (typeof action !== "string" || !PATCH_ACTIONS.includes(action)) refuse("That patch action is not allowed.");
  const record = recordOf(input);
  if (action === "preview") {
    const vmid = record.vmid;
    if (!Number.isSafeInteger(vmid) || vmid < 1) refuse("Choose a machine to preview.");
    return { action, method: "POST", path: "/api/v1/patch/preview", body: { vmid } };
  }
  if (action === "confirm") {
    const id = jobId(record.jobId);
    if (typeof record.hash !== "string" || !HASH.test(record.hash)) refuse("That preview's list is not valid.");
    return { action, method: "POST", path: "/api/v1/patch/confirm", body: { jobId: id, hash: record.hash } };
  }
  if (action === "cancel") {
    return { action, method: "POST", path: "/api/v1/patch/cancel", body: { jobId: jobId(record.jobId) } };
  }
  if (action === "stop") {
    // Only ever ON: turning the stop off is the admin page's alone.
    return { action, method: "POST", path: "/api/v1/patch/stop", body: { on: true } };
  }
  return { action, method: "GET", path: `/api/v1/patch/job/${jobId(record.jobId)}`, body: null };
}

const { STRING, NUMBER, BOOLEAN, TRI, arrayOf, objectOf } = SECURITY_SCHEMA;

// jobSummary without `reason`: it can hold the runner's output.
const JOB = objectOf({
  id: STRING,
  vmid: NUMBER,
  machine: STRING,
  state: STRING,
  outcome: STRING,
  createdAt: NUMBER,
  confirmedAt: NUMBER,
  endedAt: NUMBER,
  interrupted: BOOLEAN,
  packageCount: NUMBER,
  mayReboot: BOOLEAN,
  origin: STRING
});

const VIEW = objectOf({
  machine: STRING,
  vmid: NUMBER,
  type: STRING,
  tier: STRING,
  ok: BOOLEAN,
  preflight: arrayOf(objectOf({ step: NUMBER, label: STRING, state: STRING, reason: STRING })),
  offerRemovePrevious: BOOLEAN,
  snapshotOk: BOOLEAN,
  jobId: STRING,
  hash: STRING,
  createdAt: NUMBER,
  expiresAt: NUMBER,
  count: NUMBER,
  packages: objectOf({
    update: arrayOf(objectOf({ pkg: STRING, from: STRING, to: STRING, origin: STRING })),
    newInstall: arrayOf(objectOf({ pkg: STRING, to: STRING })),
    remove: arrayOf(STRING),
    keptBack: arrayOf(STRING),
    foreign: arrayOf(STRING)
  }),
  mayReboot: BOOLEAN,
  dependsOn: STRING,
  unreachableWarning: STRING,
  unreachableBecause: arrayOf(STRING),
  noRestartContainers: arrayOf(STRING),
  noRestartContainersKnown: BOOLEAN,
  rollbackWarning: STRING
});

// The live progress of a running job, without the rollback detail text.
const RUNNING = objectOf({
  id: STRING,
  vmid: NUMBER,
  machine: STRING,
  state: STRING,
  confirmedAt: NUMBER,
  steps: arrayOf(objectOf({ state: STRING, at: NUMBER, note: STRING })),
  healthUntil: NUMBER,
  healthLeftMs: NUMBER
});

const RESPONSES = Object.freeze({
  preview: objectOf({ job: JOB, view: VIEW }),
  confirm: objectOf({ job: JOB }),
  cancel: objectOf({ job: JOB }),
  stop: objectOf({ stop: objectOf({ engine: BOOLEAN, norco: TRI, any: BOOLEAN }) }),
  job: objectOf({ job: JOB, running: RUNNING })
});

/** One accepted engine answer reduced to the documented fields. */
export function normalizePatchResponse(action, payload) {
  if (!Object.hasOwn(RESPONSES, action)) refuse("That patch action is not allowed.");
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new SecurityError(502, "UPSTREAM_ERROR", "The security engine returned an unexpected response.");
  }
  return normalizeSecuritySchema(payload, RESPONSES[action]);
}

/**
 * An engine refusal (`{error, reason}`) as Helmsman shows it: the engine's
 * own plain sentence on one line, at most 300 characters, or a fallback.
 */
export function patchRefusal(payload) {
  const record = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
  const error = typeof record.error === "string" && ERROR_CODE.test(record.error) ? record.error : null;
  const text = typeof record.reason === "string"
    ? record.reason.replace(/[\u0000-\u001f\u007f-\u009f]+/gu, " ").replace(/\s+/gu, " ").trim()
    : "";
  const reason = text ? Array.from(text).slice(0, MAXIMUM_REASON).join("") : FALLBACK_REASON;
  return { error, reason };
}
