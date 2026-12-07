// Security workspace: the Incidents page, the incident detail and the
// Overview's incidents line. Pure renderers: every input is a browser API
// response { available, reason, fetchedAt, lastGoodAt, engine } and every
// output is an HTML string. Nothing here writes to the engine; Accept and
// "I added this" stay on the engine's admin page.
//
// The rule that runs through this file: an empty list never reads as "all
// quiet" unless the engine answered and every configured detection source is
// reporting. Otherwise the words say what the engine can't see.

import {
  chip,
  connectCard,
  detailsSection,
  escapeHtml,
  outageBanner,
  rows,
  securityAge,
  securityClock,
  securityTime
} from "./security.js";
import { renderEdgeIncidentsSection } from "./security-edge.js";

export const SECURITY_OPEN_INCIDENTS_PATH = "/api/v2/security/incidents?state=open&page=1&pageSize=200";

export const SOURCE_LABELS = Object.freeze({ alerts: "Wazuh alerts", dns: "DNS", cloudflare: "Cloudflare", caddy: "Caddy" });
// Probe names use dots, exactly as the engine's DNS_PROBES names them.
export const PROBE_LABELS = Object.freeze({ "dns.answers": "DNS answers", "dns.blocking": "Pi-hole blocks" });
const CHANNEL_LABELS = Object.freeze({ discord: "Discord", homeAssistant: "Home Assistant" });
const STATE_LABELS = Object.freeze({ open: "Open", accepted: "Accepted", closed: "Closed" });

const ACCEPTED_REASON_CAP = 280;
const TIMELINE_CAP = 200;
const SECTION_IDS = Object.freeze({ accepted: "incidents-accepted", closed: "incidents-closed", events: "incidents-events" });

const lookup = (table, key) => (typeof key === "string" && Object.hasOwn(table, key) ? table[key] : null);
const isNumber = (value) => typeof value === "number" && Number.isFinite(value);
const text = (value, fallback = "unknown") => (typeof value === "string" && value.trim() ? value : fallback);
const list = (value) => (Array.isArray(value) ? value : []);
const engineOf = (response) => (response && typeof response === "object" ? response.engine ?? null : null);
const icon = (name) => `<svg aria-hidden="true"><use href="#icon-${name}"></use></svg>`;
const more = " <span aria-hidden=\"true\">›</span>";

// ------------------------------------------------------------- words --

/** "Wazuh alerts" for a source, "DNS answers" for a probe; unknown names as sent. */
const sourceLabel = (name) => lookup(SOURCE_LABELS, name) || text(name);
const probeLabel = (name) => lookup(PROBE_LABELS, name) || text(name);

/** First machine name, then "and N more". */
function machinesText(assets) {
  const names = list(assets).map((asset) => text(asset?.assetName, text(asset?.assetKey, "Unknown machine")));
  if (!names.length) return "machine unknown";
  return names.length === 1 ? names[0] : `${names[0]} and ${names.length - 1} more`;
}

function openCount(engine) {
  if (isNumber(engine?.total)) return engine.total;
  return Array.isArray(engine?.items) ? engine.items.length : null;
}

const incidentsWord = (count) => `${count} open ${count === 1 ? "incident" : "incidents"}`;

/** "200 of 214 shown" when the engine has more than it sent, else "". */
function cutNote(engine) {
  const shown = list(engine?.items).length;
  return isNumber(engine?.total) && engine.total > shown ? `${shown} of ${engine.total} shown` : "";
}

export function closeReasonText(closeReason) {
  if (typeof closeReason !== "string" || !closeReason) return "";
  switch (closeReason) {
    case "quiet": return "Closed: no new alerts for the quiet period";
    case "cleared": return "Closed: cleared";
    case "route gone": return "Closed: route gone";
    case "confirmed by owner": return "Closed: you confirmed it";
    default: break;
  }
  if (closeReason.startsWith("accepted: ")) {
    const reason = closeReason.slice("accepted: ".length);
    return `Accepted: ${reason.length > ACCEPTED_REASON_CAP ? `${reason.slice(0, ACCEPTED_REASON_CAP)}…` : reason}`;
  }
  return closeReason;
}

