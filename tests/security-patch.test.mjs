import assert from "node:assert/strict";
import test from "node:test";

import {
  PATCH_ACTIONS,
  authorizePatchAction,
  normalizePatchResponse,
  patchRefusal
} from "../server/security-patch.mjs";
import { jobFixture, previewFixture } from "./fixtures/security-patching.mjs";

const JOB_ID = "dddddddddddd";
const HASH = "a".repeat(64);

function rejectsWithCode(fn, code) {
  assert.throws(fn, (error) => {
    assert.equal(error?.code, code, `expected ${code}, got ${error?.code}: ${error?.message}`);
    return true;
  });
}

test("the action table is exactly the five patch actions", () => {
  assert.deepEqual([...PATCH_ACTIONS], ["preview", "confirm", "cancel", "stop", "job"]);
  assert.ok(Object.isFrozen(PATCH_ACTIONS));
});

test("each action builds a fixed method, path and rebuilt body", () => {
  assert.deepEqual(authorizePatchAction("preview", { vmid: 110 }), { action: "preview", method: "POST", path: "/api/v1/patch/preview", body: { vmid: 110 } });
  assert.deepEqual(authorizePatchAction("confirm", { jobId: JOB_ID, hash: HASH }), { action: "confirm", method: "POST", path: "/api/v1/patch/confirm", body: { jobId: JOB_ID, hash: HASH } });
  assert.deepEqual(authorizePatchAction("cancel", { jobId: JOB_ID }), { action: "cancel", method: "POST", path: "/api/v1/patch/cancel", body: { jobId: JOB_ID } });
  assert.deepEqual(authorizePatchAction("job", { jobId: JOB_ID }), { action: "job", method: "GET", path: `/api/v1/patch/job/${JOB_ID}`, body: null });
});

test("stop body is always {on:true}", () => {
  for (const input of [{}, { on: false }, { on: true }, undefined]) {
    assert.deepEqual(authorizePatchAction("stop", input).body, { on: true });
  }
});

test("bad vmid, jobId and hash are refused before anything is sent", () => {
  for (const vmid of [0, -1, 1.5, "110", null, Number.MAX_SAFE_INTEGER + 1]) {
    rejectsWithCode(() => authorizePatchAction("preview", { vmid }), "INVALID_PATCH_ACTION");
  }
  for (const jobId of ["DDDDDDDDDDDD", "ddd", `${JOB_ID}0`, "../x/yyyyyyy", null]) {
    rejectsWithCode(() => authorizePatchAction("cancel", { jobId }), "INVALID_PATCH_ACTION");
    rejectsWithCode(() => authorizePatchAction("job", { jobId }), "INVALID_PATCH_ACTION");
  }
  for (const hash of ["a".repeat(63), "A".repeat(64), "g".repeat(64), 1]) {
    rejectsWithCode(() => authorizePatchAction("confirm", { jobId: JOB_ID, hash }), "INVALID_PATCH_ACTION");
  }
});

test("unknown actions are refused", () => {
  for (const action of ["settings", "stopOff", "snapshots", "aptcheck", "", null, "__proto__"]) {
    rejectsWithCode(() => authorizePatchAction(action, {}), "INVALID_PATCH_ACTION");
  }
});

test("job reason is dropped from every answer", () => {
  const job = jobFixture({ reason: "runner tail: openssl 3.0.17 /var/lib/secret" });
  for (const [action, payload] of [
    ["preview", { job, view: previewFixture() }],
    ["confirm", { job }],
    ["cancel", { job }],
    ["job", { job, running: null }]
  ]) {
    const normalized = normalizePatchResponse(action, payload);
    assert.equal(Object.hasOwn(normalized.job, "reason"), false, action);
    assert.equal(normalized.job.id, JOB_ID, action);
  }
});

test("preview keeps the package list, checks and warnings", () => {
  const view = previewFixture({ unreachableWarning: "This page (or Helmsman) will be unreachable while it restarts; the job continues.", extra: 1 });
  const normalized = normalizePatchResponse("preview", { job: jobFixture(), view });
  assert.equal(Object.hasOwn(normalized.view, "extra"), false);
  assert.deepEqual(normalized.view.packages, view.packages);
  assert.equal(normalized.view.ok, true);
  assert.equal(normalized.view.hash, HASH);
  assert.equal(normalized.view.unreachableWarning, view.unreachableWarning);
  assert.deepEqual(normalized.view.preflight, view.preflight);
});

test("a running job keeps its steps but not the rollback detail", () => {
  const normalized = normalizePatchResponse("job", {
    job: jobFixture({ state: "upgrading", confirmedAt: 1 }),
    running: { id: JOB_ID, vmid: 110, machine: "jellyfin", state: "upgrading", confirmedAt: 1, steps: [{ state: "snapshotting", at: 2, note: null }], healthUntil: null, healthLeftMs: null, rollback: "runner says x" }
  });
  assert.deepEqual(normalized.running.steps, [{ state: "snapshotting", at: 2, note: null }]);
  assert.equal(Object.hasOwn(normalized.running, "rollback"), false);
});

test("stop answer keeps the stop flags only", () => {
  const normalized = normalizePatchResponse("stop", { stop: { engine: true, file: false, norco: "unknown", any: true, who: "x" } });
  assert.deepEqual(normalized, { stop: { engine: true, norco: "unknown", any: true } });
});

test("refusal reason passed through, bounded to one line", () => {
  const reason = `A patch is already running.\n${"x".repeat(600)}`;
  const refusal = patchRefusal({ error: "busy", reason });
  assert.equal(refusal.error, "busy");
  assert.equal(refusal.reason.includes("\n"), false);
  assert.ok(refusal.reason.length <= 300);
  assert.ok(refusal.reason.startsWith("A patch is already running."));
});

test("a refusal without a usable reason gets the fallback sentence", () => {
  for (const payload of [null, {}, { error: 5, reason: 7 }, { error: "busy", reason: "   " }, []]) {
    assert.equal(patchRefusal(payload).reason, "The security engine refused that.");
  }
  assert.equal(patchRefusal({ error: "Bad Code!", reason: "r" }).error, null);
});
