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

// ------------------------------------------------------------ controller --

import { readFile } from "node:fs/promises";
import { createSecurityController } from "../src/ui/security.js";

const flush = async (times = 8) => {
  for (let index = 0; index < times; index += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

function environment(api, extra = {}) {
  const listeners = new Map();
  const timers = new Map();
  let nextTimer = 1;
  const toasts = [];
  const document = {
    visibilityState: "visible",
    activeElement: null,
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(listener);
    },
    removeEventListener(type, listener) { listeners.get(type)?.delete(listener); },
    querySelector: () => null
  };
  const root = { markup: "", contains: () => true };
  const controller = createSecurityController({
    setMarkup: (element, markup) => { element.markup = markup; },
    toast: (message, tone) => toasts.push({ message, tone }),
    api,
    openModal: () => {},
    now: () => now,
    document,
    setInterval: (callback, ms) => {
      const handle = nextTimer++;
      timers.set(handle, { callback, ms });
      return handle;
    },
    clearInterval: (handle) => timers.delete(handle),
    ...extra
  });
  const dispatch = (type, target) => {
    for (const listener of [...(listeners.get(type) || [])]) listener({ type, target });
  };
  const click = (dataset) => {
    const target = { dataset };
    target.closest = (selector) => (selector === "[data-security-action]" ? target : null);
    dispatch("click", target);
  };
  const toggleCalm = (id, open) => dispatch("toggle", { open, dataset: { calmFold: id } });
  const runTimers = (ms) => { for (const timer of [...timers.values()]) if (timer.ms === ms) timer.callback(); };
  return { controller, root, timers, toasts, click, toggleCalm, runTimers };
}

function patchingApi(overview, handlers = {}) {
  const calls = [];
  const api = async (path, options = {}) => {
    const method = options.method || "GET";
    calls.push({ path, method, body: options.body });
    if (path === "/api/v2/security/patching") return typeof overview === "function" ? overview() : response(overview);
    for (const [prefix, handler] of Object.entries(handlers)) {
      if (path.startsWith(prefix)) return handler(path, options);
    }
    return { available: true, reason: null, fetchedAt: "2026-12-15T10:00:00.000Z", lastGoodAt: "2026-12-15T10:00:00.000Z", engine: { items: [], computedAt: 1, counts: {} } };
  };
  return { api, calls };
}

test("patching route renders the Patching page", async () => {
  const { api } = patchingApi(quietOverviewFixture({ waiting: overviewFixture().waiting.slice(0, 1) }));
  const env = environment(api);
  env.controller.mount(env.root, "security-patching");
  await flush();
  assert.equal(env.controller.route(), "security-patching");
  assert.match(env.root.markup, /<h2>Patching<\/h2>/);
  assert.match(env.root.markup, /data-security-action="patch-preview"/);
  env.controller.unmount();
});

test("security overview summary gets the patching line only when something needs you", async () => {
  const quiet = environment(patchingApi(quietOverviewFixture()).api);
  quiet.controller.mount(quiet.root, "overview");
  await flush();
  assert.doesNotMatch(quiet.root.markup, /go-patching/);
  quiet.controller.unmount();
  const busy = environment(patchingApi(overviewFixture()).api);
  busy.controller.mount(busy.root, "overview");
  await flush();
  assert.match(busy.root.markup, /data-security-action="go-patching"/);
  busy.controller.unmount();
});

test("preview opens the sheet; Patch now is sent once even when tapped twice", async () => {
  let release;
  const { api, calls } = patchingApi(quietOverviewFixture({ waiting: overviewFixture().waiting.slice(0, 1) }), {
    "/api/v2/security/patch/preview": () => ({ ok: true, job: jobFixture(), view: previewFixture() }),
    "/api/v2/security/patch/confirm": () => new Promise((resolve) => { release = () => resolve({ ok: true, job: jobFixture({ state: "confirmed", confirmedAt: now }) }); }),
    "/api/v2/security/patch/job/": () => ({ ok: true, job: jobFixture({ state: "upgrading", confirmedAt: now }), running: { id: "dddddddddddd", state: "upgrading", steps: [] } })
  });
  const env = environment(api);
  env.controller.mount(env.root, "security-patching");
  await flush();
  env.click({ securityAction: "patch-preview", vmid: "110" });
  await flush();
  assert.deepEqual(calls.find(({ path }) => path === "/api/v2/security/patch/preview").body, { vmid: 110 });
  assert.match(env.root.markup, /data-security-action="patch-confirm"/);
  env.click({ securityAction: "patch-confirm", jobId: "dddddddddddd", hash: "a".repeat(64) });
  env.click({ securityAction: "patch-confirm", jobId: "dddddddddddd", hash: "a".repeat(64) });
  await flush();
  assert.equal(calls.filter(({ path }) => path === "/api/v2/security/patch/confirm").length, 1);
  release();
  await flush();
  assert.deepEqual(calls.find(({ path }) => path === "/api/v2/security/patch/confirm").body, { jobId: "dddddddddddd", hash: "a".repeat(64) });
  assert.doesNotMatch(env.root.markup, /patch-confirm/);
  assert.ok([...env.timers.values()].some(({ ms }) => ms === 3000), "the job is followed every 3 s");
  env.runTimers(3000);
  await flush();
  assert.match(env.root.markup, /Updating/);
  env.controller.unmount();
});

test("job poll failure keeps the last step and says the engine can't be reached", async () => {
  let fail = false;
  const { api } = patchingApi(quietOverviewFixture(), {
    "/api/v2/security/patch/preview": () => ({ ok: true, job: jobFixture(), view: previewFixture() }),
    "/api/v2/security/patch/confirm": () => ({ ok: true, job: jobFixture({ state: "confirmed", confirmedAt: now }) }),
    "/api/v2/security/patch/job/": () => {
      if (fail) throw Object.assign(new Error("The security engine could not be reached."), { status: 502, code: "UNREACHABLE" });
      return { ok: true, job: jobFixture({ state: "rebooting", confirmedAt: now }), running: null };
    }
  });
  const env = environment(api);
  env.controller.mount(env.root, "security-patching");
  await flush();
  env.click({ securityAction: "patch-preview", vmid: "110" });
  await flush();
  env.click({ securityAction: "patch-confirm", jobId: "dddddddddddd", hash: "a".repeat(64) });
  await flush();
  env.runTimers(3000);
  await flush();
  assert.match(plain(env.root.markup), /Restarting/);
  fail = true;
  env.runTimers(3000);
  await flush();
  assert.match(plain(env.root.markup), /Restarting/);
  assert.match(plain(env.root.markup), /Can't reach the engine, still trying/);
  env.controller.unmount();
});

test("a refused action shows the engine's sentence and keeps the sheet", async () => {
  const { api } = patchingApi(quietOverviewFixture(), {
    "/api/v2/security/patch/preview": () => ({ ok: true, job: jobFixture(), view: previewFixture() }),
    "/api/v2/security/patch/confirm": () => { throw Object.assign(new Error("This preview is too old. Make a new one."), { status: 409, code: "PATCH_REFUSED" }); }
  });
  const env = environment(api);
  env.controller.mount(env.root, "security-patching");
  await flush();
  env.click({ securityAction: "patch-preview", vmid: "110" });
  await flush();
  env.click({ securityAction: "patch-confirm", jobId: "dddddddddddd", hash: "a".repeat(64) });
  await flush();
  assert.match(env.root.markup, /This preview is too old\. Make a new one\./);
  assert.match(env.root.markup, /patch-preview-title/);
  env.controller.unmount();
});

test("cancel preview sends the job id and returns to the page", async () => {
  const { api, calls } = patchingApi(quietOverviewFixture(), {
    "/api/v2/security/patch/preview": () => ({ ok: true, job: jobFixture(), view: previewFixture() }),
    "/api/v2/security/patch/cancel": () => ({ ok: true, job: jobFixture({ outcome: "cancelled" }) })
  });
  const env = environment(api);
  env.controller.mount(env.root, "security-patching");
  await flush();
  env.click({ securityAction: "patch-preview", vmid: "110" });
  await flush();
  env.click({ securityAction: "patch-cancel", jobId: "dddddddddddd" });
  await flush();
  assert.deepEqual(calls.find(({ path }) => path === "/api/v2/security/patch/cancel").body, { jobId: "dddddddddddd" });
  assert.doesNotMatch(env.root.markup, /patch-preview-title/);
  env.controller.unmount();
});

test("emergency stop asks first, then sends {} once", async () => {
  const { api, calls } = patchingApi(quietOverviewFixture(), {
    "/api/v2/security/patch/stop": () => ({ ok: true, stop: { engine: true, norco: false, any: true } })
  });
  const env = environment(api);
  env.controller.mount(env.root, "security-patching");
  await flush();
  env.click({ securityAction: "patch-stop-ask" });
  await flush();
  assert.match(plain(env.root.markup), /Stop all patching\?/);
  env.click({ securityAction: "patch-stop-keep" });
  await flush();
  assert.doesNotMatch(plain(env.root.markup), /Stop all patching\?/);
  env.click({ securityAction: "patch-stop-ask" });
  env.click({ securityAction: "patch-stop" });
  await flush();
  const stops = calls.filter(({ path }) => path === "/api/v2/security/patch/stop");
  assert.equal(stops.length, 1);
  assert.deepEqual(stops[0].body, {});
  env.controller.unmount();
});

test("calm folds survive the page refreshing itself", async () => {
  const { api } = patchingApi(overviewFixture());
  const env = environment(api);
  env.controller.mount(env.root, "security-patching");
  await flush();
  env.toggleCalm(PATCHING_FOLDS.recent, true);
  env.runTimers(60_000);
  await flush();
  assert.match(env.root.markup, /data-calm-fold="patching-recent" open/);
  env.toggleCalm(PATCHING_FOLDS.recent, false);
  env.runTimers(60_000);
  await flush();
  assert.doesNotMatch(env.root.markup, /data-calm-fold="patching-recent" open/);
  env.controller.unmount();
});

test("mobile nav order: Overview, Incidents, Patching, In Depth, then Logs and Settings", async () => {
  const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
  const mobile = html.slice(html.indexOf('class="mobile-nav'));
  const routes = [...mobile.matchAll(/class="workspace-security-only"[^>]*data-route="([^"]+)"/gu)].map((match) => match[1]);
  assert.deepEqual(routes.slice(0, 4), ["overview", "security-incidents", "security-patching", "in-depth"]);
  const desktop = html.slice(0, html.indexOf('class="mobile-nav'));
  assert.match(desktop, /data-route="security-patching"/);
});

test("opening the preview and starting a patch scroll back to the top", async () => {
  let scrolls = 0;
  const { api } = patchingApi(quietOverviewFixture({ waiting: overviewFixture().waiting.slice(0, 1) }), {
    "/api/v2/security/patch/preview": () => ({ ok: true, job: jobFixture(), view: previewFixture() }),
    "/api/v2/security/patch/confirm": () => ({ ok: true, job: jobFixture({ state: "confirmed", confirmedAt: now }) })
  });
  const env = environment(api, { scrollToTop: () => { scrolls += 1; } });
  env.controller.mount(env.root, "security-patching");
  await flush();
  env.click({ securityAction: "patch-preview", vmid: "110" });
  await flush();
  assert.equal(scrolls, 1);
  env.click({ securityAction: "patch-confirm", jobId: "dddddddddddd", hash: "a".repeat(64) });
  await flush();
  assert.equal(scrolls, 2);
  env.controller.unmount();
});

test("preview shows every engine warning: foreign packages, unknown containers, unreachable causes", () => {
  const html = preview({
    packages: { update: [{ pkg: "openssl", from: "1", to: "2", origin: "Debian" }], newInstall: [], remove: [], keptBack: [], foreign: ["docker-ce", "tailscale"] },
    noRestartContainersKnown: false,
    unreachableWarning: "Some things will be unreachable while it restarts.",
    unreachableBecause: ["Pi-hole: devices lose DNS", "helmsec, the engine itself"]
  });
  assert.match(html, /From outside Debian or Ubuntu: docker-ce, tailscale/);
  assert.match(html, /Unknown/);
  assert.match(html, /Couldn't tell which containers won't restart by themselves/);
  assert.match(html, /Pi-hole: devices lose DNS/);
  assert.match(html, /helmsec, the engine itself/);
  const known = preview({ noRestartContainersKnown: true });
  assert.doesNotMatch(known, /Couldn't tell which containers/);
  const missing = preview({ noRestartContainersKnown: null });
  assert.match(missing, /Couldn't tell which containers/);
});

test("a finished job line gives way to a newer patch started elsewhere, and clears once listed", async () => {
  let engine = quietOverviewFixture({ waiting: overviewFixture().waiting.slice(0, 1), recent: [] });
  const { api } = patchingApi(() => response(engine), {
    "/api/v2/security/patch/preview": () => ({ ok: true, job: jobFixture(), view: previewFixture() }),
    "/api/v2/security/patch/confirm": () => ({ ok: true, job: jobFixture({ state: "confirmed", confirmedAt: now }) }),
    "/api/v2/security/patch/job/dddddddddddd": () => ({ ok: true, job: jobFixture({ state: "done", outcome: "done", confirmedAt: now, endedAt: now }), running: null }),
    "/api/v2/security/patch/job/eeeeeeeeeeee": () => ({ ok: true, job: jobFixture({ id: "eeeeeeeeeeee", vmid: 152, machine: "opencloud", state: "snapshotting", confirmedAt: now }), running: null })
  });
  const env = environment(api);
  env.controller.mount(env.root, "security-patching");
  await flush();
  env.click({ securityAction: "patch-preview", vmid: "110" });
  await flush();
  env.click({ securityAction: "patch-confirm", jobId: "dddddddddddd", hash: "a".repeat(64) });
  await flush();
  env.runTimers(3000);
  await flush();
  assert.match(env.root.markup, /Patched/);
  // A second patch starts on the admin page.
  engine = { ...engine, running: { id: "eeeeeeeeeeee", vmid: 152, machine: "opencloud", state: "upgrading" } };
  env.runTimers(60_000);
  await flush();
  assert.match(env.root.markup, /opencloud/);
  assert.match(env.root.markup, /Updating|Taking snapshot/);
  assert.doesNotMatch(env.root.markup, /Patched/);
  env.controller.unmount();
});

test("a finished job line clears once the overview lists it", async () => {
  let engine = quietOverviewFixture({ recent: [] });
  const { api } = patchingApi(() => response(engine), {
    "/api/v2/security/patch/preview": () => ({ ok: true, job: jobFixture(), view: previewFixture() }),
    "/api/v2/security/patch/confirm": () => ({ ok: true, job: jobFixture({ state: "confirmed", confirmedAt: now }) }),
    "/api/v2/security/patch/job/": () => ({ ok: true, job: jobFixture({ state: "done", outcome: "done", confirmedAt: now, endedAt: now }), running: null })
  });
  const env = environment(api);
  env.controller.mount(env.root, "security-patching");
  await flush();
  env.click({ securityAction: "patch-preview", vmid: "110" });
  await flush();
  env.click({ securityAction: "patch-confirm", jobId: "dddddddddddd", hash: "a".repeat(64) });
  await flush();
  env.runTimers(3000);
  await flush();
  assert.match(env.root.markup, /data-calm-row="job"/);
  engine = { ...engine, recent: [{ id: "dddddddddddd", vmid: 110, machine: "jellyfin", outcome: "done", state: "done", createdAt: now, confirmedAt: now, endedAt: now, packageCount: 14, origin: "helmsman" }] };
  env.runTimers(60_000);
  await flush();
  assert.doesNotMatch(env.root.markup, /data-calm-row="job"/);
  env.controller.unmount();
});

test("while a preview is being made, that machine's row spins and says so, like the admin page", () => {
  const engine = quietOverviewFixture({ waiting: overviewFixture().waiting.slice(0, 2) });
  const html = page(engine, {}, { busy: "preview", busyVmid: 110 });
  const row = html.slice(html.indexOf("jellyfin"), html.indexOf("opencloud"));
  assert.match(row, /class="calm-spin"/);
  assert.match(row, /role="status"[^>]*>Asking norco what would change\. Usually 1–2 minutes\./);
  assert.doesNotMatch(row, /data-security-action="patch-preview"/);
  const other = html.slice(html.indexOf("opencloud"));
  assert.match(other, /data-security-action="patch-preview" data-vmid="152" disabled/);
  assert.doesNotMatch(page(engine), /calm-spin|Asking norco/);
});

test("a busy button turns into a spinner and a word, like the admin page", () => {
  const confirm = preview({}, { busy: "confirm" });
  assert.match(confirm, /data-security-action="patch-confirm"[^>]*><span class="calm-spin" aria-hidden="true"><\/span>Starting<\/button>/);
  assert.match(confirm, /data-security-action="patch-cancel"[^>]*disabled[^>]*>Cancel preview<\/button>/);
  const cancel = preview({}, { busy: "cancel" });
  assert.match(cancel, /data-security-action="patch-cancel"[^>]*><span class="calm-spin" aria-hidden="true"><\/span>Cancelling<\/button>/);
  assert.match(cancel, /data-security-action="patch-confirm"[^>]*>Patch now<\/button>/);
  const again = preview({ expiresAt: now - 1000 }, { busy: "preview" });
  assert.match(again, /data-security-action="patch-preview"[^>]*><span class="calm-spin" aria-hidden="true"><\/span>Making the preview<\/button>/);
  const stopping = page(quietOverviewFixture(), {}, { busy: "stop", confirmStop: true });
  assert.match(stopping, /data-security-action="patch-stop"[^>]*><span class="calm-spin" aria-hidden="true"><\/span>Stopping<\/button>/);
});

test("a running patch shows the admin page's five-part bar and steps, the current one spinning", () => {
  const job = {
    job: jobFixture({ state: "rebooting", confirmedAt: now - 300_000 }),
    running: { id: "dddddddddddd", vmid: 110, machine: "jellyfin", state: "rebooting", steps: [
      { state: "snapshotting", at: now - 300_000 }, { state: "upgrading", at: now - 240_000 }, { state: "rebooting", at: now - 60_000 }
    ] },
    error: null
  };
  const html = page(quietOverviewFixture(), {}, { job });
  const bar = html.match(/<div class="calm-bar" aria-hidden="true">([\s\S]*?)<\/div>/);
  assert.ok(bar, "the five-part bar is shown");
  assert.deepEqual([...bar[1].matchAll(/calm-seg is-(\w+)/g)].map((m) => m[1]), ["done", "done", "now", "todo", "todo"]);
  assert.match(html, /role="status"[^>]*>Step 3 of 5: restart</);
  const steps = [...html.matchAll(/<li class="calm-progress__step is-(\w+)">/g)].map((m) => m[1]);
  assert.deepEqual(steps, ["done", "done", "now", "todo", "todo"]);
  assert.match(html, /<li class="calm-progress__step is-now"><span class="calm-progress__mark" aria-hidden="true"><\/span><span>Restart<\/span>/);
  assert.equal(count(html, ">Done "), 2, "finished steps say when they finished");
});

test("the health check counts down, and norco's own patch is one line", () => {
  const verifying = { job: jobFixture({ state: "verifying" }), running: { id: "dddddddddddd", vmid: 110, machine: "jellyfin", state: "verifying", healthLeftMs: 125_000, steps: [] }, error: null };
  assert.match(page(quietOverviewFixture(), {}, { job: verifying }), /2:05 left/);
  const norco = { job: jobFixture({ state: "handed_to_norco" }), running: { id: "dddddddddddd", vmid: 100, machine: "norco", state: "handed_to_norco" }, error: null };
  const html = page(quietOverviewFixture(), {}, { job: norco });
  assert.match(html, /norco is patching it\./);
  assert.doesNotMatch(html, /calm-bar/);
});

test("a finished patch shows no bar", () => {
  const done = { job: jobFixture({ state: "done", outcome: "success" }), running: null, error: null };
  assert.doesNotMatch(page(quietOverviewFixture(), {}, { job: done }), /calm-bar|calm-progress/);
});

test("the spinners hold still with Reduce Motion on, like the admin page", async () => {
  const css = await readFile(new URL("../src/ui/security.css", import.meta.url), "utf8");
  assert.match(css, /\.calm-spin\s*\{[^}]*animation:\s*calm-spin/);
  assert.match(css, /@keyframes calm-spin/);
  const reduced = css.slice(css.lastIndexOf("@media (prefers-reduced-motion: reduce)"));
  assert.match(reduced, /\.calm-spin/);
  assert.match(reduced, /\.calm-progress__step\.is-now \.calm-progress__mark/);
  assert.match(reduced, /animation:\s*none/);
});

test("tapping Preview spins that machine's row until the preview arrives", async () => {
  let release;
  const { api } = patchingApi(quietOverviewFixture({ waiting: overviewFixture().waiting.slice(0, 2) }), {
    "/api/v2/security/patch/preview": () => new Promise((resolve) => { release = () => resolve({ ok: true, job: jobFixture(), view: previewFixture() }); })
  });
  const env = environment(api);
  env.controller.mount(env.root, "security-patching");
  await flush();
  env.click({ securityAction: "patch-preview", vmid: "110" });
  await flush();
  const row = env.root.markup.slice(env.root.markup.indexOf("jellyfin"), env.root.markup.indexOf("opencloud"));
  assert.match(row, /calm-spin/);
  assert.match(row, /Asking norco what would change/);
  release();
  await flush();
  assert.doesNotMatch(env.root.markup, /Asking norco/);
  assert.match(env.root.markup, /patch-preview-title/);
  env.controller.unmount();
});

test("following a running patch shows its steps with the current one spinning", async () => {
  const { api } = patchingApi(quietOverviewFixture(), {
    "/api/v2/security/patch/preview": () => ({ ok: true, job: jobFixture(), view: previewFixture() }),
    "/api/v2/security/patch/confirm": () => ({ ok: true, job: jobFixture({ state: "confirmed", confirmedAt: now }) }),
    "/api/v2/security/patch/job/": () => ({ ok: true, job: jobFixture({ state: "verifying", confirmedAt: now }), running: { id: "dddddddddddd", vmid: 110, machine: "jellyfin", state: "verifying", healthLeftMs: 90_000, steps: [{ state: "snapshotting", at: now - 60_000 }] } })
  });
  const env = environment(api);
  env.controller.mount(env.root, "security-patching");
  await flush();
  env.click({ securityAction: "patch-preview", vmid: "110" });
  await flush();
  env.click({ securityAction: "patch-confirm", jobId: "dddddddddddd", hash: "a".repeat(64) });
  await flush();
  env.runTimers(3000);
  await flush();
  assert.match(env.root.markup, /calm-progress__step is-now/);
  assert.match(env.root.markup, /Step 4 of 5: health check/);
  assert.match(env.root.markup, /1:30 left/);
  env.controller.unmount();
});

test("a job that has reached done but has no outcome yet sits on the last step, not the first", () => {
  const job = { job: jobFixture({ state: "done", confirmedAt: now - 600_000 }), running: { id: "dddddddddddd", vmid: 110, machine: "jellyfin", state: "done", steps: [
    { state: "snapshotting", at: now - 600_000 }, { state: "upgrading", at: now - 540_000 }, { state: "rebooting", at: now - 300_000 }, { state: "verifying", at: now - 240_000 }
  ] }, error: null };
  const html = page(quietOverviewFixture(), {}, { job });
  const bar = html.match(/<div class="calm-bar" aria-hidden="true">([\s\S]*?)<\/div>/);
  assert.deepEqual([...bar[1].matchAll(/calm-seg is-(\w+)/g)].map((m) => m[1]), ["done", "done", "done", "done", "now"]);
  assert.match(html, /Step 5 of 5: done, or rolled back/);
});