export function wayKeyText(wayKey) {
  if (typeof wayKey !== "string") return "";
  if (wayKey.startsWith("tunnel-route:")) {
    const [, host = "", ...path] = wayKey.slice("tunnel-route:".length).split(":");
    return `Tunnel route ${host}${path.join(":")}`;
  }
  if (wayKey.startsWith("tunnel:")) return `Cloudflare tunnel ${wayKey.slice("tunnel:".length)}`;
  if (wayKey.startsWith("caddy:")) {
    const [host = "", ...path] = wayKey.slice("caddy:".length).split(":");
    return `Caddy ${host}${path.join(":")}`;
  }
  return wayKey;
}

// ------------------------------------------------------------ health --

/**
 * The engine's own view of what it can see. `known` is false when the status
 * read failed (even with last-good data) or never answered. Blind and problem
 * lists come from whatever engine data there is, so a stale page can still
 * name them under the outage banner.
 */
export function detectionHealth(statusResponse) {
  const engine = engineOf(statusResponse);
  const sources = Array.isArray(engine?.sources) ? engine.sources : [];
  const known = Boolean(engine) && statusResponse?.available !== false && Array.isArray(engine?.sources);
  const blind = sources
    .filter((source) => source?.state === "unknown")
    .map((source) => ({ name: source.name, lastOkAt: isNumber(source.lastOkAt) ? source.lastOkAt : null, reason: source.reason ?? null }));
  const problem = sources
    .filter((source) => source?.state === "issue")
    .map((source) => ({ name: source.name, reason: source.reason ?? null }));
  const allReporting = known && sources.length > 0 && sources.every((source) => source?.state === "ok");
  const notify = engine?.notify && typeof engine.notify === "object" ? engine.notify : null;
  const channels = notify ? Object.values(notify).filter((channel) => channel && typeof channel === "object") : [];
  const anyChannel = channels.length ? channels.some((channel) => channel.configured === true) : null;
  return { known, blind, problem, allReporting, anyChannel };
}

/**
 * The notification state of one incident. "Not sent" needs the engine to
 * have said `none`; any other value Helmsman doesn't know is "unknown".
 * With no word on channels, a `none` can't be told apart, so it's unknown too.
 */
export function notificationBadge(incident, health) {
  const notification = incident?.notification;
  if (notification === "sent") return { label: "Notified", tone: "success" };
  if (notification === "failed") return { label: "Notification failed", tone: "danger" };
  if (incident?.ping === false) return { label: "Tab only", tone: "neutral" };
  if (incident?.ping === true && notification === "none") {
    if (health?.anyChannel === false) return { label: "Not sent: no channel set up", tone: "warning" };
    if (health?.anyChannel === true) return { label: "Not sent yet", tone: "info" };
  }
  return { label: "Notification status unknown", tone: "neutral" };
}

// ----------------------------------------------------- Overview line --

/** The line at the top of the Overview's summary card; "" while loading. */
export function renderIncidentsOverviewLine({ open, status, now = Date.now() } = {}) {
  if (!open || open.reason === "NOT_CONFIGURED") return "";
  const engine = engineOf(open);
  const line = (body, tone) => `<button class="sec-incidents-line is-${tone}" type="button" data-security-action="go-incidents">${body}${more}</button>`;
  if (!engine || !Array.isArray(engine.items)) return line(escapeHtml("Incidents: unknown"), "warning");
  const count = openCount(engine);
  if (open.available === false) {
    const since = securityTime(open.lastGoodAt) ?? securityTime(open.fetchedAt);
    return line(escapeHtml(`${incidentsWord(count)} as of ${securityClock(since, now)}`), "warning");
  }
  if (count > 0) {
    const notified = engine.items.filter((item) => item?.notification === "sent").length;
    const cut = cutNote(engine);
    const tone = engine.items.some((item) => item?.ping === true) ? "danger" : "warning";
    // A cut list only shows the first page, so its notified count is a lower bound.
    return line(`<strong>${escapeHtml(incidentsWord(count))}</strong>${escapeHtml(`, ${cut ? "at least " : ""}${notified} notified${cut ? ` (${cut})` : ""}`)}`, tone);
  }
  const health = detectionHealth(status);
  if (!health.known) return line(escapeHtml("No open incidents; detection status unknown"), "warning");
  if (health.allReporting) return line(escapeHtml("No open incidents"), "success");
  return line(escapeHtml("No open incidents the engine can see"), "warning");
}

