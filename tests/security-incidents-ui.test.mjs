import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PROBE_LABELS,
  SECURITY_OPEN_INCIDENTS_PATH,
  SOURCE_LABELS,
  closeReasonText,
  detectionHealth,
  notificationBadge,
  renderIncidentDetail,
  renderIncidentsOverviewLine,
  renderSecurityIncidents,
  wayKeyText
} from "../src/ui/security-incidents.js";
import { securityClock } from "../src/ui/security.js";

// Render tests for the Security Incidents page, the incident detail and the
// Overview line. The view models are the browser API's own responses:
// { available, reason, fetchedAt, lastGoodAt, engine }.

const NOW = Date.parse("2026-12-01T15:00:00.000Z");
const MINUTE = 60_000;
const ISO = (milliseconds) => new Date(milliseconds).toISOString();
const UUID = (n) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

// The page as words: tags dropped, entities decoded, whitespace collapsed.
function plain(html) {
  return html
    .replace(/<[^>]*>/gu, " ")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", "\"")
    .replaceAll("&#039;", "'")
    .replaceAll("&amp;", "&")
    .replace(/\s+/gu, " ")
    .replace(/ ([.,:])/gu, "$1")
    .trim();
}

function response(engine, overrides = {}) {
  return { available: true, reason: null, fetchedAt: ISO(NOW - MINUTE), lastGoodAt: ISO(NOW - MINUTE), engine, ...overrides };
}

