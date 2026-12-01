import assert from "node:assert/strict";
import { test } from "node:test";
import {
  renderSecurityInDepth,
  renderSecurityItemDetail,
  renderSecurityOverview
} from "../src/ui/security.js";

// Render tests for the Security workspace. The view models are the browser
// API's own responses: { available, reason, fetchedAt, lastGoodAt, engine }
// plus `marks` and `alerts` beside the plan.

const NOW = Date.parse("2026-11-30T15:00:00.000Z");
const MINUTE = 60_000;
const ID = (n) => n.toString(16).padStart(16, "0");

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
    fetchedAt: NOW - MINUTE,
    lastGoodAt: NOW - MINUTE,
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

const holds = (items = []) => ({ available: true, reason: null, fetchedAt: NOW, lastGoodAt: NOW, engine: { items } });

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
  assert.match(stale, /role="alert"/u);

  const down = renderSecurityOverview({
    plan: plan({}, { available: false, reason: "UNREACHABLE", fetchedAt: null, lastGoodAt: NOW - 50 * MINUTE }),
    holds: holds(),
    now: NOW
  });
  assert.match(down, /Security engine not reporting since [^<]*\d{1,2}:\d{2}[^<]*\. Everything below may be out of date\./u);
  assert.match(down, /1 to fix now/u, "the last good plan is still shown under the banner");

  const nothing = renderSecurityOverview({
    plan: { available: false, reason: "UNREACHABLE", fetchedAt: null, lastGoodAt: null, engine: null, marks: null, alerts: { off: true } },
    holds: null,
    now: NOW
  });
  assert.match(nothing, /Security engine not reporting/u);
  assert.doesNotMatch(nothing, /to fix now|all clear/iu);
});

test("NOT_CONFIGURED shows a connect card, not the outage banner", () => {
  const html = renderSecurityOverview({
    plan: { available: false, reason: "NOT_CONFIGURED", fetchedAt: null, lastGoodAt: null, engine: null, marks: {}, alerts: { off: true } },
    holds: null,
    now: NOW
  });
  assert.match(html, /Connect the security engine/u);
  assert.match(html, /data-action="switch-workspace" data-workspace="infrastructure" data-workspace-route="connectors"/u);
  assert.doesNotMatch(html, /not reporting/u);
});

test("alerts off is noted in the header", () => {
  const html = renderSecurityOverview({ plan: plan({}, { alerts: { off: true } }), holds: holds(), now: NOW });
  assert.match(html, /Alerts are off \(no Home Assistant notify set up\)/u);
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
  assert.match(routes, /jf\.example\.com/u);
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
