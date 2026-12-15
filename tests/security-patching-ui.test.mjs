import assert from "node:assert/strict";
import test from "node:test";

import {
  PATCHING_FOLDS,
  needsYouWord,
  outcomeWord,
  renderPatchPreview,
  renderPatchingDigest,
  renderPatchingOverviewLine,
  renderSecurityPatching,
  stateWord
} from "../src/ui/security-patching.js";
import { FIXTURE_NOW, jobFixture, overviewFixture, previewFixture, quietOverviewFixture } from "./fixtures/security-patching.mjs";

const now = FIXTURE_NOW;
const response = (engine, extra = {}) => ({
  available: true, reason: null, fetchedAt: "2026-12-15T10:00:00.000Z", lastGoodAt: "2026-12-15T10:00:00.000Z",
  engine, patchKeyConfigured: true, canPatch: true, ...extra
});
const page = (engine, extra = {}, view = {}) => plain(renderSecurityPatching({ response: response(engine, extra), expanded: new Set(), now, ...view }));
const count = (html, needle) => html.split(needle).length - 1;
// Apostrophes are escaped in markup; read them back for text assertions.
const plain = (html) => html.replaceAll("&#039;", "'");

test("words for states, outcomes and needsYou kinds", () => {
  assert.equal(stateWord("snapshotting"), "Taking snapshot");
  assert.equal(stateWord("upgrading"), "Updating");
  assert.equal(stateWord("rebooting"), "Restarting");
  assert.equal(stateWord("verifying"), "Checking");
  assert.equal(stateWord("handed_to_norco"), "norco is patching helmsec");
  assert.equal(stateWord("teleporting"), "Unknown step");
  assert.equal(outcomeWord("done"), "Patched");
  assert.equal(outcomeWord("rolled_back"), "Rolled back");
  assert.equal(outcomeWord("failed_needs_you"), "Needs you");
  assert.equal(outcomeWord("cancelled"), "Cancelled");
  assert.equal(outcomeWord("expired"), "Expired");
  assert.equal(outcomeWord(null, "upgrading"), "Updating");
  assert.equal(outcomeWord("exploded"), "Unknown outcome");
  assert.equal(needsYouWord({ kind: "stop" }).word, "Stopped");
  assert.equal(needsYouWord({ kind: "waiting", fixNow: 1 }).word, "Fix now");
  assert.equal(needsYouWord({ kind: "waiting", fixNow: 0 }).word, "Waiting");
  assert.equal(needsYouWord({ kind: "wazuh" }).word, "Wazuh");
  assert.equal(needsYouWord({ kind: "apt_problem" }).word, "apt");
  assert.equal(needsYouWord({ kind: "new_kind" }).word, "Needs a look");
});

test("digest is empty string when nothing needs you", () => {
  assert.equal(renderPatchingDigest(response(quietOverviewFixture())), "");
});

test("digest is empty string when the engine is unavailable or not connected", () => {
  assert.equal(renderPatchingDigest(null), "");
  assert.equal(renderPatchingDigest({ available: false, reason: "NOT_CONFIGURED", engine: null }), "");
  assert.equal(renderPatchingDigest({ available: false, reason: "UNREACHABLE", engine: overviewFixture() }), "");
});

test("digest has one line per needsYou entry with its word and escaped engine text", () => {
  const html = renderPatchingDigest(response(overviewFixture({ needsYou: [
    { kind: "failed", vmid: 1, text: "<img src=x onerror=alert(1)> failed", at: 1 },
    { kind: "waiting", text: "3 machines have updates waiting (1 Fix now)", count: 3, fixNow: 1 }
  ] })));
  assert.equal(count(html, 'class="calm-line is-'), 2);
  assert.match(html, /Failed/);
  assert.match(html, /Fix now/);
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /&lt;img/);
  assert.equal(count(html, 'data-workspace-route="security-patching"'), 2);
});

test("the Security Overview line appears only when something needs you", () => {
  assert.equal(renderPatchingOverviewLine(response(quietOverviewFixture())), "");
  assert.equal(renderPatchingOverviewLine(null), "");
  const html = renderPatchingOverviewLine(response(overviewFixture()));
  assert.match(html, /data-security-action="go-patching"/);
  assert.match(html, /Patching/);
});

test("stop banner only when stop.any, links adminUrl, and offers no stop-off button", () => {
  const stopped = page(overviewFixture());
  assert.match(stopped, /calm-banner is-bad/);
  assert.match(stopped, /Emergency stop is on/);
  assert.match(stopped, /href="https:\/\/security\.example\.test"/);
  assert.doesNotMatch(stopped, /data-security-action="patch-stop"/);
  assert.doesNotMatch(stopped, /Turn off(?! on the admin page)/);
  const quiet = page(quietOverviewFixture());
  assert.doesNotMatch(quiet, /calm-banner/);
  const badUrl = page(overviewFixture({ adminUrl: "javascript:alert(1)" }));
  assert.doesNotMatch(badUrl, /javascript:/);
});