function incident(n, overrides = {}) {
  return {
    id: UUID(n),
    kind: "auth_fail_burst",
    title: "Many failed logins",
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

const list = (items, extra = {}) => response({ items, page: 1, pageSize: 200, total: items.length, ...extra });

function statusEngine(overrides = {}) {
  return {
    sources: [
      { name: "alerts", state: "ok", reason: "reading normally", lastOkAt: NOW - MINUTE },
      { name: "dns", state: "ok", reason: "reading normally", lastOkAt: NOW - MINUTE },
      { name: "cloudflare", state: "ok", reason: "reading normally", lastOkAt: NOW - MINUTE },
      { name: "caddy", state: "ok", reason: "reading normally", lastOkAt: NOW - MINUTE }
    ],
    probes: [
      { name: "dns.answers", state: "ok", reason: "passing", lastOkAt: NOW - MINUTE },
      { name: "dns.blocking", state: "ok", reason: "passing", lastOkAt: NOW - MINUTE }
    ],
    wireguard: { state: "ok", reason: null, peers: [{ key: "abcd1234", lastHandshakeAgoS: 120 }], lastOkAt: NOW - MINUTE },
    router: { state: "unknown", reason: "the router can't be read" },
    routerVpn: { state: "unknown", reason: "the router's own WireGuard can't be read" },
    notify: {
      homeAssistant: { configured: false, lastOkAt: null, lastError: null },
      discord: { configured: true, lastOkAt: NOW - 30 * MINUTE, lastError: null }
    },
    ...overrides
  };
}

const status = (overrides = {}, responseOverrides = {}) => response(statusEngine(overrides), responseOverrides);
const withSource = (name, row) => statusEngine().sources.map((source) => (source.name === name ? { name, ...row } : source));

test("the open-incidents path is the pinned browser path", () => {
  assert.equal(SECURITY_OPEN_INCIDENTS_PATH, "/api/v2/security/incidents?state=open&page=1&pageSize=200");
  assert.deepEqual({ ...SOURCE_LABELS }, { alerts: "Wazuh alerts", dns: "DNS", cloudflare: "Cloudflare", caddy: "Caddy" });
  assert.deepEqual({ ...PROBE_LABELS }, { "dns.answers": "DNS answers", "dns.blocking": "Pi-hole blocks" });
});

test("notification badges use the fixed words and tones", () => {
  const configured = detectionHealth(status());
  const none = detectionHealth(status({ notify: { homeAssistant: { configured: false }, discord: { configured: false } } }));
  assert.deepEqual(notificationBadge(incident(1, { notification: "sent" }), configured), { label: "Notified", tone: "success" });
  assert.deepEqual(notificationBadge(incident(1, { notification: "failed" }), configured), { label: "Notification failed", tone: "danger" });
  assert.deepEqual(notificationBadge(incident(1, { ping: false, notification: "none" }), configured), { label: "Tab only", tone: "neutral" });
  assert.deepEqual(notificationBadge(incident(1, { notification: "none" }), none), { label: "Not sent: no channel set up", tone: "warning" });
  assert.deepEqual(notificationBadge(incident(1, { notification: "none" }), configured), { label: "Not sent yet", tone: "info" });
});

test("Review Focus 1: a notification value Helmsman doesn't know reads as unknown, never Not sent", () => {
  const health = detectionHealth(status());
  for (const value of ["pending", null, undefined, 3, "__proto__"]) {
    assert.deepEqual(notificationBadge(incident(1, { notification: value }), health), { label: "Notification status unknown", tone: "neutral" });
  }
  const page = plain(renderSecurityIncidents({ open: list([incident(1, { notification: "pending" })]), status: status(), now: NOW }));
  assert.match(page, /Notification status unknown/u);
  assert.doesNotMatch(page, /Not sent/u);
});

test("close reasons are shown in plain words", () => {
  assert.equal(closeReasonText("quiet"), "Closed: no new alerts for the quiet period");
  assert.equal(closeReasonText("cleared"), "Closed: cleared");
  assert.equal(closeReasonText("route gone"), "Closed: route gone");
  assert.equal(closeReasonText("confirmed by owner"), "Closed: you confirmed it");
  assert.equal(closeReasonText("something new"), "something new");
});

test("accepted: test shows as Accepted: test", () => {
  assert.equal(closeReasonText("accepted: test"), "Accepted: test");
  const long = `accepted: ${"x".repeat(1000)}`;
  assert.ok(closeReasonText(long).startsWith("Accepted: xxx"), "the owner's text is kept");
  assert.ok(closeReasonText(long).length < 400, "and capped");
});

test("way keys are shown in plain words", () => {
  assert.equal(wayKeyText("tunnel:abc-123"), "Cloudflare tunnel abc-123");
  assert.equal(wayKeyText("tunnel-route:abc-123:shop.example.com:/admin"), "Tunnel route shop.example.com/admin");
  assert.equal(wayKeyText("caddy:shop.example.com:/api"), "Caddy shop.example.com/api");
  assert.equal(wayKeyText("other:thing"), "other:thing");
  const page = plain(renderSecurityIncidents({ open: list([incident(1, { kind: "new_way_in", title: "New public way in", wayKey: "caddy:shop.example.com:/api" })]), status: status(), now: NOW }));
  assert.match(page, /Caddy shop\.example\.com\/api/u);
});

test("detection states: Reporting, Problem, Can't see, Unknown", () => {
  const page = plain(renderSecurityIncidents({
    open: list([]),
    status: status({
      sources: withSource("caddy", { state: "unknown", reason: "no successful read for 41 min", lastOkAt: NOW - 41 * MINUTE })
        .map((source) => (source.name === "cloudflare" ? { ...source, state: "issue", reason: "HTTP 500" } : source))
    }),
    now: NOW
  }));
  assert.match(page, /Wazuh alerts Reporting/u);
  assert.match(page, /Cloudflare Problem: HTTP 500/u);
  assert.match(page, /Caddy Can't see: no successful read for 41 min/u);
  assert.match(page, /Router Unknown: the router can't be read/u);
  assert.match(page, /Router VPN Unknown: the router's own WireGuard can't be read/u);
});

test("detectionHealth: known, blind, problem, allReporting and anyChannel", () => {
  const good = detectionHealth(status());
  assert.equal(good.known, true);
  assert.equal(good.allReporting, true);
  assert.equal(good.anyChannel, true);
  assert.deepEqual(good.blind, []);

  const blind = detectionHealth(status({ sources: withSource("alerts", { state: "unknown", reason: "not read yet", lastOkAt: null }) }));
  assert.equal(blind.allReporting, false);
  assert.deepEqual(blind.blind, [{ name: "alerts", lastOkAt: null, reason: "not read yet" }]);

  const problem = detectionHealth(status({ sources: withSource("dns", { state: "issue", reason: "timeout", lastOkAt: NOW }) }));
  assert.equal(problem.allReporting, false);
  assert.deepEqual(problem.problem, [{ name: "dns", reason: "timeout" }]);
  assert.deepEqual(problem.blind, []);

  assert.equal(detectionHealth(null).known, false);
  assert.equal(detectionHealth(status({}, { available: false })).known, false);
  assert.equal(detectionHealth(response(null, { available: false })).known, false);
  assert.equal(detectionHealth(response(null, { available: false })).anyChannel, null);
  assert.equal(detectionHealth(status({ notify: null })).anyChannel, null);
});

test("blind banner names the source and its last good time, or since it started", () => {
  const since = plain(renderSecurityIncidents({
    open: list([]),
    status: status({ sources: withSource("alerts", { state: "unknown", reason: "no successful read for 30 min", lastOkAt: NOW - 30 * MINUTE }) }),
    now: NOW
  }));
  assert.ok(since.includes(`The engine can't see Wazuh alerts since ${securityClock(NOW - 30 * MINUTE, NOW)}. An empty list here doesn't mean nothing happened.`), since);

  const never = plain(renderSecurityIncidents({
    open: list([]),
    status: status({ sources: withSource("alerts", { state: "unknown", reason: "not read yet", lastOkAt: null }) }),
    now: NOW
  }));
  assert.ok(never.includes("The engine hasn't seen Wazuh alerts since it started. An empty list here doesn't mean nothing happened."), never);
});

test("empty states never read as all quiet unless every source reports", () => {
  const good = plain(renderSecurityIncidents({ open: list([]), status: status(), now: NOW }));
  assert.match(good, /No open incidents\. All detection sources are reporting\./u);

  const blind = plain(renderSecurityIncidents({ open: list([]), status: status({ sources: withSource("alerts", { state: "unknown", reason: "x", lastOkAt: null }) }), now: NOW }));
  assert.match(blind, /No open incidents that the engine can see\./u);
  assert.doesNotMatch(blind, /All detection sources are reporting/u);
});

test("Review Focus 4: no detection sources configured gives no all-clear", () => {
  const empty = status({ sources: [] });
  assert.equal(detectionHealth(empty).allReporting, false);
  const page = plain(renderSecurityIncidents({ open: list([]), status: empty, now: NOW }));
  assert.match(page, /No detection sources are configured in the engine\./u);
  assert.doesNotMatch(page, /All detection sources are reporting/u);
  const line = plain(renderIncidentsOverviewLine({ open: list([]), status: empty, now: NOW }));
  assert.notEqual(line, "No open incidents ›");
  assert.equal(line, "No open incidents the engine can see ›");
});

test("an issue source blocks the all-clear but raises no banner", () => {
  const html = renderSecurityIncidents({ open: list([]), status: status({ sources: withSource("dns", { state: "issue", reason: "timeout", lastOkAt: NOW }) }), now: NOW });
  const page = plain(html);
  assert.match(page, /No open incidents that the engine can see\./u);
  assert.doesNotMatch(page, /An empty list here/u);
  assert.match(page, /DNS Problem: timeout/u);
  assert.equal(plain(renderIncidentsOverviewLine({ open: list([]), status: status({ sources: withSource("dns", { state: "issue", reason: "timeout", lastOkAt: NOW }) }), now: NOW })), "No open incidents the engine can see ›");
});

test("router and router VPN unknown are shown as the engine reports and never block the all-clear", () => {
  const page = plain(renderSecurityIncidents({ open: list([]), status: status(), now: NOW }));
  assert.match(page, /Router Unknown: the router can't be read/u);
  assert.match(page, /No open incidents\. All detection sources are reporting\./u);
  assert.equal(plain(renderIncidentsOverviewLine({ open: list([]), status: status(), now: NOW })), "No open incidents ›");
});

test("a probe or WireGuard unknown shows Can't see on its row and raises no banner", () => {
  const html = renderSecurityIncidents({
    open: list([]),
    status: status({
      probes: [{ name: "dns.answers", state: "unknown", reason: "no recent probe result", lastOkAt: null }, { name: "dns.blocking", state: "ok", reason: "passing", lastOkAt: NOW }],
      wireguard: { state: "unknown", reason: "no recent WireGuard check", peers: [], lastOkAt: null }
    }),
    now: NOW
  });
  const page = plain(html);
  assert.match(page, /DNS answers Can't see: no recent probe result/u);
  assert.match(page, /WireGuard Can't see: no recent WireGuard check/u);
  assert.doesNotMatch(page, /An empty list here/u);
  assert.match(page, /All detection sources are reporting/u, "probe and WireGuard blindness don't block the all-clear: sources do");
});

test("probe rows are labelled from dns.answers and dns.blocking", () => {
  const page = plain(renderSecurityIncidents({
    open: list([]),
    status: status({ probes: [{ name: "dns.answers", state: "ok" }, { name: "dns.blocking", state: "issue", reason: "failing" }, { name: "dns.other", state: "ok" }] }),
    now: NOW
  }));
  assert.match(page, /DNS answers Reporting/u);
  assert.match(page, /Pi-hole blocks Problem: failing/u);
  assert.match(page, /dns\.other Reporting/u, "an unknown probe name shows as sent");
});

test("WireGuard peers show their short key and handshake age", () => {
  const page = plain(renderSecurityIncidents({
    open: list([]),
    status: status({ wireguard: { state: "ok", reason: null, peers: [{ key: "Zk3Q9aB+", lastHandshakeAgoS: 300 }, { key: "pQ7r2sT1", lastHandshakeAgoS: null }], lastOkAt: NOW } }),
    now: NOW
  }));
  assert.match(page, /WireGuard Reporting/u);
  assert.match(page, /2 peers/u);
  assert.match(page, /Zk3Q9aB\+[^.]*5 min ago/u);
  assert.match(page, /pQ7r2sT1[^.]*handshake unknown/u);
});

test("not_applicable rows are not shown", () => {
  const page = plain(renderSecurityIncidents({ open: list([]), status: status({ wireguard: { state: "not_applicable" } }), now: NOW }));
  assert.doesNotMatch(page, /(?:^| )WireGuard (?:Reporting|Can't|Problem|State)/u);
});

test("notification channel row: not set up / last sent <clock> / last error shown when present", () => {
  const page = plain(renderSecurityIncidents({
    open: list([]),
    status: status({
      notify: {
        homeAssistant: { configured: false, lastOkAt: null, lastError: null },
        discord: { configured: true, lastOkAt: NOW - 30 * MINUTE, lastError: "HTTP 429" }
      }
    }),
    now: NOW
  }));
  assert.match(page, /Home Assistant Not set up/u);
  assert.ok(page.includes(`Discord Last sent ${securityClock(NOW - 30 * MINUTE, NOW)}`), page);
  assert.match(page, /Last error: HTTP 429/u);

  const clean = plain(renderSecurityIncidents({ open: list([]), status: status(), now: NOW }));
  assert.doesNotMatch(clean, /Last error/u);
});

test("open rows: title, first machine and N more, opened time, badge, unknown reason", () => {
  const html = renderSecurityIncidents({
    open: list([
      incident(1, { assets: [{ assetKey: "a", assetName: "docker-apps" }, { assetKey: "b", assetName: "biz" }, { assetKey: "c", assetName: "nas" }] }),
      incident(2, { title: "New listening port", ping: false, notification: "none", unknownReason: "alert reader not reporting; can't confirm it's quiet" })
    ]),
    status: status(),
    now: NOW
  });
  const page = plain(html);
  assert.match(page, /Open \(2\)/u);
  assert.match(page, /Many failed logins docker-apps and 2 more/u);
  assert.ok(page.includes(`opened ${securityClock(NOW - 60 * MINUTE, NOW)}`));
  assert.match(page, /Notified/u);
  assert.match(page, /Tab only/u);
  assert.match(page, /Unknown: alert reader not reporting; can't confirm it's quiet/u);
  assert.match(html, /data-security-action="open-incident" data-security-incident="00000000-0000-4000-8000-000000000001"/u);
  assert.ok(page.indexOf("Many failed logins") < page.indexOf("New listening port"), "the engine's order is kept");
  assert.match(page, /Accept and "I added this" are done on the engine's admin page\./u);
});

test("Review Focus 2: more than 200 open incidents says the list is cut and counts use total", () => {
  const items = Array.from({ length: 200 }, (_, index) => incident(index + 1, { notification: index < 3 ? "sent" : "none" }));
  const open = list(items, { total: 214 });
  const page = plain(renderSecurityIncidents({ open, status: status(), now: NOW }));
  assert.match(page, /Open \(214\)/u);
  assert.match(page, /200 of 214 shown/u);
  const line = plain(renderIncidentsOverviewLine({ open, status: status(), now: NOW }));
  assert.match(line, /^214 open incidents, at least 3 notified/u);
  assert.match(line, /200 of 214 shown/u);
});

test("Overview line wording and tone", () => {
  const two = renderIncidentsOverviewLine({ open: list([incident(1), incident(2, { ping: false, notification: "none" })]), status: status(), now: NOW });
  assert.equal(plain(two), "2 open incidents, 1 notified ›");
  assert.match(two, /is-danger/u, "danger when an open incident pings");
  assert.match(two, /data-security-action="go-incidents"/u);
  assert.match(two, /<strong>2 open incidents<\/strong>/u);

  const one = renderIncidentsOverviewLine({ open: list([incident(1, { ping: false, notification: "none" })]), status: status(), now: NOW });
  assert.equal(plain(one), "1 open incident, 0 notified ›");
  assert.match(one, /is-warning/u);

  assert.equal(plain(renderIncidentsOverviewLine({ open: list([]), status: status(), now: NOW })), "No open incidents ›");
  assert.equal(plain(renderIncidentsOverviewLine({ open: list([]), status: status({ sources: withSource("alerts", { state: "unknown", reason: "x", lastOkAt: null }) }), now: NOW })), "No open incidents the engine can see ›");
});

test("Review Focus 5: open list answered but detection status unavailable", () => {
  const down = response(null, { available: false, reason: "UNREACHABLE", lastGoodAt: null });
  assert.equal(plain(renderIncidentsOverviewLine({ open: list([]), status: down, now: NOW })), "No open incidents; detection status unknown ›");
  assert.equal(plain(renderIncidentsOverviewLine({ open: list([]), status: null, now: NOW })), "No open incidents; detection status unknown ›");
  const lastGood = status({}, { available: false, reason: "UNREACHABLE", lastGoodAt: ISO(NOW - 20 * MINUTE) });
  assert.equal(plain(renderIncidentsOverviewLine({ open: list([]), status: lastGood, now: NOW })), "No open incidents; detection status unknown ›");

  const page = plain(renderSecurityIncidents({ open: list([incident(1)]), status: down, now: NOW }));
  assert.match(page, /Many failed logins/u, "open rows still show");
  assert.match(page, /Detection status: unknown/u);
  const empty = plain(renderSecurityIncidents({ open: list([]), status: down, now: NOW }));
  assert.doesNotMatch(empty, /All detection sources are reporting/u);
  assert.match(empty, /No open incidents that the engine can see\./u);
});

test("Overview line with last-good only or nothing ever", () => {
  const cached = list([incident(1), incident(2)], {});
  cached.available = false;
  cached.reason = "UNREACHABLE";
  cached.lastGoodAt = ISO(NOW - 50 * MINUTE);
  assert.equal(plain(renderIncidentsOverviewLine({ open: cached, status: status(), now: NOW })), `2 open incidents as of ${securityClock(NOW - 50 * MINUTE, NOW)} ›`);
  assert.equal(plain(renderIncidentsOverviewLine({ open: response(null, { available: false, reason: "UNREACHABLE", lastGoodAt: null }), status: null, now: NOW })), "Incidents: unknown ›");
  assert.equal(renderIncidentsOverviewLine({ open: null, status: null, now: NOW }), "", "nothing while loading");
  assert.equal(renderIncidentsOverviewLine({ open: { available: false, reason: "NOT_CONFIGURED", engine: null }, status: null, now: NOW }), "", "nothing without an engine connected");
});

test("open fresh, status cached with last-good: Detection rows sit under the outage banner, no blind banner, no all-clear", () => {
  const cachedAt = NOW - 40 * MINUTE;
  const cached = (overrides) => status(overrides, { available: false, reason: "UNREACHABLE", lastGoodAt: ISO(cachedAt), fetchedAt: ISO(NOW) });
  for (const statusResponse of [cached({}), cached({ sources: withSource("alerts", { state: "unknown", reason: "x", lastOkAt: NOW - 50 * MINUTE }) })]) {
    const html = renderSecurityIncidents({ open: list([]), status: statusResponse, now: NOW });
    const page = plain(html);
    assert.doesNotMatch(page, /All detection sources are reporting/u);
    assert.doesNotMatch(page, /An empty list here/u, "no blind banner from cached status");
    assert.match(page, /No open incidents that the engine can see\./u);
    const detection = html.slice(html.lastIndexOf("<", html.indexOf("data-security-section=\"detection\"")));
    const banner = `Security engine not reporting since ${securityClock(cachedAt, NOW)}. Everything below may be out of date.`;
    assert.ok(plain(detection).startsWith(`Detection ${banner}`), plain(detection).slice(0, 200));
    assert.ok(plain(detection).indexOf(banner) < plain(detection).indexOf("Reporting"), "cached rows come after the banner");
    assert.match(detection, /class="sec-banner" role="status"/u);
  }
  assert.equal(plain(renderIncidentsOverviewLine({ open: list([]), status: cached({}), now: NOW })), "No open incidents; detection status unknown ›");
});

test("collapsed sections with cached data show the outage banner with their last-good time", () => {
  const cachedAt = NOW - 25 * MINUTE;
  const stale = (engine) => response(engine, { available: false, reason: "UNREACHABLE", lastGoodAt: ISO(cachedAt) });
  const html = renderSecurityIncidents({
    open: list([]),
    status: status(),
    accepted: stale({ items: [incident(5, { state: "accepted", closeReason: "accepted: backup job" })], page: 1, pageSize: 50, total: 1 }),
    closed: stale({ items: [incident(6, { state: "closed", closedAt: NOW - 30 * MINUTE, closeReason: "quiet" })], page: 1, pageSize: 50, total: 1 }),
    events: stale({ items: [{ id: "e1", at: NOW - 30 * MINUTE, kind: "auth_fail", assetName: "nas", summary: "failed login" }], page: 1, pageSize: 200, total: 1 }),
    expanded: new Set(["incidents-accepted", "incidents-closed", "incidents-events"]),
    now: NOW
  });
  const banner = `Security engine not reporting since ${securityClock(cachedAt, NOW)}. Everything below may be out of date.`;
  for (const id of ["incidents-accepted", "incidents-closed", "incidents-events"]) {
    const start = html.indexOf(`data-security-section="${id}"`);
    const section = plain(html.slice(start, html.indexOf("</details>", start)));
    assert.ok(section.includes(banner), `${id}: ${section}`);
  }
  assert.doesNotMatch(plain(html), /These may be out of date/u);
});

test("unavailable with last-good: outage banner + rows; nothing ever: banner alone, no list", () => {
  const cached = list([incident(1)]);
  cached.available = false;
  cached.reason = "UNREACHABLE";
  cached.lastGoodAt = ISO(NOW - 50 * MINUTE);
  const page = plain(renderSecurityIncidents({
    open: cached,
    status: status({ sources: withSource("alerts", { state: "unknown", reason: "x", lastOkAt: null }) }, { available: false, reason: "UNREACHABLE", lastGoodAt: ISO(NOW - 50 * MINUTE) }),
    now: NOW
  }));
  assert.ok(page.includes(`Security engine not reporting since ${securityClock(NOW - 50 * MINUTE, NOW)}. Everything below may be out of date.`), page);
  assert.match(page, /Many failed logins/u);
  assert.doesNotMatch(page, /An empty list here/u, "the outage banner is used instead of the blind banner");

  const never = renderSecurityIncidents({ open: response(null, { available: false, reason: "UNREACHABLE", lastGoodAt: null, fetchedAt: null }), status: null, now: NOW });
  assert.match(plain(never), /Security engine not reporting/u);
  assert.doesNotMatch(plain(never), /Open|No open incidents|Detection|Accepted|Closed/u);
});

test("with the page-level outage banner shown, Detection and the folds don't repeat it", () => {
  const cachedAt = NOW - 50 * MINUTE;
  const down = { available: false, reason: "UNREACHABLE", lastGoodAt: ISO(cachedAt), fetchedAt: ISO(NOW) };
  const cachedOpen = list([incident(1)]);
  Object.assign(cachedOpen, down);
  const html = renderSecurityIncidents({
    open: cachedOpen,
    status: status({}, down),
    accepted: response({ items: [], page: 1, pageSize: 200, total: 0 }, down),
    closed: response({ items: [], page: 1, pageSize: 50, total: 0 }, down),
    events: response({ items: [], page: 1, pageSize: 200, total: 0 }, down),
    expanded: new Set(["incidents-accepted", "incidents-closed", "incidents-events"]),
    now: NOW
  });
  assert.equal((plain(html).match(/Security engine not reporting/gu) || []).length, 1, plain(html));
  assert.equal((html.match(/class="sec-banner"/gu) || []).length, 1);
  assert.ok(html.indexOf("sec-banner") < html.indexOf("data-security-section=\"detection\""), "the one banner sits above everything it covers");
  assert.match(plain(html), /Reporting/u, "the cached detection rows still show");
});

test("the page has collapsed Accepted, Closed and Low-priority sections that load when opened", () => {
  const collapsed = renderSecurityIncidents({ open: list([]), status: status(), now: NOW });
  for (const id of ["incidents-accepted", "incidents-closed", "incidents-events"]) {
    assert.match(collapsed, new RegExp(`<details[^>]*data-security-section="${id}"(?![^>]*open)`, "u"));
  }
  assert.match(plain(collapsed), /Low-priority events \(7 days\)/u);

  const opened = renderSecurityIncidents({
    open: list([]),
    status: status(),
    accepted: list([incident(5, { state: "accepted", closeReason: "accepted: backup job" })]),
    closed: list([incident(6, { state: "closed", closedAt: NOW - 5 * MINUTE, closeReason: "quiet" })], { total: 120, pageSize: 50 }),
    events: response({ items: [], page: 1, pageSize: 200, total: 0 }),
    expanded: new Set(["incidents-accepted", "incidents-closed", "incidents-events"]),
    now: NOW
  });
  const page = plain(opened);
  assert.match(page, /Accepted \(1\)/u);
  assert.match(page, /Accepted: backup job/u);
  assert.match(page, /Closed: no new alerts for the quiet period/u);
  assert.ok(page.includes(`closed ${securityClock(NOW - 5 * MINUTE, NOW)}`));

  const unknownTimes = plain(renderSecurityIncidents({
    open: list([incident(7, { openedAt: null })]),
    status: status(),
    closed: list([incident(8, { state: "closed", closedAt: null, closeReason: "quiet" })]),
    expanded: new Set(["incidents-closed"]),
    now: NOW
  }));
  assert.match(unknownTimes, /closed at an unknown time/u);
  assert.match(unknownTimes, /opened at an unknown time/u);
  assert.doesNotMatch(unknownTimes, /(?:closed|opened) an unknown time/u);
  assert.match(opened, /data-security-action="incidents-more"/u, "Show more while the engine has more");
  assert.match(page, /Show more/u);
  assert.match(page, /No low-priority events in the last 7 days\./u);
});

test("low-priority events grouped by day; file changes as N file changes on <machine>", () => {
  const day1 = Date.parse("2026-12-01T14:00:00.000Z");
  const day0 = Date.parse("2026-11-29T14:00:00.000Z");
  const localDay = (at) => new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
  const html = renderSecurityIncidents({
    open: list([]),
    status: status(),
    events: response({
      items: [
        { id: "e1", at: day1, kind: "auth_fail", assetKey: "a", assetName: "docker-apps", summary: "failed login for root" },
        { kind: "file_change", assetKey: "b", assetName: "nas", day: localDay(day1), count: 12 },
        { id: "e2", at: day0, kind: "sudo", assetKey: "a", assetName: "docker-apps", summary: "sudo by admin" },
        { kind: "file_change", assetKey: "b", assetName: "nas", day: localDay(day0), count: 1 }
      ],
      page: 1,
      pageSize: 200,
      total: 4
    }),
    expanded: new Set(["incidents-events"]),
    now: NOW
  });
  const page = plain(html);
  assert.match(page, /12 file changes on nas/u);
  assert.match(page, /1 file change on nas/u);
  assert.ok(page.includes(`${securityClock(day1, NOW)} docker-apps failed login for root`), page);
  const headings = [...html.matchAll(/<h4 class="sec-subhead">([^<]*)<\/h4>/gu)].map((match) => match[1]);
  assert.equal(headings.length, 2, "two days");
  assert.ok(page.indexOf("failed login for root") < page.indexOf("12 file changes") && page.indexOf("12 file changes") < page.indexOf(headings[1]), "day one's events, then day two");
  assert.ok(page.indexOf(headings[1]) < page.indexOf("sudo by admin"));

  const timeless = plain(renderSecurityIncidents({
    open: list([]),
    status: status(),
    events: response({ items: [{ id: "e3", at: null, kind: "sudo", assetKey: "a", assetName: "docker-apps", summary: "sudo by admin" }], page: 1, pageSize: 200, total: 1 }),
    expanded: new Set(["incidents-events"]),
    now: NOW
  }));
  assert.match(timeless, /Time unknown · docker-apps sudo by admin/u);
  assert.doesNotMatch(timeless, /an unknown time docker-apps/u);
});

test("every engine string is escaped", () => {
  const evil = "<img src=x onerror=alert(1)>";
  const open = list([incident(1, { title: evil, assets: [{ assetKey: evil, assetName: evil }], unknownReason: evil, wayKey: evil })]);
  const page = renderSecurityIncidents({
    open,
    status: status({ sources: withSource("alerts", { state: "unknown", reason: evil, lastOkAt: null }), probes: [{ name: evil, state: evil, reason: evil }], notify: { discord: { configured: true, lastOkAt: NOW, lastError: evil } } }),
    accepted: list([incident(2, { state: "accepted", closeReason: `accepted: ${evil}` })]),
    events: response({ items: [{ id: "e", at: NOW, kind: "x", assetName: evil, summary: evil }, { kind: "file_change", assetName: evil, day: evil, count: 2 }], page: 1, pageSize: 200, total: 2 }),
    expanded: new Set(["incidents-accepted", "incidents-events"]),
    now: NOW
  });
  const detail = renderIncidentDetail({
    detail: response({ ...incident(3, { title: evil, closeReason: `accepted: ${evil}`, unknownReason: evil }), timeline: [{ at: NOW, kind: "x", assetName: evil, summary: evil }] }),
    now: NOW
  });
  const line = renderIncidentsOverviewLine({ open, status: status(), now: NOW });
  for (const html of [page, detail, line]) {
    assert.doesNotMatch(html, /<img/u);
  }
  assert.match(page, /&lt;img src=x onerror=alert\(1\)&gt;/u);
  assert.match(detail, /Accepted: &lt;img/u);
});

test("incident detail shows the fields, notification and the right admin sentence", () => {
  const detail = response({
    ...incident(1, { assets: [{ assetKey: "a", assetName: "docker-apps" }, { assetKey: "b", assetName: "nas" }], unknownReason: "alert reader not reporting" }),
    timeline: [{ at: NOW - 60 * MINUTE, kind: "auth_fail", assetName: "docker-apps", summary: "failed login for root" }]
  });
  const html = renderIncidentDetail({ detail, now: NOW });
  const page = plain(html);
  assert.match(html, /id="security-detail-title"/u);
  assert.match(html, /data-action="close-modal"/u);
  assert.match(page, /Many failed logins/u);
  assert.match(page, /docker-apps, nas/u);
  assert.ok(page.includes(`Opened ${securityClock(NOW - 60 * MINUTE, NOW)}`));
  assert.ok(page.includes(`Last event ${securityClock(NOW - 10 * MINUTE, NOW)}`));
  assert.match(page, /Unknown: alert reader not reporting/u);
  assert.match(page, /Notified/u);
  assert.match(page, /You can accept it on the engine's admin page\./u);
  assert.doesNotMatch(page, /I added this/u);

  const route = plain(renderIncidentDetail({ detail: response({ ...incident(2, { kind: "new_way_in", title: "New public way in", wayKey: "tunnel:abc" }), timeline: [] }), now: NOW }));
  assert.match(route, /Confirm it on the engine's admin page with I added this\./u);
  assert.match(route, /Cloudflare tunnel abc/u);
  const routeHtml = renderIncidentDetail({ detail: response({ ...incident(2, { kind: "new_way_in", wayKey: "tunnel:abc" }), timeline: [] }), now: NOW });
  assert.match(routeHtml, /<strong>I added this<\/strong>/u);

  const closed = plain(renderIncidentDetail({ detail: response({ ...incident(3, { state: "closed", closedAt: NOW - 5 * MINUTE, closeReason: "confirmed by owner" }), timeline: [] }), now: NOW }));
  assert.match(closed, /Closed: you confirmed it/u);
  assert.ok(closed.includes(`Closed ${securityClock(NOW - 5 * MINUTE, NOW)}`));
  assert.doesNotMatch(closed, /You can accept it|I added this/u, "no admin sentence once closed");
});

test("timeline shows newest first", () => {
  const detail = response({
    ...incident(1),
    timeline: [
      { at: NOW - 30 * MINUTE, kind: "auth_fail", assetName: "docker-apps", summary: "first event" },
      { at: NOW - 20 * MINUTE, kind: "auth_fail", assetName: "docker-apps", summary: "second event" },
      { at: NOW - 10 * MINUTE, kind: "notify_sent", assetName: null, summary: "notification sent (discord)" }
    ]
  });
  const page = plain(renderIncidentDetail({ detail, now: NOW }));
  assert.ok(page.indexOf("notification sent (discord)") < page.indexOf("second event"));
  assert.ok(page.indexOf("second event") < page.indexOf("first event"));
  assert.ok(page.includes(`${securityClock(NOW - 20 * MINUTE, NOW)} docker-apps second event`), page);
  assert.doesNotMatch(page, /Older timeline entries/u);
});

test("detail cap note when the engine returned 200 timeline entries", () => {
  const timeline = Array.from({ length: 200 }, (_, index) => ({ at: NOW - index * MINUTE, kind: "auth_fail", assetName: "a", summary: `event ${index}` }));
  const page = plain(renderIncidentDetail({ detail: response({ ...incident(1), timeline }), now: NOW }));
  assert.match(page, /Older timeline entries aren't shown\./u);
});

test("detail gone, loading and out of date", () => {
  const gone = plain(renderIncidentDetail({ detail: { available: false, reason: "UPSTREAM_ERROR", upstreamStatus: 404, engine: null }, now: NOW }));
  assert.match(gone, /This incident is no longer listed by the engine\./u);
  assert.doesNotMatch(gone, /not reporting/u);
  assert.match(plain(renderIncidentDetail({ gone: true, detail: null, now: NOW })), /This incident is no longer listed by the engine\./u);

  assert.match(plain(renderIncidentDetail({ detail: null, item: incident(1), now: NOW })), /Many failed logins.*Loading/u);

  const stale = response({ ...incident(1), timeline: [] }, { available: false, reason: "UNREACHABLE", lastGoodAt: ISO(NOW - 50 * MINUTE) });
  assert.match(plain(renderIncidentDetail({ detail: stale, now: NOW })), /Security engine not reporting since/u);
});

test("Blocks and bans sits between Open and Detection", () => {
  const engine = { ...statusEngine(), edge: { state: "not_applicable" } };
  const html = renderSecurityIncidents({ open: list([]), status: response(engine), now: NOW });
  const at = (needle) => html.indexOf(needle);
  assert.ok(at('data-security-section="edge-incidents"') > at('data-security-section="open-incidents"'));
  assert.ok(at('data-security-section="detection"') > at('data-security-section="edge-incidents"'));
});