// --------------------------------------------------------- fragments --

// "closed 3:04 PM", or "closed at an unknown time" when the engine gave none.
function atTime(value, now) {
  return securityTime(value) === null ? "at an unknown time" : securityClock(value, now);
}

function incidentRow(incident, health, now, { closed = false } = {}) {
  const badge = notificationBadge(incident, health);
  const way = wayKeyText(incident?.wayKey);
  const reason = closeReasonText(incident?.closeReason);
  const when = `${closed ? "closed" : "opened"} ${atTime(closed ? incident?.closedAt : incident?.openedAt, now)}`;
  return `<li><button class="sec-item" type="button" data-security-action="open-incident" data-security-incident="${escapeHtml(incident?.id)}">
    <span class="sec-item__main">
      <strong class="sec-item__label">${escapeHtml(text(incident?.title, "Incident"))}</strong>
      <span class="sec-item__action">${escapeHtml(machinesText(incident?.assets))}</span>
      ${way ? `<span class="sec-item__why">${escapeHtml(way)}</span>` : ""}
      <span class="sec-item__why">${escapeHtml(when)}</span>
      ${closed || incident?.state === "accepted" ? `<span class="sec-item__why">${escapeHtml(reason || "Close reason unknown")}</span>` : ""}
      ${incident?.unknownReason ? `<span class="sec-item__note">Unknown: ${escapeHtml(incident.unknownReason)}</span>` : ""}
    </span>
    <span class="sec-item__chips">${chip(badge.label, badge.tone)}</span>
    <span class="sec-item__chevron">${icon("chevron")}</span>
  </button></li>`;
}

/** The fixed state word and its colour for one detection row. */
function stateChip(row, { router = false } = {}) {
  const reason = text(row?.reason, "reason not given");
  switch (row?.state) {
    case "ok": return chip("Reporting", "success");
    case "issue": return chip(`Problem: ${reason}`, "danger");
    case "unknown": return router ? chip(`Unknown: ${reason}`, "neutral") : chip(`Can't see: ${reason}`, "warning");
    default: return chip(`State: ${text(row?.state)}`, "neutral");
  }
}

// `after` is a full-width line under the row (WireGuard's peers).
function detectRow(label, chips, after = "") {
  return `<li class="sec-row${after ? " sec-row--stack" : ""}"><div><strong>${escapeHtml(label)}</strong></div><div class="sec-item__chips">${chips}</div>${after}</li>`;
}

const shown = (row) => row && typeof row === "object" && row.state !== "not_applicable";

function peerAge(seconds, now) {
  return isNumber(seconds) ? `handshake ${securityAge(now - seconds * 1000, now)} ago` : "handshake unknown";
}

function channelRow(name, channel, now) {
  const label = lookup(CHANNEL_LABELS, name) || text(name);
  if (!channel || typeof channel !== "object") return detectRow(label, chip("Status unknown", "neutral"));
  if (channel.configured !== true) return detectRow(label, chip("Not set up", "neutral"));
  const sent = isNumber(channel.lastOkAt) ? chip(`Last sent ${securityClock(channel.lastOkAt, now)}`, "success") : chip("Nothing sent yet", "neutral");
  const error = channel.lastError ? chip(`Last error: ${channel.lastError}`, "danger") : "";
  return detectRow(label, `${sent}${error}`);
}