test("buttons hidden unless owner, key and engine agree", () => {
  const engine = quietOverviewFixture({ waiting: overviewFixture().waiting });
  const can = page(engine);
  assert.match(can, /data-security-action="patch-preview"/);
  assert.match(can, /data-security-action="patch-stop-ask"/);
  for (const extra of [{ canPatch: false }, { canPatch: false, patchKeyConfigured: false }]) {
    const html = page(engine, extra);
    assert.doesNotMatch(html, /patch-preview|patch-stop/);
  }
  assert.match(page(engine, { canPatch: false, patchKeyConfigured: false }), /Patching from Helmsman isn't set up/);
  assert.match(page({ ...engine, patchFromHelmsman: false }, { canPatch: false }), /engine doesn't allow patching from Helmsman/);
});

test("no Preview while a stop is on or a patch is running", () => {
  const html = page(overviewFixture());
  assert.doesNotMatch(html, /data-security-action="patch-preview"/);
});

test("nothingToPatch row shows its reason and no Preview", () => {
  const html = page(quietOverviewFixture({ waiting: [overviewFixture().waiting[2]] }));
  assert.match(html, /Only held packages have updates\./);
  assert.doesNotMatch(html, /patch-preview/);
});

test("waiting rows: one line each with tier word and apt counts", () => {
  const html = page(quietOverviewFixture({ waiting: overviewFixture().waiting.slice(0, 2) }));
  assert.match(html, /jellyfin/);
  assert.match(html, /Fix now · 14 updates, 4 security/);
  assert.match(html, /Fix this week · updates unknown/);
  assert.equal(count(html, 'data-security-action="patch-preview"'), 2);
  assert.match(html, /data-vmid="110"/);
});

test("recent shows outcome words and from Helmsman", () => {
  const html = page(quietOverviewFixture({ recent: overviewFixture().recent }), {}, { expanded: new Set([PATCHING_FOLDS.recent]) });
  assert.match(html, /Rolled back/);
  assert.match(html, /Patched/);
  assert.match(html, /from Helmsman/);
  assert.equal(count(html, "from Helmsman"), 1);
});

test("wazuhTrouble is one warn line that folds open", () => {
  const closed = page(overviewFixture());
  assert.match(closed, /calm-fold is-warn/);
  assert.match(closed, /Wazuh is missing vulnerability results/);
  assert.doesNotMatch(closed, /data-calm-fold="patching-wazuh"[^>]* open/);
  const open = page(overviewFixture(), {}, { expanded: new Set([PATCHING_FOLDS.wazuh]) });
  assert.match(open, /data-calm-fold="patching-wazuh" open/);
  assert.match(open, /Restart wazuh-manager on VM 116\./);
});

test("folds keep their open state from the expanded set", () => {
  const html = page(overviewFixture(), {}, { expanded: new Set([PATCHING_FOLDS.noResults, PATCHING_FOLDS.apt]) });
  assert.match(html, /data-calm-fold="patching-noresults" open/);
  assert.match(html, /data-calm-fold="patching-apt" open/);
  assert.doesNotMatch(html, /data-calm-fold="patching-recent" open/);
});

test("a row gets colour only when it needs something", () => {
  const quiet = page(quietOverviewFixture({ noResults: [] }));
  assert.doesNotMatch(quiet, /calm-fold is-(warn|bad)/);
  const noisy = page(quietOverviewFixture({ noResults: [{ vmid: 130, machine: "kasm" }] }));
  assert.match(noisy, /calm-fold is-warn[^]*1 needs a look/);
});

test("running job line uses the step word, and a poll failure keeps the last step", () => {
  const html = page(quietOverviewFixture({ running: { id: "aaaaaaaaaaaa", vmid: 105, machine: "caddy", state: "upgrading" } }));
  assert.match(html, /caddy/);
  assert.match(html, /Updating/);
  const lost = page(quietOverviewFixture(), {}, { job: { job: jobFixture({ state: "rebooting", confirmedAt: 1 }), running: null, error: "UNREACHABLE" } });
  assert.match(lost, /Restarting/);
  assert.match(lost, /Can't reach the engine, still trying/);
  const done = page(quietOverviewFixture(), {}, { job: { job: jobFixture({ state: "verifying", outcome: "failed_needs_you", endedAt: 2 }), running: null } });
  assert.match(done, /Needs you/);
  assert.match(done, /href="https:\/\/security\.example\.test"/);
});

test("no colour-only status: every tone class sits next to a word", () => {
  const html = page(overviewFixture(), {}, { expanded: new Set(Object.values(PATCHING_FOLDS)) });
  for (const match of html.matchAll(/<span class="calm-word is-(?:quiet|warn|bad)">([^<]*)<\/span>/gu)) {
    assert.ok(match[1].trim().length > 0, match[0]);
  }
  assert.doesNotMatch(html, /class="[^"]*dot[^"]*"/);
});

test("unknown values read as unknown", () => {
  const html = page(quietOverviewFixture({
    waiting: [{ vmid: 7, machine: null, source: "apt", tier: null, apt: null, nothingToPatch: false }],
    aptCheck: null
  }));
  assert.match(html, /guest 7/);
  assert.match(html, /Tier unknown · updates unknown/);
  assert.match(html, /Daily apt check[^]*unknown/i);
});

test("loading, not connected and outage states", () => {
  assert.match(renderSecurityPatching({ response: null, now }), /Loading/);
  assert.match(renderSecurityPatching({ response: { available: false, reason: "NOT_CONFIGURED", engine: null }, now }), /Connect the security engine/);
  const stale = renderSecurityPatching({ response: { available: false, reason: "UNREACHABLE", lastGoodAt: "2026-12-15T09:00:00.000Z", engine: quietOverviewFixture(), canPatch: false, patchKeyConfigured: true }, now });
  assert.match(stale, /not reporting/);
});

test("emergency stop asks once before it is sent", () => {
  const engine = quietOverviewFixture();
  const ask = page(engine, {}, { confirmStop: true });
  assert.match(ask, /Stop all patching\? Only the admin page can turn it back on\./);
  assert.match(ask, /data-security-action="patch-stop"/);
  assert.match(ask, /data-security-action="patch-stop-keep"/);
});

// ------------------------------------------------------------- preview --

const preview = (view = {}, extra = {}) => plain(renderPatchPreview({ preview: { job: jobFixture(), view: previewFixture(view) }, now, ...extra }));

test("preview shows packages, warnings, rollback sentence and countdown", () => {
  const html = preview({ unreachableWarning: "This page (or Helmsman) will be unreachable while it restarts; the job continues.", noRestartContainers: ["grafana"], dependsOn: "Home Assistant" });
  assert.match(html, /jellyfin/);
  assert.match(html, /14 packages/);
  assert.match(html, /openssl/);
  assert.match(html, /3\.0\.15-1 → 3\.0\.17-1/);
  assert.match(html, /1 new package/);
  assert.match(html, /1 kept back/);
  assert.match(html, /May restart this machine/);
  assert.match(html, /unreachable while it restarts/);
  assert.match(html, /grafana/);
  assert.match(html, /Home Assistant/);
  assert.match(html, /anything this machine saved since the patch started is lost/);
  assert.match(html, /Expires in 15:00/);
  assert.match(html, /Sends a Discord ping/);
});

test("Patch now only when view.ok", () => {
  assert.match(preview(), /data-security-action="patch-confirm"/);
  const blocked = preview({ ok: false, preflight: [{ step: 7, label: "A clean snapshot can be taken", state: "issue", reason: "The container has an mp line." }] });
  assert.doesNotMatch(blocked, /patch-confirm/);
  assert.match(blocked, /data-security-action="patch-cancel"/);
  assert.match(blocked, /1 didn't pass/);
  assert.match(blocked, /The container has an mp line\./);
});

test("expired preview offers preview again", () => {
  const html = preview({ expiresAt: now - 1 });
  assert.match(html, /This preview expired/);
  assert.doesNotMatch(html, /patch-confirm/);
  assert.match(html, /data-security-action="patch-preview"[^>]*data-vmid="110"/);
  assert.match(html, /Preview again/);
});

test("offerRemovePrevious links the admin page", () => {
  const html = preview({ ok: false, offerRemovePrevious: true }, { adminUrl: "https://security.example.test" });
  assert.match(html, /Remove the old snapshot on the admin page/);
  assert.match(html, /href="https:\/\/security\.example\.test"/);
});

test("busy preview disables its buttons, and a refusal is shown", () => {
  const html = preview({}, { busy: "confirm", error: "A patch is already running." });
  assert.match(html, /aria-busy="true"/);
  assert.match(html, /disabled/);
  assert.match(html, /A patch is already running\./);
});

test("preview escapes engine text", () => {
  const html = preview({ packages: { update: [{ pkg: "<b>x</b>", from: "1", to: "2", origin: "" }], newInstall: [], remove: [], keptBack: [], foreign: [] } });
  assert.doesNotMatch(html, /<b>x<\/b>/);
});
