import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createSecurityController,
  renderSecurityInDepth,
  renderSecurityItemDetail,
  renderSecurityOverview,
  securityClock
} from "../src/ui/security.js";
import { createSecurityCache } from "../server/security-cache.mjs";

// Render tests for the Security workspace. The view models are the browser
// API's own responses: { available, reason, fetchedAt, lastGoodAt, engine }
// plus `marks` and `alerts` beside the plan.

const NOW = Date.parse("2026-11-30T15:00:00.000Z");
const MINUTE = 60_000;
const ID = (n) => n.toString(16).padStart(16, "0");
// The server sends fetchedAt and lastGoodAt as ISO strings (security-cache.mjs).
const ISO = (milliseconds) => new Date(milliseconds).toISOString();

function item(n, overrides = {}) {
  return {
    id: ID(n),
    kind: "packages",
    tier: 1,
    effort: "quick",
    target: { assetKey: `asset-${n}`, assetName: `machine-${n}`, container: null, imageRef: null, digest: null, hostname: null, checkId: null },
    action: "update system packages",
    why: "attackers are using this",
    counts: { findings: 12, flaws: 9, packages: 4, kev: 1, kevUnknown: 0, likely: 2, fixUnknown: 0 },
    kevCves: ["CVE-2026-0001"],
    evidenceAt: NOW - 10 * MINUTE,
    state: "open",
    stateReason: null,
    ...overrides
  };
}

function plan(overrides = {}, responseOverrides = {}) {
  const items = overrides.items ?? [
    item(1, { target: { ...item(1).target, assetName: "caddy" } }),
    item(2, { tier: 2, effort: "work", action: "raise the pinned version", target: { ...item(2).target, assetName: "authentik" } }),
    item(3, { tier: 3, action: "routine package updates", target: { ...item(3).target, assetName: "quiet-box" } }),
    item(4, { tier: 3, action: "routine package updates", target: { ...item(4).target, assetName: "other-box" } })
  ];
  return {
    available: true,
    reason: null,
    fetchedAt: ISO(NOW - MINUTE),
    lastGoodAt: ISO(NOW - MINUTE),
    engine: {
      computedAt: NOW - 4 * MINUTE,
      stale: false,
      posture: { state: "incomplete", confirmed: null, pessimistic: null, incompleteReasons: ["11 of 33 machines have no current vulnerability scan", "second reason"] },
      counts: { "fix-now": 1, "this-week": 1, routine: 2, waiting: 1 },
      byEffort: { quick: 3, work: 1 },
      items,
      waiting: [{ id: ID(9), target: { assetKey: "asset-9", assetName: "jellyfin", container: "jellyfin" }, counts: { findings: 5, flaws: 5, packages: 2, kev: 0, kevUnknown: 0, likely: 0, fixUnknown: 0 }, kevCves: [] }],
      sinceLastWeek: { new: [items[0]], escalated: [], resolved: [item(7, { resolution: "fixed", target: { ...item(7).target, assetName: "gone-box" } })] },
      meta: { sources: { findingsStale: false, kevStale: false, epssStale: false, exposureStatus: "ok" } },
      ...overrides
    },
    marks: {},
    alerts: { off: false },
    ...responseOverrides
  };
}

const holds = (items = []) => ({ available: true, reason: null, fetchedAt: ISO(NOW), lastGoodAt: ISO(NOW), engine: { items } });

test("overview shows the count line and tiers 1–2 in full, routine collapsed", () => {
  const html = renderSecurityOverview({ plan: plan(), holds: holds(), now: NOW });
  assert.match(html, /engine data 4 min ago/u);
  assert.match(html, /1 to fix now · 1 this week · 2 routine updates/u);
  assert.match(html, /Posture: incomplete\. 11 of 33 machines have no current vulnerability scan/u);
  assert.doesNotMatch(html, /second reason/u, "only the first incomplete reason is shown on the overview");
  const doNext = html.slice(html.indexOf("data-security-section=\"do-next\""), html.indexOf("data-security-section=\"routine\""));
  assert.match(doNext, /caddy/u);
  assert.match(doNext, /update system packages/u);
  assert.match(doNext, /authentik/u);
  assert.match(doNext, /raise the pinned version/u);
  assert.match(doNext, /Quick/u);
  assert.match(doNext, /Takes work/u);
  assert.match(doNext, /Fix now/u);
  assert.match(doNext, /This week/u);
  assert.match(doNext, /attackers are using this/u);
  assert.match(doNext, /1 exploited/u);
  assert.doesNotMatch(doNext, /quiet-box/u, "routine items are not in Do next");
  assert.match(html, /<details class="[^"]*"[^>]*data-security-section="routine"(?![^>]*\bopen\b)[^>]*>\s*<summary[^>]*>(?:<[^>]+>)*Routine updates \(2\)/u);
  assert.match(html, /Done, waiting for a scan \(0\)/u);
  assert.match(html, /<details class="[^"]*"[^>]*data-security-section="waiting"(?![^>]*\bopen\b)[^>]*>\s*<summary[^>]*>(?:<[^>]+>)*Waiting on a fix \(1\)/u);
  assert.match(html, /1 new · 0 got worse · 1 resolved/u);
  // Hidden, but counted: 24 findings in routine (12 + 12) and 5 waiting.
  assert.match(html, /24 findings in Routine updates and 5 in Waiting on a fix/u);
  // Order of the page.
  const order = ["engine data", "1 to fix now", "Posture:", "data-security-section=\"do-next\"", "Routine updates (", "Done, waiting for a scan (", "Waiting on a fix (", "Since last week", "findings in Routine updates"]
    .map((marker) => html.indexOf(marker));
  assert.ok(order.every((index) => index >= 0), `every overview part is present: ${order}`);
  assert.deepEqual([...order].sort((left, right) => left - right), order, "overview parts follow the brief's order");
  assert.doesNotMatch(html, /Alerts are off/u);
  assert.doesNotMatch(html, /not reporting since/u);
});

test("an unverified item says so, and a scored posture shows both numbers", () => {
  const html = renderSecurityOverview({
    plan: plan({
      items: [item(1, { state: "unverified", stateReason: "the image could not be scanned" })],
      posture: { state: "scored", confirmed: 82, pessimistic: 74, incompleteReasons: [] }
    }),
    holds: holds(),
    now: NOW
  });
  assert.match(html, /Posture: scored 82 \(worst case 74\)/u);
  assert.match(html, /Unverified: the image could not be scanned/u);
});