// covered: the page-level outage banner is already shown above this card, so
// it doesn't repeat it (one banner per outage).
function detectionCard(statusResponse, now, { covered = false } = {}) {
  const engine = engineOf(statusResponse);
  if (!engine) {
    return `<section class="sec-card" data-security-section="detection"><h3>Detection</h3><p class="sec-muted">Detection status: unknown. The engine didn't say what it can see.</p></section>`;
  }
  const items = [];
  for (const source of list(engine.sources).filter(shown)) items.push(detectRow(sourceLabel(source.name), stateChip(source)));
  for (const probe of list(engine.probes).filter(shown)) items.push(detectRow(probeLabel(probe.name), stateChip(probe)));
  if (shown(engine.wireguard)) {
    const peers = list(engine.wireguard.peers);
    const peerList = peers.length
      ? `<div class="sec-peers"><span>${escapeHtml(`${peers.length} ${peers.length === 1 ? "peer" : "peers"}`)}</span><ul>${peers.map((peer) => `<li><span class="sec-wrap">${escapeHtml(text(peer?.key))}</span> <span>${escapeHtml(peerAge(peer?.lastHandshakeAgoS, now))}</span></li>`).join("")}</ul></div>`
      : "";
    items.push(detectRow("WireGuard", stateChip(engine.wireguard), peerList));
  }
  if (shown(engine.router)) items.push(detectRow("Router", stateChip(engine.router, { router: true })));
  if (shown(engine.routerVpn)) items.push(detectRow("Router VPN", stateChip(engine.routerVpn, { router: true })));
  const notify = engine.notify && typeof engine.notify === "object" ? engine.notify : null;
  if (notify) for (const name of Object.keys(notify)) items.push(channelRow(name, notify[name], now));
  // Cached status sits under the outage banner with its last-good time.
  const stale = statusResponse.available === false && !covered ? outageBanner(statusResponse, null, now) : "";
  return `<section class="sec-card" data-security-section="detection"><h3>Detection</h3>${stale}${items.length ? `<ul class="sec-list sec-detect">${items.join("")}</ul>` : `<p class="sec-muted">The engine lists nothing it watches.</p>`}</section>`;
}

// Only from a current status read: cached blindness is shown, if at all, in
// the Detection card under its own outage banner.
function blindBanner(health, now) {
  if (!health.blind.length) return "";
  const sentences = health.blind.map((source) => (source.lastOkAt === null
    ? `The engine hasn't seen ${sourceLabel(source.name)} since it started.`
    : `The engine can't see ${sourceLabel(source.name)} since ${securityClock(source.lastOkAt, now)}.`));
  return `<div class="sec-banner" role="status"><span class="sec-banner__icon">${icon("shield")}</span><div><strong>${escapeHtml(`${sentences.join(" ")} An empty list here doesn't mean nothing happened.`)}</strong></div></div>`;
}

function emptyOpenText(statusResponse, health) {
  const engine = engineOf(statusResponse);
  if (health.known && Array.isArray(engine?.sources) && engine.sources.length === 0) return "No detection sources are configured in the engine.";
  if (health.allReporting) return "No open incidents. All detection sources are reporting.";
  return "No open incidents that the engine can see.";
}

function sectionBody(response, render, { what, empty, now, covered = false }) {
  if (!response) return `<p class="sec-muted">Loading ${escapeHtml(what)}…</p>`;
  const engine = engineOf(response);
  if (!engine || !Array.isArray(engine.items)) return `<p class="sec-muted">${escapeHtml(`${what.charAt(0).toUpperCase()}${what.slice(1)}: unknown. The engine didn't answer.`)}</p>`;
  const stale = response.available === false && !covered ? outageBanner(response, null, now) : "";
  return `${stale}${render(engine, empty)}`;
}

const countTitle = (title, response) => {
  const count = openCount(engineOf(response));
  return isNumber(count) ? `${title} (${count})` : title;
};

// Low-priority events in the engine's order (newest first), one heading per
// local day. File changes come grouped per machine per day already.
function localDayKey(at) {
  const date = new Date(at);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function dayHeading(key) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(key);
  if (!match) return text(key, "Day unknown");
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return date.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
}

function eventsBody(engine, now) {
  const groups = new Map();
  for (const event of list(engine.items)) {
    const key = event?.kind === "file_change" ? text(event?.day, "") : isNumber(event?.at) ? localDayKey(event.at) : "";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(event);
  }
  if (!groups.size) return `<p class="sec-muted">No low-priority events in the last 7 days.</p>`;
  const row = (event, now) => {
    if (event?.kind === "file_change") {
      const count = isNumber(event.count) ? event.count : null;
      const words = count === null ? "File changes" : `${count} ${count === 1 ? "file change" : "file changes"}`;
      return `<li class="sec-row"><div><strong>${escapeHtml(`${words} on ${text(event.assetName, text(event.assetKey, "an unknown machine"))}`)}</strong></div></li>`;
    }
    const when = securityTime(event?.at) === null ? "Time unknown ·" : securityClock(event.at, now);
    return `<li class="sec-row"><div><strong>${escapeHtml(when)} ${escapeHtml(text(event?.assetName, "unknown machine"))}</strong><span>${escapeHtml(text(event?.summary, "no summary"))}</span></div></li>`;
  };
  const cut = cutNote(engine);
  return `${cut ? `<p class="sec-muted">${escapeHtml(cut)}</p>` : ""}${[...groups].map(([key, events]) => `<h4 class="sec-subhead">${escapeHtml(dayHeading(key))}</h4><ul class="sec-list">${events.map((event) => row(event, now)).join("")}</ul>`).join("")}`;
}

// ------------------------------------------------------ Incidents page --

/**
 * view: { open: open-incidents response, status: detection/status response,
 *         accepted, closed, events: responses for the collapsed sections
 *         (null until opened), expanded: Set of open section ids, now }
 */
export function renderSecurityIncidents(view = {}) {
  const now = isNumber(view.now) ? view.now : Date.now();
  const expanded = view.expanded instanceof Set ? view.expanded : new Set();
  const open = view.open;
  const header = (response) => {
    const at = securityTime(response?.lastGoodAt);
    const age = at === null ? "engine data: none yet" : `engine data ${securityAge(at, now)} ago`;
    return `<header class="sec-header"><div><span class="section-kicker">Security</span><h2>Incidents</h2></div><div class="sec-header__meta"><span class="sec-age">${escapeHtml(age)}</span></div></header>`;
  };
  if (!open) return `<div class="sec-page"><div class="sec-card sec-loading">Loading incidents…</div></div>`;
  if (open.reason === "NOT_CONFIGURED") return `<div class="sec-page">${header(null)}${connectCard()}</div>`;

  const engine = engineOf(open);
  const outage = outageBanner(open, null, now);
  if (!engine || !Array.isArray(engine.items)) return `<div class="sec-page">${header(open)}${outage}</div>`;

  const health = detectionHealth(view.status);
  // With the page banner up, the cards below sit under it and don't repeat it.
  const covered = Boolean(outage);
  const count = openCount(engine);
  const cut = cutNote(engine);
  const openList = rows(engine.items, (incident) => incidentRow(incident, health, now), emptyOpenText(view.status, health));

  const accepted = detailsSection(SECTION_IDS.accepted, countTitle("Accepted", view.accepted),
    sectionBody(view.accepted, (body, empty) => rows(body.items, (incident) => incidentRow(incident, health, now), empty), { what: "accepted incidents", empty: "No accepted incidents.", now, covered }),
    { open: expanded.has(SECTION_IDS.accepted) });
  const closed = detailsSection(SECTION_IDS.closed, "Closed",
    sectionBody(view.closed, (body, empty) => {
      const moreButton = isNumber(body.total) && body.total > body.items.length
        ? `<button class="button button--small" type="button" data-security-action="incidents-more">Show more</button>`
        : "";
      return `${rows(body.items, (incident) => incidentRow(incident, health, now, { closed: true }), empty)}${moreButton}`;
    }, { what: "closed incidents", empty: "No closed incidents.", now, covered }),
    { open: expanded.has(SECTION_IDS.closed) });
  const events = detailsSection(SECTION_IDS.events, "Low-priority events (7 days)",
    sectionBody(view.events, (body) => eventsBody(body, now), { what: "low-priority events", empty: "", now, covered }),
    { open: expanded.has(SECTION_IDS.events) });

  return `<div class="sec-page sec-page--incidents">
    ${header(open)}
    ${outage || (health.known ? blindBanner(health, now) : "")}
    <section class="sec-card" data-security-section="open-incidents" aria-labelledby="sec-open-incidents-title">
      <h3 id="sec-open-incidents-title">${escapeHtml(isNumber(count) ? `Open (${count})` : "Open")}</h3>
      ${cut ? `<p class="sec-muted">${escapeHtml(`The list is cut short: ${cut}.`)}</p>` : ""}
      ${openList}
    </section>
    ${renderEdgeIncidentsSection(view.status, now, { expanded })}
    ${detectionCard(view.status, now, { covered })}
    ${accepted}
    ${closed}
    ${events}
    <p class="sec-note">${escapeHtml("Accept and \"I added this\" are done on the engine's admin page.")}</p>
  </div>`;
}