test("never-computed plan shows the not-nothing-to-do message, never 'all clear'", () => {
  const html = renderSecurityOverview({
    plan: plan({ computedAt: null, stale: true, counts: null, byEffort: null, items: null, waiting: null, sinceLastWeek: null, meta: null }),
    holds: holds(),
    now: NOW
  });
  assert.match(html, /The engine hasn(?:'|&#039;)t built a plan yet\. This is not (?:'|&#039;)nothing to do(?:'|&#039;)\./u);
  assert.doesNotMatch(html, /all clear|Nothing to fix|to fix now|Routine updates|Waiting on a fix/iu);
});

test("stale or unavailable engine shows the banner with the last good time", () => {
  const stale = renderSecurityOverview({ plan: plan({ stale: true, computedAt: NOW - 3 * 60 * MINUTE }), holds: holds(), now: NOW });
  assert.match(stale, /Security engine not reporting since [^<]*\d{1,2}:\d{2}[^<]*\. Everything below may be out of date\./u);
  assert.match(stale, /role="status"/u);

  const down = renderSecurityOverview({
    plan: plan({}, { available: false, reason: "UNREACHABLE", fetchedAt: ISO(NOW - 50 * MINUTE), lastGoodAt: ISO(NOW - 50 * MINUTE) }),
    holds: holds(),
    now: NOW
  });
  assert.match(down, /Security engine not reporting since [^<]*\d{1,2}:\d{2}[^<]*\. Everything below may be out of date\./u);
  assert.ok(down.includes(`not reporting since ${securityClock(NOW - 50 * MINUTE, NOW)}.`), "the banner names the last good time");
  assert.doesNotMatch(down, /no earlier data/u);
  assert.match(down, /1 to fix now/u, "the last good plan is still shown under the banner");

  const nothing = renderSecurityOverview({
    plan: { available: false, reason: "UNREACHABLE", fetchedAt: null, lastGoodAt: null, engine: null, marks: null, alerts: { off: true, reason: "UNAVAILABLE" } },
    holds: null,
    now: NOW
  });
  assert.match(nothing, /Security engine not reporting/u);
  assert.doesNotMatch(nothing, /to fix now|all clear/iu);
});

test("a response shaped by the real last-good cache shows the outage banner with the last good time", async () => {
  let clock = NOW - 50 * MINUTE;
  const cache = createSecurityCache({ ttlMs: 60_000, now: () => clock });
  const engine = plan().engine;
  const good = await cache.get("security:1:plan:/api/v1/plan", async () => engine, { pinned: true });
  assert.equal(typeof good.lastGoodAt, "string", "the cache sends ISO strings");
  clock = NOW;
  const down = await cache.get("security:1:plan:/api/v1/plan", async () => {
    throw Object.assign(new Error("connect ECONNREFUSED"), { code: "UNREACHABLE" });
  }, { pinned: true });
  assert.equal(down.available, false);
  assert.ok(down.engine);
  // As control-plane.mjs sends it: the cache result plus marks and alerts.
  const html = renderSecurityOverview({ plan: { ...down, marks: {}, alerts: { off: false } }, holds: holds(), now: NOW });
  assert.ok(html.includes(`Security engine not reporting since ${securityClock(NOW - 50 * MINUTE, NOW)}. Everything below may be out of date.`), html.slice(0, 600));
  assert.doesNotMatch(html, /no earlier data/u);

  const section = await (async () => {
    const sectionCache = createSecurityCache({ ttlMs: 60_000, now: () => clock });
    clock = NOW - 50 * MINUTE;
    await sectionCache.get("security:1:assets:/api/v1/assets", async () => ({ items: [], total: 0 }));
    clock = NOW;
    return sectionCache.get("security:1:assets:/api/v1/assets", async () => { throw Object.assign(new Error("down"), { code: "UNREACHABLE" }); });
  })();
  const inDepth = renderSecurityInDepth({ plan: { ...down, marks: {}, alerts: { off: false } }, holds: holds(), sections: { machines: section }, now: NOW }, "machines");
  assert.ok(inDepth.includes(`not reporting since ${securityClock(NOW - 50 * MINUTE, NOW)}.`));
  assert.doesNotMatch(inDepth, /no earlier data/u);
});

test("NOT_CONFIGURED shows a connect card, not the outage banner", () => {
  const html = renderSecurityOverview({
    plan: { available: false, reason: "NOT_CONFIGURED", fetchedAt: null, lastGoodAt: null, engine: null, marks: {}, alerts: { off: true, reason: "UNAVAILABLE" } },
    holds: null,
    now: NOW
  });
  assert.match(html, /Connect the security engine/u);
  assert.match(html, /data-action="switch-workspace" data-workspace="infrastructure" data-workspace-route="connectors"/u);
  assert.doesNotMatch(html, /not reporting/u);
});

test("alerts off is noted in the header", () => {
  const html = renderSecurityOverview({ plan: plan({}, { alerts: { off: true, reason: "NO_NOTIFY" } }), holds: holds(), now: NOW });
  assert.match(html, /Alerts are off \(no Home Assistant notify set up\)/u);
  assert.doesNotMatch(html, /Alerts are unavailable/u);
});

test("alerts that are unavailable say so, not that Home Assistant is missing", () => {
  for (const alerts of [{ off: true, reason: "UNAVAILABLE" }, { off: true }]) {
    const html = renderSecurityOverview({ plan: plan({}, { alerts }), holds: holds(), now: NOW });
    assert.match(html, /Alerts are unavailable right now/u);
    assert.doesNotMatch(html, /Home Assistant/u);
  }
  assert.doesNotMatch(renderSecurityOverview({ plan: plan(), holds: holds(), now: NOW }), /Alerts are/u);
});

test("unknown counts render as 'unknown', not 0", () => {
  const unknownCounts = { findings: null, flaws: null, packages: null, kev: null, kevUnknown: null, likely: null, fixUnknown: null };
  const html = renderSecurityOverview({
    plan: plan({
      counts: { "fix-now": null, "this-week": 2, routine: null, waiting: null },
      items: [item(1, { counts: unknownCounts }), item(3, { tier: 3, counts: unknownCounts })],
      waiting: [{ id: ID(9), target: { assetName: null }, counts: unknownCounts, kevCves: null }],
      posture: null
    }),
    holds: { available: false, reason: "UNREACHABLE", fetchedAt: null, lastGoodAt: null, engine: null },
    now: NOW
  });
  assert.match(html, /unknown to fix now · 2 this week · unknown routine updates/u);
  assert.match(html, /exploited: unknown/u);
  assert.match(html, /Posture: unknown/u);
  assert.match(html, /unknown findings in Routine updates and unknown in Waiting on a fix/u);
  assert.match(html, /excluded or accepted: unknown/iu);
  assert.doesNotMatch(html, /\b0 exploited\b/u);

  const inDepth = renderSecurityInDepth({
    plan: plan(),
    sections: {
      machines: { available: true, engine: { items: [{ assetKey: "a", name: "box", class: null, counts: null }], page: 1, pageSize: 200, total: 1 } }
    },
    now: NOW
  }, "machines");
  assert.match(inDepth, /box/u);
  assert.match(inDepth, /unknown/u);
  assert.doesNotMatch(inDepth, /0 issues/u);
});

test("mark states render their messages", () => {
  const items = [
    item(1, { target: { ...item(1).target, assetName: "waiting-box" } }),
    item(2, { target: { ...item(2).target, assetName: "contradicted-box" } }),
    item(3, { target: { ...item(3).target, assetName: "upstream-box" }, kind: "image-pull" }),
    item(4, { target: { ...item(4).target, assetName: "lapsed-box" } })
  ];
  const marks = {
    [ID(1)]: { state: "waiting", markedAt: "2026-11-30T14:00:00.000Z", message: "Done, waiting for a scan to confirm" },
    [ID(2)]: { state: "contradicted", markedAt: "2026-11-29T14:00:00.000Z", message: "Still present after you marked it done" },
    [ID(3)]: { state: "updated-upstream", markedAt: "2026-11-29T14:00:00.000Z", message: "Updated; waiting on the image maker" },
    [ID(4)]: { state: "lapsed", markedAt: "2026-11-27T14:00:00.000Z", message: "No scan confirmed this" },
    [ID(7)]: { state: "confirmed", markedAt: "2026-11-29T14:00:00.000Z", message: "Confirmed fixed" }
  };
  const html = renderSecurityOverview({ plan: plan({ items }, { marks }), holds: holds(), now: NOW });
  assert.match(html, /Done, waiting for a scan to confirm/u);
  assert.match(html, /Still present after you marked it done/u);
  assert.match(html, /Updated; waiting on the image maker/u);
  assert.match(html, /No scan confirmed this/u);
  assert.match(html, /Confirmed fixed/u);
  assert.match(html, /Done, waiting for a scan \(2\)/u, "waiting and updated-upstream items wait for a scan");
  const doNext = html.slice(html.indexOf("data-security-section=\"do-next\""), html.indexOf("data-security-section=\"routine\""));
  assert.match(doNext, /contradicted-box/u);
  assert.match(doNext, /lapsed-box/u);
  assert.doesNotMatch(doNext, /waiting-box/u);
  // Marked items still count: the count line is the engine's.
  assert.match(html, /1 to fix now/u);

  const detail = renderSecurityItemDetail({ item: items[0], mark: marks[ID(1)], marksAvailable: true, detail: null, page: 1, now: NOW });
  assert.match(detail, /Done, waiting for a scan to confirm/u);
  assert.match(detail, /data-security-action="unmark"/u);
  assert.match(detail, />Undo</u);
  const unmarked = renderSecurityItemDetail({ item: items[1], mark: null, marksAvailable: true, detail: null, page: 1, now: NOW });
  assert.match(unmarked, /data-security-action="mark-done"/u);
  assert.match(unmarked, /Mark done/u);
});

test("marks:null says the done marks can't be shown instead of showing items as unmarked", () => {
  const html = renderSecurityOverview({ plan: plan({}, { marks: null }), holds: holds(), now: NOW });
  assert.match(html, /Can(?:'|&#039;)t show your done marks right now/u);
  assert.doesNotMatch(html, /Done, waiting for a scan \(0\)/u);
  const detail = renderSecurityItemDetail({ item: item(1), mark: null, marksAvailable: false, detail: null, page: 1, now: NOW });
  assert.match(detail, /Can(?:'|&#039;)t show your done marks right now/u);
  assert.doesNotMatch(detail, /data-security-action="mark-done"/u);
});

test("item detail lists why, KEV CVEs and findings paged 20 per page", () => {
  const findings = Array.from({ length: 20 }, (_, index) => ({
    cve: `CVE-2026-${String(index + 100).padStart(4, "0")}`,
    pkg: { name: "openssl", version: "3.0.1" },
    severity: "high",
    fixState: "fix-available-not-applied",
    fixedVersion: "3.0.2",
    kev: index === 0 ? true : index === 1 ? null : false,
    container: null,
    assetName: "caddy"
  }));
  const html = renderSecurityItemDetail({
    item: item(1, { kevCves: ["CVE-2026-0001", "CVE-2026-0002"] }),
    mark: null,
    marksAvailable: true,
    detail: { available: true, engine: { item: item(1), findings: { items: findings, page: 2, pageSize: 20, total: 45 } } },
    page: 2,
    now: NOW
  });
  assert.match(html, /attackers are using this/u);
  assert.match(html, /CVE-2026-0001/u);
  assert.match(html, /CVE-2026-0002/u);
  assert.match(html, /CVE-2026-0100/u);
  assert.match(html, /Page 2 of 3/u);
  assert.match(html, /data-security-action="findings-page" data-security-page="1"/u);
  assert.match(html, /data-security-action="findings-page" data-security-page="3"/u);
  assert.match(html, /fixed in 3\.0\.2/u);
});

test("in depth sections render, holds are read-only with the admin note", () => {
  const view = {
    plan: plan(),
    holds: holds([
      { id: 1, kind: "exclusion", assetKey: "a", assetName: "biz-site", checkId: "public_route", product: null, version: null, reason: "public on purpose", expiresAt: null, expired: false, expiringSoon: false },
      { id: 2, kind: "acceptance", assetKey: "b", assetName: "jellyfin", checkId: null, product: null, version: null, reason: "no fix yet", expiresAt: NOW + 3 * 86_400_000, expired: false, expiringSoon: true }
    ]),
    sections: {
      routes: { available: true, engine: { configured: true, status: "ok", services: [{ hostname: "jf.example.com", path: null, paths: [{ entry: "forward", reachable: true, gate: "none" }], gate: "none", upstream: "10.0.0.5:8096", assetName: "jellyfin", exposure: "internet", listening: true }], problems: [] } },
      images: { available: true, engine: { configured: true, collection: { status: "ok" }, db: { built: "2026-11-30", status: "ok", stale: false }, hosts: [{ assetName: "docker-host", listing: "ok", images: [{ container: "sonarr", imageRef: "lscr.io/sonarr:latest", status: "failed", reason: "pull denied", counts: null }] }] } },
      unknowns: { available: true, engine: { items: [{ assetName: "nas", checkId: "pending_reboot", reason: "agent offline" }], page: 1, pageSize: 200, total: 1 } }
    },
    now: NOW
  };
  const holdsHtml = renderSecurityInDepth(view, "holds");
  assert.match(holdsHtml, /Edit these in the engine(?:'|&#039;)s admin page for now/u);
  assert.match(holdsHtml, /public on purpose/u);
  assert.doesNotMatch(holdsHtml, /<button[^>]*data-security-action="(?:edit|delete)/u);
  const routes = renderSecurityInDepth(view, "routes");
  assert.ok(routes.includes("jf.example.com"));
  assert.match(routes, /jellyfin/u);
  const images = renderSecurityInDepth(view, "images");
  assert.match(images, /sonarr/u);
  assert.match(images, /pull denied/u);
  const unknowns = renderSecurityInDepth(view, "unknowns");
  assert.match(unknowns, /agent offline/u);
  assert.match(unknowns, /pending reboot/u);
  const noMap = renderSecurityInDepth({ ...view, sections: { routes: { available: true, engine: { configured: true, status: "stale", services: null, problems: null } } } }, "routes");
  assert.match(noMap, /not (?:'|&#039;)nothing is exposed(?:'|&#039;)/u);
});

test("all engine text is escaped", () => {
  const hostile = "<img src=x onerror=alert(1)>";
  const html = renderSecurityOverview({
    plan: plan({
      items: [item(1, { action: hostile, why: hostile, stateReason: hostile, state: "unverified", target: { ...item(1).target, assetName: hostile, container: hostile } })],
      waiting: [{ id: ID(9), target: { assetName: hostile }, counts: item(1).counts, kevCves: [hostile] }],
      posture: { state: "incomplete", incompleteReasons: [hostile] },
      sinceLastWeek: { new: [item(1, { action: hostile, target: { assetName: hostile } })], escalated: [], resolved: [item(2, { resolution: hostile, target: { assetName: hostile } })] }
    }, { marks: { [ID(1)]: { state: "other", markedAt: "2026-11-30T14:00:00.000Z", message: hostile } } }),
    holds: holds([{ id: 1, kind: "acceptance", assetName: hostile, reason: hostile, expiresAt: NOW + 86_400_000, expired: false, expiringSoon: true }]),
    now: NOW
  });
  assert.doesNotMatch(html, /<img/u);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/u);

  const detail = renderSecurityItemDetail({
    item: item(1, { why: hostile, kevCves: [hostile] }),
    mark: null,
    marksAvailable: true,
    detail: { available: true, engine: { item: item(1), findings: { items: [{ cve: hostile, pkg: { name: hostile, version: hostile }, severity: hostile, fixState: hostile, fixedVersion: null, kev: null, container: hostile }], page: 1, pageSize: 20, total: 1 } } },
    page: 1,
    now: NOW
  });
  assert.doesNotMatch(detail, /<img/u);

  const sections = {
    machines: { available: true, engine: { items: [{ assetKey: hostile, name: hostile, class: hostile, counts: { ok: 1, issue: 0, unknown: 0, not_applicable: 0, excluded: 0 } }], page: 1, pageSize: 200, total: 1 } },
    routes: { available: true, engine: { configured: true, status: "ok", services: [{ hostname: hostile, path: hostile, paths: [{ entry: hostile, reachable: true, gate: hostile }], gate: hostile, upstream: hostile, assetName: hostile, exposure: hostile, listening: true }], problems: [{ kind: hostile, hostname: hostile, reason: hostile }] } },
    images: { available: true, engine: { configured: true, db: { built: hostile, status: hostile }, hosts: [{ assetName: hostile, listing: hostile, images: [{ container: hostile, imageRef: hostile, status: hostile, reason: hostile, counts: null }] }] } },
    unknowns: { available: true, engine: { items: [{ assetName: hostile, checkId: hostile, reason: hostile }], total: 1 } }
  };
  for (const section of ["machines", "routes", "images", "unknowns", "holds"]) {
    const markup = renderSecurityInDepth({ plan: plan(), holds: holds([{ id: 1, kind: hostile, assetName: hostile, checkId: hostile, reason: hostile }]), sections, now: NOW }, section);
    assert.doesNotMatch(markup, /<img/u, `${section} escapes engine text`);
  }
});

// ------------------------------------------------------------ controller --

const flush = async (times = 6) => {
  for (let index = 0; index < times; index += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

function fakeEnvironment({ api, visibilityState = "visible", clipboard } = {}) {
  const listeners = new Map();
  const timers = new Map();
  let nextTimer = 1;
  const toasts = [];
  const document = {
    visibilityState,
    activeElement: null,
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(listener);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    querySelector: (selector) => (selector === "[data-security-modal]" ? modal.element : null)
  };
  // The open modal, if any: openModal puts the dialog in, closeModal takes it out.
  const modal = { element: null, opened: 0 };
  const root = { markup: "", contains: () => true };
  const controller = createSecurityController({
    setMarkup: (element, markup) => {
      element.markup = markup;
      // As browsers do: parsing `<details open>` fires a toggle event for it
      // on every repaint, queued after the markup is set.
      if (element !== root) return;
      for (const [, section] of markup.matchAll(/<details[^>]*data-security-section="([^"]+)"[^>]*\sopen[\s>]/gu)) {
        setTimeout(() => dispatch("toggle", { open: true, dataset: { securitySection: section } }), 0);
      }
    },
    toast: (message, tone) => toasts.push({ message, tone }),
    api,
    openModal: (markup) => {
      modal.opened += 1;
      modal.element = { markup, contains: () => false, querySelector: () => null };
    },
    now: () => NOW,
    document,
    clipboard,
    setInterval: (callback, ms) => {
      const handle = nextTimer++;
      timers.set(handle, { callback, ms });
      return handle;
    },
    clearInterval: (handle) => timers.delete(handle)
  });
  const dispatch = (type, target) => {
    for (const listener of [...(listeners.get(type) || [])]) listener({ type, target });
  };
  const click = (dataset) => {
    const target = { dataset };
    target.closest = (selector) => (selector === "[data-security-action]" ? target : null);
    dispatch("click", target);
  };
  // A fold the owner opens or closes, as the browser's toggle event reports it.
  const toggle = (section, open) => dispatch("toggle", { open, dataset: { securitySection: section } });
  return { controller, document, root, timers, toasts, listeners, dispatch, click, toggle, modal };
}

function apiError(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

function routingApi(handlers) {
  const calls = [];
  const api = async (path, options = {}) => {
    const method = options.method || "GET";
    calls.push({ path, method, body: options.body });
    for (const [match, handler] of handlers) {
      if (match(path, method)) return handler(path, options);
    }
    return { available: true, reason: null, fetchedAt: ISO(NOW), lastGoodAt: ISO(NOW), engine: { items: [] } };
  };
  return { api, calls };
}

const isPlan = (path, method) => method === "GET" && path === "/api/v2/security/plan";
const isPost = (path, method) => method === "POST" && path === "/api/v2/security/marks";

for (const [code, status, expected] of [
  ["SECURITY_ITEM_CHANGED", 409, /changed since you loaded it/u],
  ["SECURITY_ITEM_NOT_CURRENT", 409, /changed since you loaded it/u],
  ["SECURITY_MARK_LIMIT", 409, /too many done marks open; clear some first/u],
  ["SECURITY_NOT_CONFIGURED", 409, /^No security engine is connected\.$/u],
  ["SECURITY_MARKS_UNAVAILABLE", 503, /^Marking items done is temporarily unavailable\.$/u],
  ["SECURITY_PLAN_UNAVAILABLE", 409, /^The security engine isn(?:'|’)t reporting right now; try again when it is\.$/u]
]) {
  test(`a mark refused with ${code} tells the owner what really happened`, async () => {
    const serverMessages = {
      SECURITY_ITEM_CHANGED: "That item has been scanned again since you loaded it.",
      SECURITY_ITEM_NOT_CURRENT: "That item is no longer in the plan.",
      SECURITY_MARK_LIMIT: "Too many marks.",
      SECURITY_NOT_CONFIGURED: "No security engine is connected.",
      SECURITY_MARKS_UNAVAILABLE: "Marking items done is temporarily unavailable.",
      SECURITY_PLAN_UNAVAILABLE: "The security plan is not available right now."
    };
    const { api, calls } = routingApi([
      [isPlan, () => plan()],
      [isPost, () => { throw apiError(status, code, serverMessages[code]); }]
    ]);
    const environment = fakeEnvironment({ api });
    environment.controller.mount(environment.root, "overview");
    await flush();
    const plansBefore = calls.filter(({ path, method }) => isPlan(path, method)).length;
    environment.click({ securityAction: "mark-done", securityItem: ID(1) });
    await flush();
    const toast = environment.toasts.at(-1);
    assert.match(toast.message, expected);
    assert.equal(toast.tone, "danger");
    if (code !== "SECURITY_ITEM_CHANGED" && code !== "SECURITY_ITEM_NOT_CURRENT") {
      assert.doesNotMatch(toast.message, /changed since you loaded it/u);
    }
    assert.ok(calls.filter(({ path, method }) => isPlan(path, method)).length > plansBefore, "the plan is read again after any mark attempt");
    environment.controller.unmount();
  });
}

test("after marking done, a plan read already in flight can't hide the new mark", async () => {
  let releaseOld;
  let planReads = 0;
  const marked = { [ID(1)]: { state: "waiting", markedAt: "2026-11-30T14:59:00.000Z", message: "Done, waiting for a scan to confirm" } };
  const { api, calls } = routingApi([
    [isPlan, () => {
      planReads += 1;
      if (planReads === 1) return plan();
      if (planReads === 2) return new Promise((resolve) => { releaseOld = () => resolve(plan()); });
      return plan({}, { marks: marked });
    }],
    [isPost, () => ({ itemId: ID(1) })]
  ]);
  const environment = fakeEnvironment({ api });
  environment.controller.mount(environment.root, "overview");
  await flush();
  // A poll starts and is still waiting when the owner taps Mark done.
  [...environment.timers.values()][0].callback();
  await flush();
  assert.equal(planReads, 2);
  environment.click({ securityAction: "mark-done", securityItem: ID(1) });
  await flush();
  assert.ok(calls.some(({ path, method }) => isPost(path, method)), "the mark was posted");
  assert.equal(planReads, 2, "the new read waits for the one in flight");
  releaseOld();
  await flush();
  assert.equal(planReads, 3, "a fresh read follows the one that started before the mark");
  const postIndex = calls.findIndex(({ path, method }) => isPost(path, method));
  const lastPlanIndex = calls.findLastIndex(({ path, method }) => isPlan(path, method));
  assert.ok(lastPlanIndex > postIndex, "the last plan read starts after the mark was saved");
  assert.match(environment.root.markup, /Done, waiting for a scan to confirm/u);
  assert.match(environment.root.markup, /Done, waiting for a scan \(1\)/u);
  environment.controller.unmount();
});

test("the plan poll runs only while mounted and visible, with one timer across re-mounts", async () => {
  const { api, calls } = routingApi([[isPlan, () => plan()]]);
  const environment = fakeEnvironment({ api });
  environment.controller.mount(environment.root, "overview");
  await flush();
  assert.equal(environment.timers.size, 1, "one poll timer while mounted");
  assert.equal([...environment.timers.values()][0].ms, 60_000);

  // A repaint replaces the page element and the route changes: still one timer.
  const replacement = { markup: "" };
  environment.controller.mount(replacement, "overview");
  environment.controller.mount(replacement, "in-depth");
  await flush();
  assert.equal(environment.timers.size, 1, "re-mounting never adds a second timer");
  assert.equal(environment.listeners.get("click").size, 1, "one click listener across re-mounts");

  // Tab hidden: the timer stops; visible again: it restarts and refreshes.
  environment.document.visibilityState = "hidden";
  environment.dispatch("visibilitychange", environment.document);
  assert.equal(environment.timers.size, 0, "no poll while the tab is hidden");
  const readsWhileHidden = calls.filter(({ path, method }) => isPlan(path, method)).length;
  environment.document.visibilityState = "visible";
  environment.dispatch("visibilitychange", environment.document);
  await flush();
  assert.equal(environment.timers.size, 1, "the poll restarts when the tab is visible");
  assert.ok(calls.filter(({ path, method }) => isPlan(path, method)).length > readsWhileHidden, "becoming visible refreshes at once");

  // Switching workspace unmounts: no timer, no listeners.
  environment.controller.unmount();
  assert.equal(environment.timers.size, 0, "unmount clears the poll");
  assert.equal(environment.listeners.get("click").size, 0);
  assert.equal(environment.listeners.get("visibilitychange").size, 0);
  environment.dispatch("visibilitychange", environment.document);
  assert.equal(environment.timers.size, 0, "a visibility change after unmount starts nothing");

  // Mounted again later: exactly one timer.
  environment.controller.mount(environment.root, "overview");
  await flush();
  assert.equal(environment.timers.size, 1);
  environment.controller.unmount();
});

test("mounting while the tab is hidden starts no poll until it is shown", async () => {
  const { api } = routingApi([[isPlan, () => plan()]]);
  const environment = fakeEnvironment({ api, visibilityState: "hidden" });
  environment.controller.mount(environment.root, "overview");
  await flush();
  assert.equal(environment.timers.size, 0);
  environment.document.visibilityState = "visible";
  environment.dispatch("visibilitychange", environment.document);
  assert.equal(environment.timers.size, 1);
  environment.controller.unmount();
});

test("with marks unknown, every listed item says its done mark is unknown", () => {
  const html = renderSecurityOverview({ plan: plan({}, { marks: null }), holds: holds(), now: NOW });
  const doNext = html.slice(html.indexOf("data-security-section=\"do-next\""), html.indexOf("data-security-section=\"routine\""));
  assert.equal((doNext.match(/done mark unknown/gu) || []).length, 2, "each Do next row carries the chip");
  const routine = html.slice(html.indexOf("data-security-section=\"routine\""), html.indexOf("data-security-section=\"done\""));
  assert.equal((routine.match(/done mark unknown/gu) || []).length, 2);
  const known = renderSecurityOverview({ plan: plan(), holds: holds(), now: NOW });
  assert.doesNotMatch(known, /done mark unknown/u);
});

test("engine values that are not table keys show as themselves, never inherited properties", () => {
  const html = renderSecurityOverview({
    plan: plan({ items: [item(1, { tier: "constructor", effort: "__proto__" }), item(2, { tier: 2 })] }, { marks: { [ID(2)]: { state: "toString", markedAt: "2026-11-30T14:00:00.000Z", message: "msg" } } }),
    holds: holds([{ id: 1, kind: "constructor", assetName: "box", reason: "r", expiresAt: NOW + 1000, expired: false, expiringSoon: true }]),
    now: NOW
  });
  assert.doesNotMatch(html, /function|\[object/u);
  assert.match(html, /Tier unknown/u);
  assert.match(html, /Effort unknown/u);
  assert.match(html, /box · constructor/u, "an unknown hold kind is shown as the raw value");
  const detail = renderSecurityItemDetail({ item: item(1), mark: null, marksAvailable: true, detail: { available: true, engine: { findings: { items: [{ cve: "CVE-1", fixState: "toString", pkg: { name: "p", version: "1" } }], page: 1, pageSize: 20, total: 1 } } }, page: 1, now: NOW });
  assert.match(detail, /toString/u);
  assert.doesNotMatch(detail, /function|\[native code\]/u);
  const routes = renderSecurityInDepth({ plan: plan(), sections: { routes: { available: true, engine: { configured: true, status: "ok", services: [{ hostname: "h", paths: [{ entry: "valueOf", reachable: true }], exposure: "__proto__", gate: "none" }], problems: [] } } }, now: NOW }, "routes");
  assert.match(routes, /valueOf/u);
  assert.doesNotMatch(routes, /function|\[native code\]/u);
});

test("attribute values from the engine can't break out of their quotes", () => {
  const payload = 'x" onmouseover="y';
  const html = renderSecurityOverview({ plan: plan({ items: [item(1, { id: payload, target: { assetKey: payload, assetName: payload } })] }, { marks: { [payload]: { state: "waiting", message: payload } } }), holds: holds(), now: NOW });
  assert.doesNotMatch(html, /onmouseover="/u);
  assert.match(html, /data-security-item="x&quot; onmouseover=&quot;y"/u);
  const machines = renderSecurityInDepth({ plan: plan(), sections: { machines: { available: true, engine: { items: [{ assetKey: payload, name: payload, counts: null }], total: 1 } } }, now: NOW }, "machines");
  assert.doesNotMatch(machines, /onmouseover="/u);
  assert.match(machines, /data-security-machine="x&quot; onmouseover=&quot;y"/u);
  const detail = renderSecurityItemDetail({ item: item(1, { id: payload }), mark: null, marksAvailable: true, detail: null, page: 1, now: NOW });
  assert.doesNotMatch(detail, /onmouseover="/u);
});

test("banners are polite status messages, not alerts", () => {
  const stale = renderSecurityOverview({ plan: plan({ stale: true }), holds: holds(), now: NOW });
  assert.match(stale, /role="status"/u);
  assert.doesNotMatch(stale, /role="alert"/u);
  const gone = renderSecurityItemDetail({ item: item(1), mark: null, marksAvailable: true, detail: null, page: 1, gone: true, stale: true, now: NOW });
  assert.doesNotMatch(gone, /role="alert"/u);
  assert.equal((gone.match(/role="status"/gu) || []).length, 2);
});

// -------------------------------------------------------------- incidents --

const UUID = (n) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const OPEN_PATH = "/api/v2/security/incidents?state=open&page=1&pageSize=200";
const STATUS_PATH = "/api/v2/security/detection/status";
const fresh = (engine) => ({ available: true, reason: null, fetchedAt: ISO(NOW - MINUTE), lastGoodAt: ISO(NOW - MINUTE), engine });

function incident(n, overrides = {}) {
  return {
    id: UUID(n),
    kind: "auth_fail_burst",
    title: `Incident ${n}`,
    assets: [{ assetKey: "wireguard", assetName: "wireguard" }],
    state: "open",
    ping: true,
    openedAt: NOW - 60 * MINUTE,
    lastEventAt: NOW - 10 * MINUTE,
    closedAt: null,
    closeReason: null,
    unknownReason: null,
    notification: "sent",
    ...overrides
  };
}

const incidentList = (items, total = items.length, page = 1, pageSize = 200) => fresh({ items, page, pageSize, total });
const detectionStatus = () => fresh({
  sources: [{ name: "alerts", state: "ok", reason: "reading normally", lastOkAt: NOW - MINUTE }],
  probes: [],
  wireguard: null,
  router: null,
  routerVpn: null,
  notify: { discord: { configured: true, lastOkAt: NOW - MINUTE, lastError: null } }
});
const isGet = (exact) => (path, method) => method === "GET" && path === exact;
const reads = (calls, exact) => calls.filter(({ path, method }) => method === "GET" && path === exact).length;

test("the overview loads open incidents and status with the plan and shows the incidents line", async () => {
  const { api, calls } = routingApi([
    [isPlan, () => plan()],
    [isGet(OPEN_PATH), () => incidentList([incident(1), incident(2, { notification: "none", ping: false })])],
    [isGet(STATUS_PATH), () => detectionStatus()]
  ]);
  const environment = fakeEnvironment({ api });
  environment.controller.mount(environment.root, "overview");
  await flush();
  assert.equal(reads(calls, OPEN_PATH), 1);
  assert.equal(reads(calls, STATUS_PATH), 1);
  const markup = environment.root.markup;
  assert.match(markup, /data-security-action="go-incidents"/u);
  assert.match(markup, /2 open incidents<\/strong>, 1 notified/u);
  const summary = markup.slice(markup.indexOf("sec-summary"));
  assert.ok(summary.indexOf("go-incidents") < summary.indexOf("sec-count-line"), "the incidents line sits above the count line");

  // A failed poll keeps the last answer, marked unavailable, so it reads "as of".
  calls.length = 0;
  const failing = routingApi([
    [isPlan, () => plan()],
    [isGet(OPEN_PATH), () => { throw apiError(502, "UNREACHABLE", "down"); }],
    [isGet(STATUS_PATH), () => detectionStatus()]
  ]);
  const environment2 = fakeEnvironment({ api: async (path, options) => (environment2.failing ? failing.api(path, options) : api(path, options)) });
  environment2.controller.mount(environment2.root, "overview");
  await flush();
  environment2.failing = true;
  [...environment2.timers.values()][0].callback();
  await flush();
  assert.match(environment2.root.markup, /2 open incidents as of/u);
  environment.controller.unmount();
  environment2.controller.unmount();
});

test("go-incidents goes to the Incidents page", async () => {
  const { api } = routingApi([[isPlan, () => plan()]]);
  const environment = fakeEnvironment({ api });
  const hashes = [];
  environment.controller.mount(environment.root, "overview");
  await flush();
  const previous = globalThis.location;
  globalThis.location = { set hash(value) { hashes.push(value); } };
  try {
    environment.click({ securityAction: "go-incidents" });
  } finally {
    globalThis.location = previous;
  }
  assert.deepEqual(hashes, ["#/security-incidents"]);
  environment.controller.unmount();
});

test("the incidents page polls open incidents and status every SECURITY_POLL_MS and stops when hidden", async () => {
  const { api, calls } = routingApi([
    [isGet(OPEN_PATH), () => incidentList([incident(1)])],
    [isGet(STATUS_PATH), () => detectionStatus()]
  ]);
  const environment = fakeEnvironment({ api });
  environment.controller.mount(environment.root, "security-incidents");
  await flush();
  assert.equal(environment.controller.route(), "security-incidents");
  assert.match(environment.root.markup, /sec-page--incidents/u);
  assert.match(environment.root.markup, /Incident 1/u);
  assert.equal(reads(calls, OPEN_PATH), 1);
  assert.equal(reads(calls, STATUS_PATH), 1);
  assert.equal(environment.timers.size, 1);
  assert.equal([...environment.timers.values()][0].ms, 60_000);
  [...environment.timers.values()][0].callback();
  await flush();
  assert.equal(reads(calls, OPEN_PATH), 2);
  assert.equal(reads(calls, STATUS_PATH), 2);
  environment.document.visibilityState = "hidden";
  environment.dispatch("visibilitychange", environment.document);
  assert.equal(environment.timers.size, 0, "no poll while the tab is hidden");
  environment.controller.unmount();
});

test("collapsed sections load only when opened, again on every open and poll; Closed shows more in pages of 50", async () => {
  const closedPage = (page) => incidentList(
    Array.from({ length: page === 1 ? 50 : 20 }, (_, index) => incident(100 + (page - 1) * 50 + index, { state: "closed", closedAt: NOW - MINUTE, closeReason: "quiet" })),
    70, page, 50
  );
  let acceptedDown = false;
  const { api, calls } = routingApi([
    [isGet(OPEN_PATH), () => incidentList([])],
    [isGet(STATUS_PATH), () => detectionStatus()],
    [isGet("/api/v2/security/incidents?state=accepted&page=1&pageSize=200"), () => {
      if (acceptedDown) throw apiError(502, "UNREACHABLE", "down");
      return incidentList([incident(9, { state: "accepted", closeReason: "accepted: backup job" })]);
    }],
    [isGet("/api/v2/security/incidents?state=closed&page=1&pageSize=50"), () => closedPage(1)],
    [isGet("/api/v2/security/incidents?state=closed&page=2&pageSize=50"), () => closedPage(2)],
    [isGet("/api/v2/security/detection/events?days=7&page=1&pageSize=200"), () => fresh({ items: [], page: 1, pageSize: 200, total: 0 })]
  ]);
  const environment = fakeEnvironment({ api });
  environment.controller.mount(environment.root, "security-incidents");
  await flush();
  assert.ok(!calls.some(({ path }) => /state=(?:accepted|closed)|detection\/events/u.test(path)), "nothing collapsed loads until opened");

  environment.toggle("incidents-accepted", true);
  await flush();
  assert.match(environment.root.markup, /Accepted: backup job/u);
  environment.toggle("incidents-accepted", false);
  environment.toggle("incidents-accepted", true);
  await flush();
  assert.equal(calls.filter(({ path }) => path.includes("state=accepted")).length, 2, "a section is read again every time it opens");
  assert.match(environment.root.markup, /Accepted: backup job/u);

  environment.toggle("incidents-closed", true);
  await flush();
  assert.equal((environment.root.markup.match(/data-security-action="open-incident"/gu) || []).length, 51);
  assert.match(environment.root.markup, /data-security-action="incidents-more"/u);
  environment.click({ securityAction: "incidents-more" });
  await flush();
  assert.equal((environment.root.markup.match(/data-security-action="open-incident"/gu) || []).length, 71, "the next page is appended");
  assert.doesNotMatch(environment.root.markup, /data-security-action="incidents-more"/u, "no Show more once everything is shown");

  environment.toggle("incidents-events", true);
  await flush();
  assert.match(environment.root.markup, /No low-priority events in the last 7 days\./u);

  // A poll re-reads the open list, status and every expanded fold; Closed
  // re-reads every page shown so far and keeps them.
  const before = calls.length;
  [...environment.timers.values()][0].callback();
  await flush();
  assert.deepEqual(calls.slice(before).map(({ path }) => path).sort(), [
    OPEN_PATH,
    STATUS_PATH,
    "/api/v2/security/incidents?state=accepted&page=1&pageSize=200",
    "/api/v2/security/incidents?state=closed&page=1&pageSize=50",
    "/api/v2/security/incidents?state=closed&page=2&pageSize=50",
    "/api/v2/security/detection/events?days=7&page=1&pageSize=200"
  ].sort());
  assert.equal((environment.root.markup.match(/data-security-action="open-incident"/gu) || []).length, 71, "a poll keeps every Closed page shown");
  assert.doesNotMatch(environment.root.markup, /data-security-action="incidents-more"/u);

  // Closing and opening Closed again starts it at page 1.
  environment.toggle("incidents-closed", false);
  environment.toggle("incidents-closed", true);
  await flush();
  assert.equal((environment.root.markup.match(/data-security-action="open-incident"/gu) || []).length, 51, "a fresh open starts at page 1");
  assert.match(environment.root.markup, /data-security-action="incidents-more"/u);

  // A failed fold re-read keeps the old data, under the outage banner.
  acceptedDown = true;
  [...environment.timers.values()][0].callback();
  await flush();
  const markup = environment.root.markup;
  const acceptedFold = markup.slice(markup.indexOf('data-security-section="incidents-accepted"'), markup.indexOf('data-security-section="incidents-closed"'));
  assert.match(acceptedFold, /Accepted: backup job/u);
  assert.match(acceptedFold, /Security engine not reporting since/u);

  // A closed fold is not read on a poll.
  const quiet = calls.length;
  environment.toggle("incidents-accepted", false);
  environment.toggle("incidents-closed", false);
  environment.toggle("incidents-events", false);
  [...environment.timers.values()][0].callback();
  await flush();
  assert.deepEqual(calls.slice(quiet).map(({ path }) => path).sort(), [OPEN_PATH, STATUS_PATH].sort());
  environment.controller.unmount();
});

test("opening an incident loads its detail; a 404 shows the no-longer-listed text, not the outage banner", async () => {
  const detailPath = `/api/v2/security/incidents/${UUID(1)}`;
  let gone = false;
  const { api, calls } = routingApi([
    [isGet(OPEN_PATH), () => incidentList([incident(1)])],
    [isGet(STATUS_PATH), () => fresh({ sources: [{ name: "alerts", state: "ok" }], probes: [], notify: { discord: { configured: false } } })],
    [isGet(detailPath), () => (gone
      ? { available: false, reason: "UPSTREAM_ERROR", upstreamStatus: 404, fetchedAt: ISO(NOW), lastGoodAt: null, engine: null }
      : fresh({ ...incident(1, { notification: "none" }), timeline: [{ at: NOW - 5 * MINUTE, kind: "auth_fail", assetName: "wireguard", summary: "failed login for admin" }] }))]
  ]);
  const environment = fakeEnvironment({ api });
  environment.controller.mount(environment.root, "security-incidents");
  await flush();
  environment.click({ securityAction: "open-incident", securityIncident: UUID(1) });
  await flush();
  assert.equal(environment.modal.opened, 1);
  assert.ok(calls.some(({ path }) => path === detailPath));
  assert.match(environment.modal.element.markup, /failed login for admin/u);
  assert.match(environment.modal.element.markup, /Not sent: no channel set up/u, "the detail's badge uses the detection status, like the list row");

  gone = true;
  environment.click({ securityAction: "open-incident", securityIncident: UUID(1) });
  await flush();
  assert.match(environment.modal.element.markup, /This incident is no longer listed by the engine\./u);
  assert.doesNotMatch(environment.modal.element.markup, /Security engine not reporting/u);
  environment.controller.unmount();
});

test("a poll refresh keeps an open detail modal open", async () => {
  const detailPath = `/api/v2/security/incidents/${UUID(1)}`;
  let summary = "first entry";
  const { api, calls } = routingApi([
    [isGet(OPEN_PATH), () => incidentList([incident(1)])],
    [isGet(STATUS_PATH), () => detectionStatus()],
    [isGet(detailPath), () => fresh({ ...incident(1), timeline: [{ at: NOW - MINUTE, kind: "x", assetName: "wireguard", summary }] })]
  ]);
  const environment = fakeEnvironment({ api });
  environment.controller.mount(environment.root, "security-incidents");
  await flush();
  environment.click({ securityAction: "open-incident", securityIncident: UUID(1) });
  await flush();
  const modalElement = environment.modal.element;
  summary = "second entry";
  [...environment.timers.values()][0].callback();
  await flush();
  assert.equal(environment.modal.opened, 1, "the poll never reopens the modal");
  assert.equal(environment.modal.element, modalElement, "the same modal stays open");
  assert.match(modalElement.markup, /second entry/u, "the open detail is refreshed in place");
  assert.equal(reads(calls, detailPath), 2);
  environment.controller.unmount();
});

test("a detail that starts returning 404 during a poll says it is no longer listed, not that the engine is down", async () => {
  const detailPath = `/api/v2/security/incidents/${UUID(1)}`;
  let gone = false;
  const { api } = routingApi([
    [isGet(OPEN_PATH), () => incidentList([incident(1)])],
    [isGet(STATUS_PATH), () => detectionStatus()],
    [isGet(detailPath), () => (gone
      ? { available: false, reason: "UPSTREAM_ERROR", upstreamStatus: 404, fetchedAt: ISO(NOW), lastGoodAt: null, engine: null }
      : fresh({ ...incident(1), timeline: [{ at: NOW - MINUTE, kind: "x", assetName: "wireguard", summary: "first entry" }] }))]
  ]);
  const environment = fakeEnvironment({ api });
  environment.controller.mount(environment.root, "security-incidents");
  await flush();
  environment.click({ securityAction: "open-incident", securityIncident: UUID(1) });
  await flush();
  assert.match(environment.modal.element.markup, /first entry/u);
  gone = true;
  [...environment.timers.values()][0].callback();
  await flush();
  assert.match(environment.modal.element.markup, /This incident is no longer listed by the engine\./u);
  assert.doesNotMatch(environment.modal.element.markup, /Security engine not reporting/u);
  environment.controller.unmount();
});

test("the overview keeps its incidents line when the plan has no engine data or hasn't been built", () => {
  const incidentsLine = '<p class="sec-incidents-line" data-test-line>2 open incidents</p>';
  const down = renderSecurityOverview({ plan: { available: false, reason: "UNREACHABLE", fetchedAt: null, lastGoodAt: null, engine: null }, incidentsLine, now: NOW });
  assert.match(down, /data-test-line/u, "plan unavailable");
  assert.match(down, /Security engine not reporting/u);
  const never = renderSecurityOverview({ plan: plan({ computedAt: null }), incidentsLine, now: NOW });
  assert.match(never, /data-test-line/u, "plan never computed");
  assert.match(never, /The engine hasn't built a plan yet/u);
});

test("repaints of open sections don't re-read them, and Show more survives the next repaint", async () => {
  const closedPage = (page) => incidentList(
    Array.from({ length: page === 3 ? 10 : 50 }, (_, index) => incident(100 + (page - 1) * 50 + index, { state: "closed", closedAt: NOW - MINUTE, closeReason: "quiet" })),
    110, page, 50
  );
  const closedPath = (page) => `/api/v2/security/incidents?state=closed&page=${page}&pageSize=50`;
  const { api, calls } = routingApi([
    [isGet(OPEN_PATH), () => incidentList([])],
    [isGet(STATUS_PATH), () => detectionStatus()],
    [isGet(closedPath(1)), () => closedPage(1)],
    [isGet(closedPath(2)), () => closedPage(2)],
    [isGet(closedPath(3)), () => closedPage(3)],
    [isGet("/api/v2/security/detection/events?days=7&page=1&pageSize=200"), () => fresh({ items: [], page: 1, pageSize: 200, total: 0 })]
  ]);
  const environment = fakeEnvironment({ api });
  environment.controller.mount(environment.root, "security-incidents");
  await flush();
  environment.toggle("incidents-closed", true);
  environment.toggle("incidents-events", true);
  await flush(30);
  assert.equal(reads(calls, closedPath(1)), 1, "the open itself reads once; repaints don't");
  assert.equal(reads(calls, "/api/v2/security/detection/events?days=7&page=1&pageSize=200"), 1);

  environment.click({ securityAction: "incidents-more" });
  await flush(30);
  const rowsShown = () => (environment.root.markup.match(/data-security-action="open-incident"/gu) || []).length;
  assert.equal(rowsShown(), 100, "Show more's rows survive the repaints after it");
  assert.equal(reads(calls, closedPath(1)), 1);
  assert.equal(reads(calls, closedPath(2)), 1);

  // A poll reads each shown page once, in order, and keeps them all.
  const before = calls.length;
  [...environment.timers.values()][0].callback();
  await flush(30);
  const polled = calls.slice(before).map(({ path }) => path);
  assert.deepEqual(polled.filter((path) => path.includes("state=closed")), [closedPath(1), closedPath(2)]);
  assert.equal(polled.filter((path) => path.includes("detection/events")).length, 1);
  assert.equal(rowsShown(), 100, "a poll never shrinks Closed");
  assert.match(environment.root.markup, /data-security-action="incidents-more"/u);
  environment.controller.unmount();
});

test("a poll whose later Closed page fails keeps the whole current list", async () => {
  let pageTwoDown = false;
  const closedPage = (page) => incidentList(
    Array.from({ length: 50 }, (_, index) => incident(100 + (page - 1) * 50 + index, { state: "closed", closedAt: NOW - MINUTE, closeReason: "quiet" })),
    150, page, 50
  );
  const closedPath = (page) => `/api/v2/security/incidents?state=closed&page=${page}&pageSize=50`;
  const { api } = routingApi([
    [isGet(OPEN_PATH), () => incidentList([])],
    [isGet(STATUS_PATH), () => detectionStatus()],
    [isGet(closedPath(1)), () => closedPage(1)],
    [isGet(closedPath(2)), () => { if (pageTwoDown) throw apiError(502, "UNREACHABLE", "down"); return closedPage(2); }]
  ]);
  const environment = fakeEnvironment({ api });
  environment.controller.mount(environment.root, "security-incidents");
  await flush();
  environment.toggle("incidents-closed", true);
  await flush(20);
  environment.click({ securityAction: "incidents-more" });
  await flush(20);
  const rowsShown = () => (environment.root.markup.match(/data-security-action="open-incident"/gu) || []).length;
  assert.equal(rowsShown(), 100);
  pageTwoDown = true;
  [...environment.timers.values()][0].callback();
  await flush(20);
  assert.equal(rowsShown(), 100, "the list isn't replaced by page 1 alone");
  assert.match(environment.root.markup, /Security engine not reporting since/u, "and it's marked as not current");
  environment.controller.unmount();
});

test("the edge card sits after the summary and before Do next", () => {
  const edgeCard = `<section class="sec-card" data-security-section="edge"><h3>Edge protection</h3></section>`;
  const html = renderSecurityOverview({ plan: plan(), holds: holds(), now: NOW, edgeCard });
  const at = (needle) => html.indexOf(needle);
  assert.ok(at("sec-summary") > -1 && at('data-security-section="edge"') > at("sec-summary"));
  assert.ok(at('data-security-section="do-next"') > at('data-security-section="edge"'));
});

test("the edge card shows even when the plan can't be read", () => {
  const edgeCard = `<section class="sec-card" data-security-section="edge"><h3>Edge protection</h3></section>`;
  const html = renderSecurityOverview({ plan: { available: false, reason: "UNREACHABLE", lastGoodAt: null, engine: null }, now: NOW, edgeCard });
  assert.match(html, /data-security-section="edge"/);
});

test("the controller routes copy-command to the clipboard", async () => {
  const written = [];
  const { api } = routingApi([[isPlan, () => plan()]]);
  const environment = fakeEnvironment({ api, clipboard: { writeText: async (text) => { written.push(text); } } });
  environment.controller.mount(environment.root, "overview");
  await flush();
  const pre = { textContent: "cscli decisions delete --ip 203.0.113.7" };
  const target = { dataset: { securityAction: "copy-command" }, textContent: "Copy", previousElementSibling: pre };
  target.closest = (selector) => (selector === "[data-security-action]" ? target : null);
  environment.dispatch("click", target);
  await flush();
  assert.deepEqual(written, ["cscli decisions delete --ip 203.0.113.7"]);
  assert.equal(target.textContent, "Copied");
});