// ---------------------------------------------------- Incident detail --

function field(label, value) {
  return value ? `<li class="sec-row"><div><strong>${escapeHtml(label)}</strong><span>${escapeHtml(value)}</span></div></li>` : "";
}

/**
 * view: { detail: incidents/<id> response | null, item?: the list row (shown
 *         while the detail loads), status?: detection/status response,
 *         gone?: true when the engine no longer lists it, now }
 */
export function renderIncidentDetail(view = {}) {
  const now = isNumber(view.now) ? view.now : Date.now();
  const detail = view.detail;
  const gone = view.gone === true || detail?.upstreamStatus === 404;
  const engine = gone ? null : engineOf(detail);
  const incident = engine ?? view.item ?? null;
  const stateWord = lookup(STATE_LABELS, incident?.state) || "State unknown";
  const head = `<header class="modal-card__header sec-detail__header"><div><span class="section-kicker">${escapeHtml(`Incident · ${stateWord}`)}</span><h2 id="security-detail-title" tabindex="-1">${escapeHtml(text(incident?.title, "Incident"))}</h2><p>${escapeHtml(machinesText(incident?.assets))}</p></div><button class="icon-button" type="button" data-action="close-modal" aria-label="Close">${icon("x")}</button></header>`;
  if (gone) {
    return `${head}<div class="modal-card__body sec-detail__body"><div class="sec-banner" role="status"><div><strong>This incident is no longer listed by the engine.</strong></div></div></div>`;
  }
  if (!engine) {
    const failed = detail && detail.available === false;
    return `${head}<div class="modal-card__body sec-detail__body">${failed ? outageBanner(detail, null, now) : `<p class="sec-muted">Loading the incident…</p>`}</div>`;
  }

  const badge = notificationBadge(engine, detectionHealth(view.status));
  const names = list(engine.assets).map((asset) => text(asset?.assetName, text(asset?.assetKey, "Unknown machine")));
  const timeline = list(engine.timeline)
    .map((entry, index) => ({ entry, index }))
    .sort((left, right) => (securityTime(right.entry?.at) ?? -Infinity) - (securityTime(left.entry?.at) ?? -Infinity) || right.index - left.index)
    .map(({ entry }) => entry);
  const admin = engine.state !== "open"
    ? ""
    : engine.wayKey
      ? `<p class="sec-note">Confirm it on the engine&#039;s admin page with <strong>I added this</strong>.</p>`
      : `<p class="sec-note">${escapeHtml("You can accept it on the engine's admin page.")}</p>`;

  return `${head}<div class="modal-card__body sec-detail__body">
    ${detail.available === false ? outageBanner(detail, null, now) : ""}
    <section class="sec-detail__section"><h3>What happened</h3><ul class="sec-list">
      ${field("Machines", names.length ? names.join(", ") : "unknown")}
      ${field("Route", wayKeyText(engine.wayKey))}
      ${field("Opened", securityClock(engine.openedAt, now))}
      ${field("Last event", securityClock(engine.lastEventAt, now))}
      ${engine.state === "open" ? "" : field("Closed", isNumber(engine.closedAt) ? securityClock(engine.closedAt, now) : "")}
      ${field("Close reason", closeReasonText(engine.closeReason))}
    </ul>
    ${engine.unknownReason ? `<p class="sec-item__note">Unknown: ${escapeHtml(engine.unknownReason)}</p>` : ""}
    <div class="sec-item__chips">${chip(badge.label, badge.tone)}</div>
    ${admin}</section>
    <section class="sec-detail__section"><h3>Timeline</h3>
      ${rows(timeline, (entry) => `<li class="sec-row"><div><strong>${escapeHtml(securityClock(entry?.at, now))} ${escapeHtml(text(entry?.assetName, ""))}</strong><span>${escapeHtml(text(entry?.summary, "no summary"))}</span></div></li>`, "No timeline entries.")}
      ${list(engine.timeline).length >= TIMELINE_CAP ? `<p class="sec-muted">${escapeHtml("Older timeline entries aren't shown.")}</p>` : ""}
    </section>
  </div>`;
}
