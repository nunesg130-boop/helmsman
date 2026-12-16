// Security workspace: Overview and In Depth over the owner-only security API
// (/api/v2/security/*). Every response carries { available, reason,
// fetchedAt, lastGoodAt, engine }; the plan response also carries `marks`
// (the owner's done-marks, or null when they can't be read) and `alerts`.
//
// The render functions are pure: they take the API responses and return
// escaped markup, so they can be tested without a browser. The controller
// fetches, polls the plan while the workspace is visible, and handles the
// owner's taps. Nothing here guesses: a value the engine didn't give shows
// as "unknown", stale data is always under a banner, and a done-mark is
// never shown as fixed.

import { escapeOperationsHtml as escapeHtml } from "./operations-views.js";
// Circular with security-incidents.js and security-edge.js: allowed only because no module
// uses the other's bindings while it is being evaluated (no top-level calls).
import {
  SECURITY_OPEN_INCIDENTS_PATH,
  renderIncidentDetail,
  renderIncidentsOverviewLine,
  renderSecurityIncidents
} from "./security-incidents.js";
import { copyCommand, renderEdgeCard } from "./security-edge.js";
import {
  PATCHING_FOLDS,
  SECURITY_PATCHING_PATH,
  renderPatchPreview,
  renderPatchingOverviewLine,
  renderSecurityPatching
} from "./security-patching.js";

// Shared with security-incidents.js.
export { escapeHtml };

export const SECURITY_POLL_MS = 60_000;
export const SECURITY_FINDINGS_PAGE_SIZE = 20;
export const SECURITY_IN_DEPTH_SECTIONS = Object.freeze([
  Object.freeze({ id: "machines", label: "Machines" }),
  Object.freeze({ id: "routes", label: "Public routes" }),
  Object.freeze({ id: "images", label: "Container images" }),
  Object.freeze({ id: "unknowns", label: "Unknowns" }),
  Object.freeze({ id: "holds", label: "Exclusions & accepted risks" })
]);

const TIER_LABELS = Object.freeze({ 1: "Fix now", 2: "This week", 3: "Routine updates" });
const TIER_TONES = Object.freeze({ 1: "danger", 2: "warning", 3: "neutral" });
const EFFORT_LABELS = Object.freeze({ quick: "Quick", work: "Takes work" });
// Marks that mean "the owner did their part; a scan has yet to say so".
const WAITING_MARKS = new Set(["waiting", "updated-upstream"]);
const MARK_TONES = Object.freeze({
  waiting: "info",
  "updated-upstream": "info",
  confirmed: "success",
  contradicted: "danger",
  lapsed: "warning",
  other: "neutral"
});
const HOLD_LABELS = Object.freeze({ exclusion: "Excluded", acceptance: "Accepted risk", hold: "Version hold" });
const FIX_LABELS = Object.freeze({
  "fix-available-not-applied": "fix available",
  "no-fix-exists": "no fix yet",
  unknown: "fix status unknown"
});
const ENTRY_LABELS = Object.freeze({ forward: "router → Caddy", "tunnel-via-caddy": "tunnel → Caddy", "tunnel-direct": "tunnel" });
const EXPOSURE_ORDER = Object.freeze({ internet: 0, unknown: 1, lan: 2 });

// Plain-words versions of the broker's reason codes.
const REASON_TEXT = Object.freeze({
  UNREACHABLE: "Helmsman can't reach the engine.",
  UNAUTHORIZED: "The engine refused Helmsman's token.",
  TLS_PIN_MISMATCH: "The engine's certificate doesn't match the saved fingerprint.",
  PIN_NOT_CONFIGURED: "No certificate fingerprint is saved for the engine.",
  TOO_LARGE: "The engine sent more data than Helmsman accepts.",
  UPSTREAM_ERROR: "The engine returned an error.",
  ENGINE_ERROR: "Something went wrong reading the engine.",
  CREDENTIAL_NOT_CONFIGURED: "No engine token is saved.",
  CREDENTIAL_STORE_UNAVAILABLE: "Helmsman can't read its saved engine token right now.",
  BROKER_BUSY: "Helmsman is busy; it will try again shortly."
});

// Own-key lookup in a fixed table: an engine value such as "__proto__" or
// "constructor" never reaches an inherited property. Unknown keys give null.
const lookup = (table, key) => (typeof key === "string" || typeof key === "number") && Object.hasOwn(table, key) ? table[key] : null;

const defaultIcon = (name) => `<svg aria-hidden="true"><use href="#icon-${name}"></use></svg>`;

// ---------------------------------------------------------------- words --

const isNumber = (value) => typeof value === "number" && Number.isFinite(value);
const known = (value) => (isNumber(value) ? String(value) : "unknown");
const plural = (count, word, many = `${word}s`) => (isNumber(count) ? `${count} ${count === 1 ? word : many}` : `unknown ${many}`);
const text = (value, fallback = "unknown") => (typeof value === "string" && value.trim() ? value : fallback);
const list = (value) => (Array.isArray(value) ? value : []);
const capitalize = (value) => (value ? value.charAt(0).toUpperCase() + value.slice(1) : value);
const checkName = (value) => text(value).replaceAll("_", " ");

export function securityTierLabel(tier) {
  return lookup(TIER_LABELS, tier) || "Tier unknown";
}

export function securityEffortLabel(effort) {
  return lookup(EFFORT_LABELS, effort) || "Effort unknown";
}

/** "caddy", "docker-host · sonarr", "biz-site · shop.example.com". */
export function securityTargetLabel(target) {
  const name = text(target?.assetName, "Unknown machine");
  const detail = target?.container || (target?.checkId ? target?.hostname : null);
  return detail ? `${name} · ${detail}` : name;
}

function sumOf(entries, field) {
  let total = 0;
  for (const entry of entries) {
    const value = entry?.counts?.[field];
    if (!isNumber(value)) return null;
    total += value;
  }
  return total;
}

// A time from the browser API as epoch milliseconds, or null. The engine's own
// times (computedAt, expiresAt, evidenceAt) are epoch ms; Helmsman's cache
// times (fetchedAt, lastGoodAt) are ISO strings. Both are accepted here.
export function securityTime(value) {
  if (isNumber(value)) return value;
  if (typeof value === "string" && value) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function securityAge(value, now) {
  const at = securityTime(value);
  if (at === null) return "unknown";
  const minutes = Math.max(0, Math.round((now - at) / 60_000));
  if (minutes < 1) return "less than a minute";
  if (minutes < 120) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} hours`;
  return `${Math.round(hours / 24)} days`;
}

export function securityClock(value, now) {
  const at = securityTime(value);
  if (at === null) return "an unknown time";
  const date = new Date(at);
  const time = date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  if (new Date(now).toDateString() === date.toDateString()) return time;
  return `${date.toLocaleDateString(undefined, { month: "short", day: "numeric" })}, ${time}`;
}

function dateOnly(value) {
  const at = securityTime(value);
  if (at === null) return "unknown";
  return new Date(at).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

function reasonText(reason) {
  return lookup(REASON_TEXT, reason) || (reason ? "Helmsman's connection rules blocked the request." : "");
}

// Counts on a plan item, in plain words. A check item has no vulnerability
// counts: showing zeros would read as "scanned and clean".
function exploitedText(item) {
  if (item?.kind === "check") return "";
  const kev = item?.counts?.kev;
  if (!isNumber(kev)) return "exploited: unknown";
  const unknown = item?.counts?.kevUnknown;
  if (kev === 0) return isNumber(unknown) && unknown > 0 ? `exploited: ${unknown} unknown` : "";
  return `${kev} exploited`;
}

function countsSentence(counts, kevCves = []) {
  if (!counts) return "Finding counts unknown";
  const parts = [plural(counts.findings, "finding"), plural(counts.packages, "package")];
  if (!isNumber(counts.kev)) parts.push("exploited status unknown");
  else if (counts.kev > 0) parts.push(`${counts.kev} being exploited${kevCves.length ? ` (${kevCves.slice(0, 3).join(", ")}${kevCves.length > 3 ? ", …" : ""})` : ""}`);
  if (isNumber(counts.kevUnknown) && counts.kevUnknown > 0) parts.push(`${counts.kevUnknown} with exploited status unknown`);
  if (isNumber(counts.likely) && counts.likely > 0) parts.push(`${counts.likely} likely to be attacked`);
  if (!isNumber(counts.likely)) parts.push("attack likelihood unknown");
  return capitalize(parts.join(", "));
}

// ------------------------------------------------------------ fragments --

export function chip(label, tone = "neutral") {
  return `<span class="sec-chip is-${tone}">${escapeHtml(label)}</span>`;
}

function engineOf(response) {
  return response && typeof response === "object" ? response.engine ?? null : null;
}

function unavailableNote(response, what) {
  if (!response) return `<p class="sec-muted">Loading ${escapeHtml(what)}…</p>`;
  if (response.reason === "NOT_CONFIGURED") return `<p class="sec-muted">No security engine is connected.</p>`;
  return `<p class="sec-muted">${escapeHtml(capitalize(what))}: unknown. ${escapeHtml(reasonText(response.reason))}</p>`;
}

export function outageBanner(response, engine, now) {
  const unavailable = response?.available === false;
  const stale = engine?.stale === true;
  if (!unavailable && !stale) return "";
  // Unavailable: when Helmsman last read the engine successfully (ISO from the
  // cache), else the plan's own computedAt. Stale: the plan's computedAt.
  const since = unavailable
    ? securityTime(response.lastGoodAt) ?? securityTime(response.fetchedAt) ?? securityTime(engine?.computedAt)
    : securityTime(engine?.computedAt);
  const headline = since !== null
    ? `Security engine not reporting since ${securityClock(since, now)}. Everything below may be out of date.`
    : "Security engine not reporting. Helmsman has no earlier data to show.";
  const detail = unavailable ? reasonText(response.reason) : "The engine answers, but its last full check is too old.";
  return `<div class="sec-banner" role="status"><span class="sec-banner__icon">${defaultIcon("shield")}</span><div><strong>${escapeHtml(headline)}</strong>${detail ? `<span>${escapeHtml(detail)}</span>` : ""}</div></div>`;
}

export function connectCard() {
  return `<section class="sec-card sec-connect" aria-labelledby="sec-connect-title">
    <span class="sec-connect__icon">${defaultIcon("shield")}</span>
    <div><h3 id="sec-connect-title">Connect the security engine</h3>
    <p>This page shows what to fix on your machines once Helmsman is connected to your security engine. Add it under Infrastructure → Connectors.</p></div>
    <button class="button button--primary" type="button" data-action="switch-workspace" data-workspace="infrastructure" data-workspace-route="connectors">Open Connectors</button>
  </section>`;
}

function header(engine, response, now) {
  const age = isNumber(engine?.computedAt) ? `engine data ${securityAge(engine.computedAt, now)} ago` : "engine data: none yet";
  const alerts = response?.alerts;
  // Only NO_NOTIFY names Home Assistant as the cause; any other "off" is
  // unavailable, never a guessed reason.
  const alertsNote = alerts?.off !== true
    ? ""
    : alerts.reason === "NO_NOTIFY"
      ? "Alerts are off (no Home Assistant notify set up)"
      : "Alerts are unavailable right now";
  return `<header class="sec-header">
    <div><span class="section-kicker">Security</span><h2>What to fix</h2></div>
    <div class="sec-header__meta"><span class="sec-age">${escapeHtml(age)}</span>${alertsNote ? `<span class="sec-alerts-off">${escapeHtml(alertsNote)}</span>` : ""}</div>
  </header>`;
}

function postureLine(posture) {
  if (posture?.state === "scored") {
    return `Posture: scored ${known(posture.confirmed)} (worst case ${known(posture.pessimistic)})`;
  }
  if (posture?.state === "incomplete") {
    const first = list(posture.incompleteReasons).find((reason) => typeof reason === "string" && reason);
    return `Posture: incomplete. ${first ? capitalize(first) : "Reason unknown"}`;
  }
  return "Posture: unknown";
}

function markBadge(mark) {
  if (!mark) return "";
  return chip(text(mark.message, "Marked done"), lookup(MARK_TONES, mark.state) || "neutral");
}

// marksUnknown: the done-marks could not be read, so the row says so rather
// than looking unmarked.
function itemRow(item, mark, { marksUnknown = false } = {}) {
  const exploited = exploitedText(item);
  const tierLabel = lookup(TIER_LABELS, item?.tier);
  const tier = tierLabel ? chip(tierLabel, lookup(TIER_TONES, item?.tier) || "neutral") : chip("Tier unknown");
  return `<li><button class="sec-item" type="button" data-security-action="open-item" data-security-item="${escapeHtml(item?.id)}">
    <span class="sec-item__main">
      <strong class="sec-item__label">${escapeHtml(securityTargetLabel(item?.target))}</strong>
      <span class="sec-item__action">${escapeHtml(text(item?.action, "action unknown"))}</span>
      <span class="sec-item__why">${escapeHtml(text(item?.why, "reason unknown"))}</span>
      ${item?.state === "unverified" ? `<span class="sec-item__note">Unverified: ${escapeHtml(text(item.stateReason, "reason not recorded"))}</span>` : ""}
    </span>
    <span class="sec-item__chips">${tier}${chip(securityEffortLabel(item?.effort), item?.effort === "quick" ? "accent" : "neutral")}${exploited ? chip(exploited, isNumber(item?.counts?.kev) && item.counts.kev > 0 ? "danger" : "neutral") : ""}${marksUnknown ? chip("done mark unknown", "warning") : markBadge(mark)}</span>
    <span class="sec-item__chevron">${defaultIcon("chevron")}</span>
  </button></li>`;
}

export function detailsSection(id, title, body, { open = false, className = "" } = {}) {
  return `<details class="sec-card sec-fold ${className}" data-security-section="${id}"${open ? " open" : ""}><summary class="sec-fold__summary"><span>${escapeHtml(title)}</span>${defaultIcon("chevron")}</summary><div class="sec-fold__body">${body}</div></details>`;
}

export function rows(items, render, empty) {
  return items.length ? `<ul class="sec-list">${items.map(render).join("")}</ul>` : `<p class="sec-muted">${escapeHtml(empty)}</p>`;
}

function waitingRow(entry) {
  return `<li class="sec-row"><div><strong>${escapeHtml(securityTargetLabel(entry?.target))}</strong><span>${escapeHtml(countsSentence(entry?.counts, list(entry?.kevCves)))}</span></div><span class="sec-row__aside">No fix released yet</span></li>`;
}

function sinceRow(entry, kind) {
  const detail = kind === "new"
    ? text(entry?.action, "action unknown")
    : kind === "escalated"
      ? `now ${securityTierLabel(entry?.tier)}`
      : text(entry?.resolution, "resolved");
  return `<li class="sec-row"><div><strong>${escapeHtml(securityTargetLabel(entry?.target))}</strong><span>${escapeHtml(detail)}</span></div></li>`;
}

function sinceLastWeek(since, expanded) {
  if (!since) {
    return `<section class="sec-card sec-since" data-security-section="since"><h3>Since last week</h3><p class="sec-muted">Unknown: the engine didn't say what changed.</p></section>`;
  }
  const groups = [
    { id: "since-new", key: "new", title: "New" },
    { id: "since-escalated", key: "escalated", title: "Got worse" },
    { id: "since-resolved", key: "resolved", title: "Resolved" }
  ];
  const count = (key) => (Array.isArray(since[key]) ? since[key].length : null);
  const line = `${known(count("new"))} new · ${known(count("escalated"))} got worse · ${known(count("resolved"))} resolved`;
  return `<section class="sec-card sec-since" data-security-section="since"><h3>Since last week</h3><p class="sec-since__line">${escapeHtml(line)}</p>
    ${groups.map(({ id, key, title }) => detailsSection(id, `${title} (${known(count(key))})`, rows(list(since[key]), (entry) => sinceRow(entry, key), "None."), { open: expanded.has(id), className: "sec-fold--inner" })).join("")}
  </section>`;
}

function holdsCounts(holdsResponse) {
  const engine = engineOf(holdsResponse);
  if (!engine || !Array.isArray(engine.items)) return null;
  const active = engine.items.filter((hold) => hold?.expired !== true);
  return {
    excluded: active.filter((hold) => hold?.kind === "exclusion").length,
    accepted: active.filter((hold) => hold?.kind === "acceptance").length,
    held: active.filter((hold) => hold?.kind === "hold").length,
    expiring: active.filter((hold) => hold?.expiringSoon === true)
  };
}

function hiddenLine(routine, waiting, holdsResponse) {
  const routineFindings = sumOf(routine, "findings");
  const waitingFindings = sumOf(waiting, "findings");
  const holdCounts = holdsCounts(holdsResponse);
  const holdText = holdCounts
    ? `${holdCounts.excluded} excluded, ${holdCounts.accepted} accepted ${holdCounts.accepted === 1 ? "risk" : "risks"} and ${holdCounts.held} version ${holdCounts.held === 1 ? "hold" : "holds"} (see In Depth).`
    : "Excluded or accepted: unknown.";
  return `<p class="sec-hidden" data-security-section="hidden">Not in Do next, but counted: ${escapeHtml(`${known(routineFindings)} findings in Routine updates and ${known(waitingFindings)} in Waiting on a fix. ${holdText}`)}</p>`;
}

function expiringHolds(holdsResponse, now) {
  const counts = holdsCounts(holdsResponse);
  if (!counts || !counts.expiring.length) return "";
  return `<section class="sec-card" data-security-section="expiring"><h3>Ending within 7 days</h3>${rows(counts.expiring, (hold) => `<li class="sec-row"><div><strong>${escapeHtml(text(hold?.assetName, "Unknown machine"))} · ${escapeHtml(lookup(HOLD_LABELS, hold?.kind) || text(hold?.kind))}</strong><span>${escapeHtml(text(hold?.reason, "No reason recorded"))}</span></div><span class="sec-row__aside">ends ${escapeHtml(securityClock(hold?.expiresAt, now))}</span></li>`, "")}</section>`;
}

// ------------------------------------------------------------- Overview --

/**
 * view: { plan: /plan response | null, holds: /holds response | null,
 *         incidentsLine?: markup from renderIncidentsOverviewLine,
 *         edgeCard?: markup from renderEdgeCard,
 *         now: ms, expanded?: Set of open section ids }
 */
export function renderSecurityOverview(view = {}) {
  const now = isNumber(view.now) ? view.now : Date.now();
  const response = view.plan;
  const expanded = view.expanded instanceof Set ? view.expanded : new Set();
  if (!response) {
    return `<div class="sec-page"><div class="sec-card sec-loading">Loading security data…</div></div>`;
  }
  if (response.reason === "NOT_CONFIGURED") {
    return `<div class="sec-page">${header(null, null, now)}${connectCard()}</div>`;
  }
  const engine = engineOf(response);
  const banner = outageBanner(response, engine, now);
  // The incidents line has its own reads: it shows even when the plan can't.
  // The patching line also has its own read, and is "" when nothing needs you.
  const incidentsLine = `${typeof view.incidentsLine === "string" ? view.incidentsLine : ""}${typeof view.patchingLine === "string" ? view.patchingLine : ""}`;
  const incidentsCard = incidentsLine ? `<section class="sec-card sec-summary">${incidentsLine}</section>` : "";
  // The edge card also comes from detection status, so it shows without a plan.
  const edgeCard = typeof view.edgeCard === "string" ? view.edgeCard : "";
  if (!engine) {
    return `<div class="sec-page">${header(null, response, now)}${banner}${incidentsCard}${edgeCard}</div>`;
  }
  if (!isNumber(engine.computedAt)) {
    return `<div class="sec-page">${header(engine, response, now)}${incidentsCard}${edgeCard}<section class="sec-card sec-never"><p>The engine hasn't built a plan yet. This is not 'nothing to do'.</p></section></div>`;
  }

  const marks = response.marks && typeof response.marks === "object" ? response.marks : null;
  const markFor = (id) => (marks && Object.hasOwn(marks, id) ? marks[id] : null);
  const items = list(engine.items);
  const counts = engine.counts || {};
  const waitingForScan = marks ? items.filter((item) => WAITING_MARKS.has(markFor(item?.id)?.state)) : [];
  const waitingIds = new Set(waitingForScan.map((item) => item?.id));
  const doNext = items.filter((item) => (item?.tier === 1 || item?.tier === 2) && !waitingIds.has(item?.id));
  const routine = items.filter((item) => item?.tier !== 1 && item?.tier !== 2 && !waitingIds.has(item?.id));
  const waiting = list(engine.waiting);
  // Marks whose item has left the plan: confirmed fixed, or another outcome.
  const itemIds = new Set(items.map((item) => item?.id));
  const resolvedById = new Map(list(engine.sinceLastWeek?.resolved).map((entry) => [entry?.id, entry]));
  const outcomes = marks
    ? Object.entries(marks).filter(([id, mark]) => !itemIds.has(id) && !WAITING_MARKS.has(mark?.state))
    : [];

  const countLine = `${known(counts["fix-now"])} to fix now · ${known(counts["this-week"])} this week · ${known(counts.routine)} routine ${counts.routine === 1 ? "update" : "updates"}`;
  const doneBody = marks
    ? `${rows(waitingForScan, (item) => itemRow(item, markFor(item?.id)), "Nothing is waiting for a scan.")}${outcomes.length ? `<ul class="sec-list sec-outcomes">${outcomes.map(([id, mark]) => `<li class="sec-row"><div><strong>${escapeHtml(securityTargetLabel(resolvedById.get(id)?.target ?? { assetName: "An item you marked done" }))}</strong></div>${markBadge(mark)}</li>`).join("")}</ul>` : ""}`
    : `<p class="sec-muted">Can't show your done marks right now.</p>`;

  return `<div class="sec-page">
    ${header(engine, response, now)}
    ${banner}
    <section class="sec-card sec-summary">
      ${incidentsLine}
      <p class="sec-count-line">${escapeHtml(countLine)}</p>
      <p class="sec-posture">${escapeHtml(postureLine(engine.posture))}</p>
      ${marks ? "" : `<p class="sec-muted">Can't show your done marks right now.</p>`}
    </section>
    ${edgeCard}
    <section class="sec-card sec-do-next" data-security-section="do-next" aria-labelledby="sec-do-next-title">
      <h3 id="sec-do-next-title">Do next</h3>
      ${rows(doNext, (item) => itemRow(item, markFor(item?.id), { marksUnknown: !marks }), "Nothing to fix now or this week.")}
      ${engine.truncated ? `<p class="sec-muted">The list is cut short: the engine has more items than it sends here.</p>` : ""}
    </section>
    ${detailsSection("routine", `Routine updates (${routine.length})`, rows(routine, (item) => itemRow(item, markFor(item?.id), { marksUnknown: !marks }), "No routine updates."), { open: expanded.has("routine") })}
    <section class="sec-card" data-security-section="done"><h3>${marks ? `Done, waiting for a scan (${waitingForScan.length})` : "Done, waiting for a scan"}</h3>${doneBody}</section>
    ${detailsSection("waiting", `Waiting on a fix (${Array.isArray(engine.waiting) ? waiting.length : "unknown"})`, rows(waiting, waitingRow, "Nothing is waiting on a fix."), { open: expanded.has("waiting") })}
    ${sinceLastWeek(engine.sinceLastWeek, expanded)}
    ${hiddenLine(routine.concat(waitingForScan.filter((item) => item?.tier === 3)), waiting, view.holds)}
    ${expiringHolds(view.holds, now)}
  </div>`;
}

// ---------------------------------------------------------- Item detail --

function findingRow(finding) {
  const fix = finding?.fixedVersion ? `fixed in ${finding.fixedVersion}` : lookup(FIX_LABELS, finding?.fixState) || text(finding?.fixState, "fix status unknown");
  const kev = finding?.kev === true ? chip("Being exploited", "danger") : finding?.kev === false ? "" : chip("Exploited: unknown");
  const pkg = finding?.pkg ? `${text(finding.pkg.name)} ${text(finding.pkg.version, "")}`.trim() : "unknown package";
  return `<li class="sec-finding"><div><strong>${escapeHtml(text(finding?.cve))}</strong><span>${escapeHtml(pkg)}${finding?.container ? ` · ${escapeHtml(finding.container)}` : ""}</span></div><div class="sec-finding__chips">${chip(text(finding?.severity), finding?.severity === "critical" || finding?.severity === "high" ? "warning" : "neutral")}${chip(fix, finding?.fixedVersion ? "accent" : "neutral")}${kev}</div></li>`;
}

export function renderSecurityFindings(response, page, { empty = "No findings listed for this item.", pageAction = "findings-page" } = {}) {
  if (!response) return `<p class="sec-muted">Loading findings…</p>`;
  if (response.error) return `<p class="sec-muted">${escapeHtml(response.error)}</p>`;
  const engine = engineOf(response);
  const findings = engine?.findings ?? engine;
  if (!findings || !Array.isArray(findings.items)) return unavailableNote(response, "findings");
  const pageSize = isNumber(findings.pageSize) ? findings.pageSize : isNumber(findings.limit) ? findings.limit : SECURITY_FINDINGS_PAGE_SIZE;
  const total = findings.total;
  const pages = isNumber(total) ? Math.max(1, Math.ceil(total / pageSize)) : null;
  const current = Math.max(1, page || 1);
  const pager = pages && pages > 1
    ? `<nav class="sec-pager" aria-label="Findings pages"><button class="button button--small" type="button" data-security-action="${pageAction}" data-security-page="${current - 1}"${current <= 1 ? " disabled" : ""}>Previous</button><span>Page ${current} of ${pages}</span><button class="button button--small" type="button" data-security-action="${pageAction}" data-security-page="${current + 1}"${current >= pages ? " disabled" : ""}>Next</button></nav>`
    : "";
  return `${response.available === false ? `<p class="sec-muted">These may be out of date: ${escapeHtml(reasonText(response.reason))}</p>` : ""}<p class="sec-muted">${escapeHtml(isNumber(total) ? plural(total, "finding") : "Number of findings unknown")}</p>${rows(findings.items, findingRow, empty)}${pager}`;
}

function markArea(view) {
  const item = view.item;
  if (view.marksAvailable === false) return `<p class="sec-muted">Can't show your done marks right now.</p>`;
  const busy = view.busy ? " disabled" : "";
  const mark = view.mark;
  if (mark) {
    const again = mark.state === "contradicted" || mark.state === "lapsed"
      ? `<button class="button button--primary" type="button" data-security-action="mark-done" data-security-item="${escapeHtml(item?.id)}"${busy}>${defaultIcon("check")} Mark done again</button>`
      : "";
    return `<div class="sec-mark">${markBadge(mark)}<div class="button-row">${again}<button class="button" type="button" data-security-action="unmark" data-security-item="${escapeHtml(item?.id)}"${busy}>Undo</button></div></div>`;
  }
  return `<div class="sec-mark"><p class="sec-muted">Marking it done doesn't count as fixed. It stays counted until a scan confirms it.</p><button class="button button--primary" type="button" data-security-action="mark-done" data-security-item="${escapeHtml(item?.id)}"${busy}>${defaultIcon("check")} Mark done</button></div>`;
}

/**
 * view: { item, mark, marksAvailable, detail: /plan/:id response | null,
 *         page, busy?, gone?, stale?, now }
 */
export function renderSecurityItemDetail(view = {}) {
  const item = view.item;
  const kevCves = Array.isArray(item?.kevCves) ? item.kevCves : null;
  const kevBody = item?.kind === "check"
    ? "Not a vulnerability item."
    : kevCves === null ? "unknown" : kevCves.length ? null : isNumber(item?.counts?.kev) ? "None known." : "unknown";
  return `<header class="modal-card__header sec-detail__header"><div><span class="section-kicker">${escapeHtml(securityTierLabel(item?.tier))} · ${escapeHtml(securityEffortLabel(item?.effort))}</span><h2 id="security-detail-title" tabindex="-1">${escapeHtml(securityTargetLabel(item?.target))}</h2><p>${escapeHtml(text(item?.action, "action unknown"))}</p></div><button class="icon-button" type="button" data-action="close-modal" aria-label="Close">${defaultIcon("x")}</button></header>
  <div class="modal-card__body sec-detail__body">
    ${view.gone ? `<div class="sec-banner" role="status"><div><strong>This item is no longer in the plan.</strong><span>A scan changed it since you opened it.</span></div></div>` : ""}
    ${view.stale ? `<div class="sec-banner" role="status"><div><strong>This may be out of date.</strong><span>The security engine isn't reporting current data.</span></div></div>` : ""}
    <section class="sec-detail__section"><h3>Why it's on the list</h3><p>${escapeHtml(text(item?.why, "reason unknown"))}</p>${item?.state === "unverified" ? `<p class="sec-item__note">Unverified: ${escapeHtml(text(item.stateReason, "reason not recorded"))}</p>` : ""}${item?.kind === "check" ? "" : `<p class="sec-muted">${escapeHtml(countsSentence(item?.counts, kevCves || []))}</p>`}</section>
    <section class="sec-detail__section"><h3>Flaws attackers are using (KEV)</h3>${kevBody === null ? `<ul class="sec-cves">${kevCves.map((cve) => `<li>${escapeHtml(cve)}</li>`).join("")}</ul>` : `<p class="sec-muted">${escapeHtml(kevBody)}</p>`}</section>
    <section class="sec-detail__section"><h3>Done?</h3>${view.gone ? "" : markArea(view)}</section>
    <section class="sec-detail__section" data-security-findings><h3>Findings</h3>${item?.kind === "check" ? `<p class="sec-muted">This item is a setting to change, not a list of vulnerabilities.</p>` : renderSecurityFindings(view.detail, view.page)}</section>
  </div>`;
}

// -------------------------------------------------------------- In Depth --

function sectionNav(active) {
  return `<nav class="sec-tabs" aria-label="In Depth sections">${SECURITY_IN_DEPTH_SECTIONS.map(({ id, label }) => `<button type="button" class="sec-tab${id === active ? " is-active" : ""}" data-security-action="in-depth-section" data-security-section-id="${id}" aria-pressed="${id === active}">${escapeHtml(label)}</button>`).join("")}</nav>`;
}

function stateCounts(counts) {
  if (!counts) return "check results unknown";
  return [
    `${known(counts.issue)} ${counts.issue === 1 ? "issue" : "issues"}`,
    `${known(counts.unknown)} unknown`,
    `${known(counts.ok)} ok`
  ].join(" · ");
}

function itemsByAsset(planResponse) {
  const map = new Map();
  for (const item of list(engineOf(planResponse)?.items)) {
    const key = item?.target?.assetKey;
    if (!key) continue;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(item);
  }
  return map;
}

function machinesSection(view) {
  const response = view.sections?.machines;
  const engine = engineOf(response);
  if (!engine || !Array.isArray(engine.items)) return unavailableNote(response, "machines");
  const byAsset = itemsByAsset(view.plan);
  const worstTier = (key) => Math.min(4, ...list(byAsset.get(key)).map((item) => (isNumber(item?.tier) ? item.tier : 4)));
  const machines = [...engine.items].sort((left, right) => (
    worstTier(left?.assetKey) - worstTier(right?.assetKey)
    || (right?.counts?.issue ?? 0) - (left?.counts?.issue ?? 0)
    || String(left?.name ?? "").localeCompare(String(right?.name ?? ""))
  ));
  const more = isNumber(engine.total) && engine.total > engine.items.length
    ? `<p class="sec-muted">Showing ${engine.items.length} of ${engine.total} machines.</p>`
    : "";
  return `${more}${rows(machines, (machine) => {
    const items = list(byAsset.get(machine?.assetKey));
    const kev = sumOf(items, "kev");
    const tier = worstTier(machine?.assetKey);
    return `<li><button class="sec-item" type="button" data-security-action="open-machine" data-security-machine="${escapeHtml(machine?.assetKey)}">
      <span class="sec-item__main"><strong class="sec-item__label">${escapeHtml(text(machine?.name, text(machine?.assetKey)))}</strong><span class="sec-item__why">${escapeHtml(stateCounts(machine?.counts))}</span></span>
      <span class="sec-item__chips">${lookup(TIER_LABELS, tier) ? chip(lookup(TIER_LABELS, tier), lookup(TIER_TONES, tier) || "neutral") : ""}${chip(plural(items.length, "plan item"))}${items.length ? chip(isNumber(kev) ? `${kev} exploited` : "exploited: unknown", kev ? "danger" : "neutral") : ""}${machine?.class ? chip(machine.class) : ""}</span>
      <span class="sec-item__chevron">${defaultIcon("chevron")}</span>
    </button></li>`;
  }, "The engine lists no machines.")}`;
}

function routesSection(view) {
  const response = view.sections?.routes;
  const engine = engineOf(response);
  if (!engine) return unavailableNote(response, "public routes");
  if (engine.configured === false) return `<p class="sec-muted">The engine isn't set up to map public routes.</p>`;
  if (!Array.isArray(engine.services)) {
    return `<p class="sec-muted">Unknown: the exposure map is ${escapeHtml(text(engine.status))}. This is not 'nothing is exposed'.</p>`;
  }
  const services = [...engine.services].sort((left, right) => (
    (lookup(EXPOSURE_ORDER, left?.exposure) ?? 1) - (lookup(EXPOSURE_ORDER, right?.exposure) ?? 1)
    || String(left?.hostname ?? "").localeCompare(String(right?.hostname ?? ""))
  ));
  const gateText = (gate) => (gate === "unknown" || !gate ? "login gate not verified" : gate === "none" ? "no login" : `login: ${gate}`);
  const routeRows = rows(services, (route) => {
    const paths = list(route?.paths).map((path) => `${lookup(ENTRY_LABELS, path?.entry) || text(path?.entry)}${path?.reachable === true ? "" : path?.reachable === false ? " (blocked)" : " (unknown)"}`);
    const behind = route?.upstream ? `${route.upstream} → ${text(route.assetName, "unknown machine")}` : text(route?.assetName);
    const tone = route?.exposure === "internet" ? "danger" : route?.exposure === "lan" ? "neutral" : "warning";
    return `<li class="sec-row sec-row--stack"><div><strong>${escapeHtml(text(route?.hostname))}${route?.path ? escapeHtml(route.path) : ""}</strong><span>${escapeHtml(`Entry: ${paths.length ? paths.join(", ") : "none"}`)}</span><span>${escapeHtml(`Behind it: ${behind}`)} · ${escapeHtml(route?.listening === true ? "listening" : route?.listening === false ? "not listening" : "listening: unknown")}</span></div><div class="sec-item__chips">${chip(route?.exposure === "internet" ? "reachable from the internet" : route?.exposure === "lan" ? "home network only" : `exposure: ${text(route?.exposure)}`, tone)}${chip(gateText(route?.gate), route?.gate === "none" ? "danger" : route?.gate === "unknown" ? "warning" : "neutral")}</div></li>`;
  }, "The engine found no public routes.");
  const problems = Array.isArray(engine.problems)
    ? rows(engine.problems, (problem) => `<li class="sec-row"><div><strong>${escapeHtml(text(problem?.hostname, text(problem?.kind)))}</strong><span>${escapeHtml(text(problem?.reason, "reason unknown"))}</span></div></li>`, "No route problems.")
    : `<p class="sec-muted">Route problems: unknown.</p>`;
  return `${routeRows}<h4 class="sec-subhead">Route problems</h4>${problems}`;
}

function imagesSection(view) {
  const response = view.sections?.images;
  const engine = engineOf(response);
  if (!engine) return unavailableNote(response, "container images");
  if (engine.configured === false) return `<p class="sec-muted">The engine isn't set up to scan container images.</p>`;
  if (!engine.db || !Array.isArray(engine.hosts)) {
    return `<p class="sec-muted">Unknown: no image results yet. This is not 'no vulnerabilities'.</p>`;
  }
  const dbNote = engine.db.stale ? `<p class="sec-muted">The scanner's database is out of date, so image results are unknown.</p>` : "";
  const hosts = engine.hosts.map((host) => {
    const images = list(host?.images);
    const listing = host?.listing === "ok" ? "" : `<p class="sec-muted">Container list: ${escapeHtml(text(host?.listing))}</p>`;
    return `<h4 class="sec-subhead">${escapeHtml(text(host?.assetName, "Unknown machine"))}</h4>${listing}${rows(images, (image) => {
      const scanned = image?.status === "scanned";
      const imageCounts = image?.counts;
      const summary = imageCounts
        ? `${known(imageCounts.total)} findings (${known(imageCounts.critical)} critical, ${known(imageCounts.high)} high)`
        : "findings: unknown";
      const kev = imageCounts ? (isNumber(imageCounts.kev) ? `${imageCounts.kev} exploited` : "exploited: unknown") : "";
      return `<li class="sec-row sec-row--stack"><div><strong>${escapeHtml(text(image?.container))}</strong><span class="sec-wrap">${escapeHtml(text(image?.imageRef))}</span><span>${escapeHtml(summary)}</span>${scanned ? "" : `<span class="sec-item__note">${escapeHtml(`Not scanned (${text(image?.status)}): ${text(image?.reason, "reason not recorded")}`)}</span>`}</div><div class="sec-item__chips">${chip(scanned ? "scanned" : text(image?.status), scanned ? "neutral" : "warning")}${kev ? chip(kev, imageCounts?.kev ? "danger" : "neutral") : ""}</div></li>`;
    }, "No containers listed.")}`;
  }).join("");
  return `${dbNote}${hosts || `<p class="sec-muted">No container hosts listed.</p>`}`;
}

function unknownsSection(view) {
  const response = view.sections?.unknowns;
  const engine = engineOf(response);
  if (!engine || !Array.isArray(engine.items)) return unavailableNote(response, "unknowns");
  const more = isNumber(engine.total) && engine.total > engine.items.length ? `<p class="sec-muted">Showing ${engine.items.length} of ${engine.total}.</p>` : "";
  return `<p class="sec-muted">Things the engine couldn't determine. These are not counted as fine.</p>${more}${rows(engine.items, (entry) => `<li class="sec-row sec-row--stack"><div><strong>${escapeHtml(text(entry?.assetName, "Unknown machine"))} · ${escapeHtml(checkName(entry?.checkId))}</strong><span>${escapeHtml(text(entry?.reason, "reason not recorded"))}</span></div></li>`, "The engine lists nothing unknown.")}`;
}

function holdsSection(view, now) {
  const response = view.holds;
  const engine = engineOf(response);
  const note = `<p class="sec-note">Edit these in the engine's admin page for now.</p>`;
  if (!engine || !Array.isArray(engine.items)) return `${note}${unavailableNote(response, "exclusions and accepted risks")}`;
  const order = { acceptance: 0, exclusion: 1, hold: 2 };
  const holds = [...engine.items].sort((left, right) => (
    Number(right?.expiringSoon === true) - Number(left?.expiringSoon === true)
    || (lookup(order, left?.kind) ?? 3) - (lookup(order, right?.kind) ?? 3)
  ));
  return `${note}${rows(holds, (hold) => {
    const subject = hold?.kind === "hold"
      ? `${text(hold?.product)} ${text(hold?.version, "")}`.trim()
      : hold?.checkId ? checkName(hold.checkId) : "all findings";
    const ends = hold?.expired === true ? "ended" : isNumber(hold?.expiresAt) ? `ends ${dateOnly(hold.expiresAt)}` : hold?.expiresAt === null ? "no end date" : "end date unknown";
    return `<li class="sec-row sec-row--stack"><div><strong>${escapeHtml(text(hold?.assetName, "Unknown machine"))} · ${escapeHtml(subject)}</strong><span>${escapeHtml(text(hold?.reason, "No reason recorded"))}</span></div><div class="sec-item__chips">${chip(lookup(HOLD_LABELS, hold?.kind) || text(hold?.kind))}${chip(ends, hold?.expiringSoon ? "warning" : "neutral")}</div></li>`;
  }, "No exclusions or accepted risks.")}`;
}

/**
 * view: { plan, holds, sections: { machines, routes, images, unknowns }, now }
 * section: one of SECURITY_IN_DEPTH_SECTIONS ids.
 */
export function renderSecurityInDepth(view = {}, section = "machines") {
  const now = isNumber(view.now) ? view.now : Date.now();
  const active = SECURITY_IN_DEPTH_SECTIONS.some(({ id }) => id === section) ? section : "machines";
  const planResponse = view.plan;
  if (planResponse?.reason === "NOT_CONFIGURED") {
    return `<div class="sec-page">${header(null, null, now)}${connectCard()}</div>`;
  }
  const engine = engineOf(planResponse);
  const body = active === "machines"
    ? machinesSection(view)
    : active === "routes"
      ? routesSection(view)
      : active === "images"
        ? imagesSection(view)
        : active === "unknowns"
          ? unknownsSection(view)
          : holdsSection(view, now);
  const sectionResponse = active === "holds" ? view.holds : view.sections?.[active];
  const sectionBanner = sectionResponse?.available === false && sectionResponse?.engine
    ? outageBanner(sectionResponse, null, now)
    : "";
  const title = SECURITY_IN_DEPTH_SECTIONS.find(({ id }) => id === active).label;
  return `<div class="sec-page sec-page--in-depth">
    <header class="sec-header"><div><span class="section-kicker">Security</span><h2>In Depth</h2></div><div class="sec-header__meta"><span class="sec-age">${escapeHtml(isNumber(engine?.computedAt) ? `engine data ${securityAge(engine.computedAt, now)} ago` : "engine data: none yet")}</span></div></header>
    ${outageBanner(planResponse, engine, now)}
    ${sectionNav(active)}
    ${sectionBanner}
    <section class="sec-card" data-security-in-depth="${active}" aria-label="${escapeHtml(title)}"><h3>${escapeHtml(title)}</h3>${body}</section>
  </div>`;
}

// -------------------------------------------------------- Machine detail --

const FINDING_FILTERS = Object.freeze({
  severity: Object.freeze([["", "Any severity"], ["critical", "Critical"], ["high", "High"], ["medium", "Medium"], ["low", "Low"], ["unknown", "Unknown"]]),
  kev: Object.freeze([["", "Exploited or not"], ["true", "Being exploited"], ["false", "Not known exploited"]]),
  fix: Object.freeze([["", "Any fix state"], ["fix-available-not-applied", "Fix available"], ["no-fix-exists", "No fix yet"], ["unknown", "Fix status unknown"]])
});

function filterSelect(name, value) {
  return `<label class="sec-filter"><span class="sr-only">${escapeHtml(name)}</span><select data-security-filter="${name}">${FINDING_FILTERS[name].map(([option, label]) => `<option value="${escapeHtml(option)}"${option === (value || "") ? " selected" : ""}>${escapeHtml(label)}</option>`).join("")}</select></label>`;
}

/**
 * view: { key, machine: /in-depth/machine/:key response | null,
 *         findings: /in-depth/vulnerabilities response | null,
 *         filters: { severity, kev, fix }, page, plan, marks, now }
 */
export function renderSecurityMachineDetail(view = {}) {
  const machineEngine = engineOf(view.machine);
  const asset = machineEngine?.asset;
  const name = text(asset?.name, text(view.name, text(view.key)));
  const items = list(itemsByAsset(view.plan).get(view.key));
  const checks = Array.isArray(machineEngine?.checks) ? [...machineEngine.checks] : null;
  const stateOrder = { issue: 0, unknown: 1, ok: 2, not_applicable: 3, excluded: 4 };
  if (checks) checks.sort((left, right) => (lookup(stateOrder, left?.state) ?? 5) - (lookup(stateOrder, right?.state) ?? 5));
  const stateTone = { issue: "danger", unknown: "warning", ok: "success" };
  const findingsEngine = engineOf(view.findings);
  const filters = view.filters || {};
  return `<header class="modal-card__header sec-detail__header"><div><span class="section-kicker">Machine</span><h2 id="security-detail-title" tabindex="-1">${escapeHtml(name)}</h2><p>${escapeHtml(text(asset?.class, "type unknown"))}</p></div><button class="icon-button" type="button" data-action="close-modal" aria-label="Close">${defaultIcon("x")}</button></header>
  <div class="modal-card__body sec-detail__body">
    <section class="sec-detail__section"><h3>Plan items</h3>${rows(items, (item) => itemRow(item, view.marks && Object.hasOwn(view.marks, item?.id ?? "") ? view.marks[item.id] : null, { marksUnknown: !view.marks }), "No plan items for this machine.")}</section>
    <section class="sec-detail__section"><h3>Checks</h3>${checks ? rows(checks, (check) => `<li class="sec-row sec-row--stack"><div><strong>${escapeHtml(checkName(check?.checkId))}</strong><span>${escapeHtml(text(check?.reason, ""))}</span></div><div class="sec-item__chips">${chip(checkName(check?.state), lookup(stateTone, check?.state) || "neutral")}</div></li>`, "No checks recorded.") : unavailableNote(view.machine, "checks")}</section>
    <section class="sec-detail__section" data-security-findings><h3>Vulnerabilities</h3>
      <div class="sec-filters">${filterSelect("severity", filters.severity)}${filterSelect("kev", filters.kev)}${filterSelect("fix", filters.fix)}</div>
      ${findingsEngine?.kevStale && filters.kev ? `<p class="sec-muted">The KEV list is out of date, so this filter can't be applied.</p>` : ""}
      ${renderSecurityFindings(view.findings, view.page, { empty: "No vulnerabilities match.", pageAction: "machine-page" })}
    </section>
  </div>`;
}

// ------------------------------------------------------------ controller --

// The Security pages the controller draws; anything else falls back to Overview.
export const SECURITY_PAGE_ROUTES = Object.freeze(["overview", "in-depth", "security-incidents", "security-patching"]);
export const SECURITY_CLOSED_PAGE_SIZE = 50;
const STATUS_PATH = "/api/v2/security/detection/status";
const closedIncidentsPath = (page) => `/api/v2/security/incidents?state=closed&page=${page}&pageSize=${SECURITY_CLOSED_PAGE_SIZE}`;
// The Incidents page's collapsed sections: loaded the first time each opens.
const INCIDENT_FOLDS = Object.freeze({
  "incidents-accepted": Object.freeze({ key: "accepted", path: "/api/v2/security/incidents?state=accepted&page=1&pageSize=200" }),
  "incidents-closed": Object.freeze({ key: "closed", path: closedIncidentsPath(1) }),
  "incidents-events": Object.freeze({ key: "events", path: "/api/v2/security/detection/events?days=7&page=1&pageSize=200" })
});

// A failed request keeps the last answer the server gave, marked unavailable,
// so stale data stays under its banner rather than disappearing.
function keepLast(next, previous) {
  return next?.error && previous?.engine ? { ...previous, available: false, reason: next.reason } : next;
}

/**
 * deps: { setMarkup, toast, api, openModal, navigate?, now?, document?,
 *         setInterval?, clearInterval? } (the last three default to the
 *         globals; navigate(route) defaults to setting location.hash)
 * api(path, { method, body }) resolves the JSON body or throws an error with
 * `status` and `code`, like app-v5.js's api().
 */
export function createSecurityController(deps) {
  const now = () => (typeof deps.now === "function" ? deps.now() : Date.now());
  const doc = () => deps.document || globalThis.document;
  const setTimer = deps.setInterval || ((callback, ms) => globalThis.setInterval(callback, ms));
  const clearTimer = deps.clearInterval || ((handle) => globalThis.clearInterval(handle));
  const state = {
    route: "overview",
    section: "machines",
    plan: null,
    holds: null,
    sections: {},
    // The Incidents page: the pinned open list and detection status (also read
    // for the Overview line), and the collapsed sections once opened.
    incidents: { open: null, status: null, accepted: null, closed: null, closedPage: 0, events: null },
    // Patching: the overview read, an open preview, the job being followed,
    // the action in flight (one at a time), the last refusal sentence, and
    // whether the emergency stop is asking for its second tap.
    patching: { response: null, preview: null, job: null, busy: null, busyVmid: null, error: null, previewError: null, confirmStop: false },
    expanded: new Set(),
    loadingPlan: null,
    loadingIncidents: null,
    loadingFolds: new Set(),
    detail: null,
    generation: 0,
    refreshedAt: 0
  };
  let root = null;
  let timer = null;
  let clickListener = null;
  let changeListener = null;
  let toggleListener = null;
  let visibilityListener = null;
  let jobTimer = null;
  let tickTimer = null;

  const visible = () => doc()?.visibilityState !== "hidden";
  const marksOf = () => (state.plan && state.plan.marks && typeof state.plan.marks === "object" ? state.plan.marks : null);
  const planItems = () => list(engineOf(state.plan)?.items);

  function render() {
    if (!root) return;
    const at = now();
    const incidents = state.incidents;
    if (state.route === "security-incidents") {
      deps.setMarkup(root, renderSecurityIncidents({
        open: incidents.open,
        status: incidents.status,
        accepted: incidents.accepted,
        closed: incidents.closed,
        events: incidents.events,
        expanded: state.expanded,
        now: at
      }));
      return;
    }
    if (state.route === "security-patching") {
      const patching = state.patching;
      deps.setMarkup(root, patching.preview
        ? renderPatchPreview({ preview: patching.preview, now: at, busy: patching.busy, error: patching.previewError, expanded: state.expanded, adminUrl: engineOf(patching.response)?.adminUrl ?? null })
        : renderSecurityPatching({ response: patching.response, job: patching.job, expanded: state.expanded, now: at, busy: patching.busy, busyVmid: patching.busyVmid, error: patching.error, confirmStop: patching.confirmStop }));
      return;
    }
    const view = { plan: state.plan, holds: state.holds, sections: state.sections, expanded: state.expanded, now: at };
    if (state.route === "in-depth") {
      deps.setMarkup(root, renderSecurityInDepth(view, state.section));
      return;
    }
    const incidentsLine = renderIncidentsOverviewLine({ open: incidents.open, status: incidents.status, now: at });
    const edgeCard = renderEdgeCard({ status: incidents.status, now: at });
    const patchingLine = renderPatchingOverviewLine(state.patching.response);
    deps.setMarkup(root, renderSecurityOverview({ ...view, incidentsLine, patchingLine, edgeCard }));
  }

  async function read(path) {
    try {
      return await deps.api(path);
    } catch (error) {
      return { available: false, reason: error?.code || "ENGINE_ERROR", fetchedAt: null, lastGoodAt: null, engine: null, error: error?.message || "Helmsman could not load this." };
    }
  }

  async function loadPlan() {
    if (state.loadingPlan) return state.loadingPlan;
    state.loadingPlan = (async () => {
      const [plan, holds, open, status, patching] = await Promise.all([
        read("/api/v2/security/plan"),
        read("/api/v2/security/holds"),
        read(SECURITY_OPEN_INCIDENTS_PATH),
        read(STATUS_PATH),
        read(SECURITY_PATCHING_PATH)
      ]);
      state.patching.response = keepLast(patching, state.patching.response);
      state.plan = keepLast(plan, state.plan);
      state.holds = keepLast(holds, state.holds);
      state.incidents.open = keepLast(open, state.incidents.open);
      state.incidents.status = keepLast(status, state.incidents.status);
    })();
    try {
      await state.loadingPlan;
    } finally {
      state.loadingPlan = null;
    }
    render();
    refreshDetail();
  }

  const SECTION_PATHS = Object.freeze({
    machines: "/api/v2/security/in-depth/machines?page=1&pageSize=200",
    routes: "/api/v2/security/in-depth/routes",
    images: "/api/v2/security/in-depth/images",
    unknowns: "/api/v2/security/in-depth/unknowns?page=1&pageSize=200"
  });

  async function loadSection(section) {
    const path = SECTION_PATHS[section];
    if (!path) return;
    const result = await read(path);
    state.sections = { ...state.sections, [section]: result?.error && state.sections[section]?.engine ? { ...state.sections[section], available: false } : result };
    if (state.route === "in-depth" && state.section === section) render();
  }

  // The Incidents page polls the open list, detection status and every
  // expanded section; a collapsed section is read again when it opens.
  async function loadIncidents() {
    if (state.loadingIncidents) return state.loadingIncidents;
    state.loadingIncidents = (async () => {
      const folds = [...state.expanded].filter((id) => Object.hasOwn(INCIDENT_FOLDS, id)).map((id) => loadFold(id, { poll: true }));
      const [open, status] = await Promise.all([read(SECURITY_OPEN_INCIDENTS_PATH), read(STATUS_PATH)]);
      state.incidents.open = keepLast(open, state.incidents.open);
      state.incidents.status = keepLast(status, state.incidents.status);
      await Promise.all(folds);
    })();
    try {
      await state.loadingIncidents;
    } finally {
      state.loadingIncidents = null;
    }
    if (state.route === "security-incidents") render();
    refreshDetail();
  }

  // Every open and every poll reads the section again. The old answer stays
  // on screen while the read runs; a failed read keeps it, marked unavailable,
  // under the outage banner. Opening Closed starts again at page 1; a poll
  // re-reads every page shown so far and replaces the list only if all answer.
  async function loadFold(id, { poll = false } = {}) {
    const fold = INCIDENT_FOLDS[id];
    if (!fold || state.loadingFolds.has(id)) return;
    if (fold.key === "closed" && state.loadingFolds.has("closed-more")) return;
    state.loadingFolds.add(id);
    let result;
    let pages = 1;
    try {
      if (fold.key === "closed" && poll && state.incidents.closedPage > 1) {
        pages = state.incidents.closedPage;
        result = await readClosedPages(pages);
      } else {
        result = await read(fold.path);
      }
    } finally {
      state.loadingFolds.delete(id);
    }
    state.incidents[fold.key] = keepLast(result, state.incidents[fold.key]);
    if (fold.key === "closed" && !result?.error) state.incidents.closedPage = pages;
    if (state.route === "security-incidents") render();
  }

  // Closed pages 1..pages, one after another, never listing an incident twice.
  // Any failed page fails the whole read.
  async function readClosedPages(pages) {
    let combined = null;
    for (let page = 1; page <= pages; page += 1) {
      const result = await read(closedIncidentsPath(page));
      const next = engineOf(result);
      if (result?.error || result?.available === false || !next || !Array.isArray(next.items)) {
        return result?.error ? result : { ...result, error: "Helmsman couldn't read every closed page." };
      }
      if (!combined) {
        combined = { ...result, engine: { ...next, items: [...next.items] } };
        continue;
      }
      const seen = new Set(combined.engine.items.map((incident) => incident?.id));
      combined.engine.items.push(...next.items.filter((incident) => !seen.has(incident?.id)));
      combined.engine.total = next.total;
    }
    return combined;
  }

  // Closed → Show more: the next page of 50, appended in the engine's order.
  async function loadMoreClosed() {
    const shown = engineOf(state.incidents.closed);
    if (!shown || !Array.isArray(shown.items) || state.loadingFolds.has("closed-more") || state.loadingFolds.has("incidents-closed")) return;
    const page = state.incidents.closedPage + 1;
    state.loadingFolds.add("closed-more");
    let result;
    try {
      result = await read(closedIncidentsPath(page));
    } finally {
      state.loadingFolds.delete("closed-more");
    }
    const next = engineOf(result);
    const current = engineOf(state.incidents.closed);
    if (!next || !Array.isArray(next.items) || !current || !Array.isArray(current.items)) {
      deps.toast("Helmsman couldn't load more closed incidents. Try again in a moment.", "danger");
      return;
    }
    // An incident that closed meanwhile shifts the pages: never list one twice.
    const seen = new Set(current.items.map((incident) => incident?.id));
    const added = next.items.filter((incident) => !seen.has(incident?.id));
    state.incidents.closed = { ...result, engine: { ...next, items: [...current.items, ...added] } };
    state.incidents.closedPage = page;
    if (state.route === "security-incidents") render();
  }

  function refresh() {
    state.refreshedAt = now();
    if (state.route === "security-incidents") {
      void loadIncidents();
      return;
    }
    if (state.route === "security-patching") {
      void loadPatching();
      return;
    }
    void loadPlan();
    if (state.route === "in-depth") void loadSection(state.section);
  }

  function startPolling() {
    stopPolling();
    if (!root || !visible()) return;
    timer = setTimer(() => {
      if (visible()) refresh();
    }, SECURITY_POLL_MS);
  }

  function stopPolling() {
    if (timer) clearTimer(timer);
    timer = null;
  }

  // ----------------------------------------------------------- patching --

  const JOB_POLL_MS = 3000;
  // The sheet replaces the page: start each at its top, not mid-list.
  const scrollToTop = () => {
    if (typeof deps.scrollToTop === "function") deps.scrollToTop();
    else globalThis.scrollTo?.({ top: 0 });
  };
  const JOB_ID = /^[0-9a-f]{12}$/u;
  const HASH = /^[0-9a-f]{64}$/u;

  async function loadPatching() {
    const result = await read(SECURITY_PATCHING_PATH);
    state.patching.response = keepLast(result, state.patching.response);
    const engine = engineOf(state.patching.response);
    const running = engine?.running;
    const followed = state.patching.job?.job;
    // A finished job's line stays only until the overview lists it.
    if (followed?.outcome && list(engine?.recent).some((job) => job?.id === followed.id)) {
      state.patching.job = null;
    }
    // A patch the engine says is running (perhaps started on the admin page)
    // replaces whatever job this page was following.
    if (running && typeof running.id === "string" && JOB_ID.test(running.id) && state.patching.job?.job?.id !== running.id) {
      state.patching.job = { job: { id: running.id, vmid: running.vmid, machine: running.machine, state: running.state, outcome: null }, running: null, error: null };
    }
    if (state.patching.job && !state.patching.job.job?.outcome) startJobPolling();
    if (state.route === "security-patching" || state.route === "overview") render();
  }

  function patchErrorText(error) {
    return typeof error?.message === "string" && error.message ? error.message : "Helmsman couldn't do that. Try again in a moment.";
  }

  // One patch action at a time: a second tap while one is in flight does nothing.
  async function patchAction(name, path, body, apply, { vmid = null } = {}) {
    if (state.patching.busy) return;
    state.patching.busy = name;
    state.patching.busyVmid = vmid;
    state.patching.error = null;
    state.patching.previewError = null;
    render();
    try {
      const result = await deps.api(path, { method: "POST", body });
      apply(result);
    } catch (error) {
      if (state.patching.preview) state.patching.previewError = patchErrorText(error);
      else state.patching.error = patchErrorText(error);
    } finally {
      state.patching.busy = null;
      state.patching.busyVmid = null;
    }
    render();
  }

  function previewPatch(vmid) {
    if (!Number.isSafeInteger(vmid) || vmid < 1) return;
    void patchAction("preview", "/api/v2/security/patch/preview", { vmid }, (result) => {
      state.patching.preview = { job: result?.job ?? null, view: result?.view ?? null };
      startTick();
      scrollToTop();
    }, { vmid });
  }

  function confirmPatch(jobId, hash) {
    if (!JOB_ID.test(String(jobId)) || !HASH.test(String(hash))) return;
    void patchAction("confirm", "/api/v2/security/patch/confirm", { jobId, hash }, (result) => {
      const machine = state.patching.preview?.view ?? {};
      state.patching.preview = null;
      stopTick();
      state.patching.job = { job: { vmid: machine.vmid, machine: machine.machine, ...(result?.job ?? {}), id: result?.job?.id ?? jobId }, running: null, error: null };
      startJobPolling();
      scrollToTop();
      void loadPatching();
    });
  }

  function cancelPreview(jobId) {
    if (!JOB_ID.test(String(jobId))) {
      state.patching.preview = null;
      stopTick();
      render();
      return;
    }
    void patchAction("cancel", "/api/v2/security/patch/cancel", { jobId }, () => {
      state.patching.preview = null;
      stopTick();
      scrollToTop();
      void loadPatching();
    });
  }

  function stopPatching() {
    void patchAction("stop", "/api/v2/security/patch/stop", {}, () => {
      state.patching.confirmStop = false;
      deps.toast("Emergency stop is on. Only the admin page can turn it off.", "danger");
      void loadPatching();
    });
  }

  // Follows the job every 3 s while it runs and the page is visible. A failed
  // read keeps the last step it knew and says the engine can't be reached.
  async function pollJob() {
    const followed = state.patching.job;
    const id = followed?.job?.id;
    if (!followed || !JOB_ID.test(String(id))) {
      stopJobPolling();
      return;
    }
    try {
      const result = await deps.api(`/api/v2/security/patch/job/${id}`);
      if (state.patching.job !== followed) return;
      state.patching.job = { job: { ...followed.job, ...(result?.job ?? {}) }, running: result?.running ?? null, error: null, receivedAt: now() };
    } catch (error) {
      if (state.patching.job !== followed) return;
      state.patching.job = { ...followed, error: typeof error?.code === "string" ? error.code : "ENGINE_ERROR" };
    }
    if (state.patching.job.job?.outcome) {
      stopJobPolling();
      void loadPatching();
    }
    if (state.route === "security-patching") render();
  }

  function startJobPolling() {
    if (jobTimer || !root || !visible()) return;
    jobTimer = setTimer(() => {
      if (visible()) void pollJob();
    }, JOB_POLL_MS);
  }

  function stopJobPolling() {
    if (jobTimer) clearTimer(jobTimer);
    jobTimer = null;
  }

  // The preview's countdown repaints once a second while the sheet is open.
  function startTick() {
    if (tickTimer || !root) return;
    tickTimer = setTimer(() => {
      if (state.patching.preview && state.route === "security-patching" && visible()) render();
    }, 1000);
  }

  function stopTick() {
    if (tickTimer) clearTimer(tickTimer);
    tickTimer = null;
  }

  // ---------------------------------------------------------- the modal --

  function modalSection() {
    return doc()?.querySelector?.("[data-security-modal]") || null;
  }

  function renderDetail({ open = false } = {}) {
    const detail = state.detail;
    if (!detail) return;
    let inner;
    if (detail.type === "incident") {
      inner = renderIncidentDetail({
        detail: detail.response,
        item: detail.item,
        status: state.incidents.status,
        now: now()
      });
    } else if (detail.type === "item") {
      inner = renderSecurityItemDetail({
        item: detail.item,
        mark: marksOf() && Object.hasOwn(marksOf(), detail.item?.id ?? "") ? marksOf()[detail.item.id] : null,
        marksAvailable: marksOf() !== null,
        detail: detail.response,
        page: detail.page,
        busy: detail.busy,
        gone: detail.gone,
        stale: state.plan?.available === false || engineOf(state.plan)?.stale === true,
        now: now()
      });
    } else {
      inner = renderSecurityMachineDetail({
        key: detail.key,
        name: detail.name,
        machine: detail.machine,
        findings: detail.findings,
        filters: detail.filters,
        page: detail.page,
        plan: state.plan,
        marks: marksOf(),
        now: now()
      });
    }
    if (open) {
      deps.openModal(`<section class="modal-card modal-card--detail sec-detail" role="dialog" aria-modal="true" aria-labelledby="security-detail-title" data-security-modal>${inner}</section>`, "#security-detail-title");
      return;
    }
    const section = modalSection();
    if (!section) {
      state.detail = null;
      return;
    }
    const hadFocus = section.contains(doc()?.activeElement);
    deps.setMarkup(section, inner);
    if (hadFocus) section.querySelector("#security-detail-title")?.focus?.({ preventScroll: true });
  }

  // After a plan refresh: keep an open item detail in step with the plan.
  function refreshDetail() {
    const detail = state.detail;
    if (!detail || !modalSection()) {
      if (detail && !modalSection()) state.detail = null;
      return;
    }
    if (detail.type === "incident") {
      detail.item = listedIncidents().find((incident) => incident?.id === detail.id) || detail.item;
      renderDetail();
      void loadIncidentDetail({ refresh: true });
      return;
    }
    if (detail.type === "item") {
      const current = planItems().find((item) => item?.id === detail.item?.id);
      if (current) {
        detail.item = current;
        detail.gone = false;
      } else if (state.plan?.engine) {
        detail.gone = true;
      }
    }
    renderDetail();
  }

  async function loadItemFindings() {
    const detail = state.detail;
    if (!detail || detail.type !== "item" || detail.item?.kind === "check") return;
    const generation = ++state.generation;
    detail.response = null;
    renderDetail();
    const result = await read(`/api/v2/security/plan/${encodeURIComponent(detail.item.id)}?page=${detail.page}&pageSize=${SECURITY_FINDINGS_PAGE_SIZE}`);
    if (state.detail !== detail || generation !== state.generation) return;
    detail.response = result;
    renderDetail();
  }

  function openItem(id) {
    const item = planItems().find((candidate) => candidate?.id === id);
    if (!item) {
      deps.toast("That item is no longer in the plan.", "danger");
      return;
    }
    state.detail = { type: "item", item, page: 1, response: null, busy: false, gone: false };
    renderDetail({ open: true });
    void loadItemFindings();
  }

  function listedIncidents() {
    const { open, accepted, closed } = state.incidents;
    return [open, accepted, closed].flatMap((response) => list(engineOf(response)?.items));
  }

  // refresh: a poll's re-read of an open detail keeps what it showed if the
  // read fails; a fresh open starts from "Loading".
  async function loadIncidentDetail({ refresh: polling = false } = {}) {
    const detail = state.detail;
    if (!detail || detail.type !== "incident") return;
    const generation = ++state.generation;
    if (!polling) {
      detail.response = null;
      renderDetail();
    }
    const result = await read(`/api/v2/security/incidents/${encodeURIComponent(detail.id)}`);
    if (state.detail !== detail || generation !== state.generation) return;
    // The engine no longer lists it: say so, on a poll as on the first load.
    const gone = result?.upstreamStatus === 404;
    detail.response = polling && !gone ? keepLast(result, detail.response) : result;
    renderDetail();
  }

  function openIncident(id) {
    const item = listedIncidents().find((incident) => incident?.id === id);
    if (!item) {
      deps.toast("That incident is no longer listed.", "danger");
      return;
    }
    state.detail = { type: "incident", id, item, response: null };
    renderDetail({ open: true });
    void loadIncidentDetail();
  }

  function navigate(route) {
    if (typeof deps.navigate === "function") deps.navigate(route);
    else if (globalThis.location) globalThis.location.hash = `#/${route}`;
  }

  function machineFindingsPath(detail) {
    const query = new URLSearchParams({ asset: detail.key, limit: String(SECURITY_FINDINGS_PAGE_SIZE), offset: String((detail.page - 1) * SECURITY_FINDINGS_PAGE_SIZE) });
    for (const name of ["severity", "kev", "fix"]) if (detail.filters[name]) query.set(name, detail.filters[name]);
    return `/api/v2/security/in-depth/vulnerabilities?${query}`;
  }

  async function loadMachineFindings() {
    const detail = state.detail;
    if (!detail || detail.type !== "machine") return;
    const generation = ++state.generation;
    detail.findings = null;
    renderDetail();
    const result = await read(machineFindingsPath(detail));
    if (state.detail !== detail || generation !== state.generation) return;
    detail.findings = result;
    renderDetail();
  }

  async function openMachine(key) {
    const machine = list(engineOf(state.sections.machines)?.items).find((candidate) => candidate?.assetKey === key);
    const detail = { type: "machine", key, name: machine?.name ?? null, machine: null, findings: null, filters: {}, page: 1 };
    state.detail = detail;
    renderDetail({ open: true });
    const [machineResult] = await Promise.all([
      read(`/api/v2/security/in-depth/machine/${encodeURIComponent(key)}`),
      loadMachineFindings()
    ]);
    if (state.detail !== detail) return;
    detail.machine = machineResult;
    renderDetail();
  }

  async function changeMark(itemId, adding) {
    const detail = state.detail;
    const item = planItems().find((candidate) => candidate?.id === itemId) || (detail?.item?.id === itemId ? detail.item : null);
    if (!item) return;
    if (detail?.type === "item") {
      detail.busy = true;
      renderDetail();
    }
    try {
      if (adding) {
        await deps.api("/api/v2/security/marks", { method: "POST", body: { itemId, evidenceAt: isNumber(item.evidenceAt) ? item.evidenceAt : null } });
        deps.toast("Marked done. It stays on the list until a scan confirms it.", "success");
      } else {
        await deps.api(`/api/v2/security/marks/${encodeURIComponent(itemId)}`, { method: "DELETE" });
        deps.toast("Done mark removed.");
      }
    } catch (error) {
      const code = error?.code;
      if (code === "SECURITY_ITEM_CHANGED" || code === "SECURITY_ITEM_NOT_CURRENT") {
        deps.toast("This item changed since you loaded it, so nothing was marked. Here's the latest.", "danger");
      } else if (code === "SECURITY_PLAN_UNAVAILABLE") {
        deps.toast("The security engine isn't reporting right now; try again when it is.", "danger");
      } else if (code === "SECURITY_MARK_LIMIT") {
        deps.toast("You have too many done marks open; clear some first.", "danger");
      } else if (error?.status === 404 && !adding) {
        deps.toast("That item wasn't marked done any more.");
      } else {
        deps.toast(error?.message || "Helmsman couldn't save that.", "danger");
      }
    } finally {
      if (state.detail === detail && detail) detail.busy = false;
    }
    // A plan read that started before the change may not include it: wait
    // for any read in flight, then read again.
    while (state.loadingPlan) {
      try {
        await state.loadingPlan;
      } catch {
        // The fresh read below reports any failure.
      }
    }
    await loadPlan();
  }

  // ------------------------------------------------------------- events --

  function onClick(event) {
    const target = event.target?.closest?.("[data-security-action]");
    if (!target) return;
    const action = target.dataset.securityAction;
    if (action === "open-item") openItem(target.dataset.securityItem);
    else if (action === "open-incident") openIncident(target.dataset.securityIncident);
    else if (action === "incidents-more") void loadMoreClosed();
    else if (action === "go-incidents") navigate("security-incidents");
    else if (action === "go-patching") navigate("security-patching");
    else if (action === "patch-preview") previewPatch(Number.parseInt(target.dataset.vmid, 10));
    else if (action === "patch-confirm") confirmPatch(target.dataset.jobId, target.dataset.hash);
    else if (action === "patch-cancel") cancelPreview(target.dataset.jobId);
    else if (action === "patch-stop-ask") {
      state.patching.confirmStop = true;
      render();
    } else if (action === "patch-stop-keep") {
      state.patching.confirmStop = false;
      render();
    } else if (action === "patch-stop") stopPatching();
    else if (action === "copy-command") {
      void copyCommand(target, { clipboard: deps.clipboard ?? globalThis.navigator?.clipboard, document: doc(), setTimeout: deps.setTimeout });
    }
    else if (action === "open-machine") void openMachine(target.dataset.securityMachine);
    else if (action === "in-depth-section") {
      const section = target.dataset.securitySectionId;
      if (!SECURITY_IN_DEPTH_SECTIONS.some(({ id }) => id === section) || section === state.section) return;
      state.section = section;
      render();
      if (section !== "holds") void loadSection(section);
    } else if (action === "findings-page" && state.detail?.type === "item") {
      const page = Number.parseInt(target.dataset.securityPage, 10);
      if (Number.isSafeInteger(page) && page >= 1) {
        state.detail.page = page;
        void loadItemFindings();
      }
    } else if (action === "machine-page" && state.detail?.type === "machine") {
      const page = Number.parseInt(target.dataset.securityPage, 10);
      if (Number.isSafeInteger(page) && page >= 1) {
        state.detail.page = page;
        void loadMachineFindings();
      }
    } else if (action === "mark-done") void changeMark(target.dataset.securityItem, true);
    else if (action === "unmark") void changeMark(target.dataset.securityItem, false);
  }

  function onChange(event) {
    const select = event.target?.closest?.("[data-security-filter]");
    if (!select || state.detail?.type !== "machine") return;
    const name = select.dataset.securityFilter;
    if (!Object.hasOwn(FINDING_FILTERS, name)) return;
    const value = String(select.value || "");
    if (!FINDING_FILTERS[name].some(([option]) => option === value)) return;
    state.detail.filters = { ...state.detail.filters, [name]: value };
    state.detail.page = 1;
    void loadMachineFindings();
  }

  // Remember which folds are open so a poll's repaint keeps them open.
  function onToggle(event) {
    const details = event.target;
    const calm = details?.dataset?.calmFold;
    if (calm && root?.contains?.(details) && Object.values(PATCHING_FOLDS).includes(calm)) {
      if (details.open) state.expanded.add(calm);
      else state.expanded.delete(calm);
      return;
    }
    if (!root?.contains?.(details) || !details?.dataset?.securitySection) return;
    const id = details.dataset.securitySection;
    // Browsers fire toggle for every `<details open>` each repaint builds:
    // only a real closed→open change reads the section.
    const wasOpen = state.expanded.has(id);
    if (details.open) state.expanded.add(id);
    else state.expanded.delete(id);
    if (details.open && !wasOpen && Object.hasOwn(INCIDENT_FOLDS, id)) void loadFold(id);
  }

  function onVisibility() {
    if (!root) return;
    if (visible()) {
      refresh();
      startPolling();
      if (state.patching.job && !state.patching.job.job?.outcome) startJobPolling();
    } else {
      stopPolling();
      stopJobPolling();
    }
  }

  return {
    isMountedOn(element) {
      return root === element;
    },
    mount(element, route = "overview") {
      const firstMount = !root && !clickListener;
      const nextRoute = SECURITY_PAGE_ROUTES.includes(route) ? route : "overview";
      // A repaint that only replaced the page element reuses the data just
      // loaded; a route change or older data loads again.
      const reload = firstMount || nextRoute !== state.route || now() - state.refreshedAt > 15_000;
      root = element;
      state.route = nextRoute;
      if (firstMount) {
        clickListener = onClick;
        changeListener = onChange;
        toggleListener = onToggle;
        visibilityListener = onVisibility;
        doc()?.addEventListener?.("click", clickListener);
        doc()?.addEventListener?.("change", changeListener);
        doc()?.addEventListener?.("toggle", toggleListener, true);
        doc()?.addEventListener?.("visibilitychange", visibilityListener);
      }
      render();
      if (reload) refresh();
      if (firstMount) startPolling();
    },
    unmount() {
      stopPolling();
      stopJobPolling();
      stopTick();
      if (clickListener) doc()?.removeEventListener?.("click", clickListener);
      if (changeListener) doc()?.removeEventListener?.("change", changeListener);
      if (toggleListener) doc()?.removeEventListener?.("toggle", toggleListener, true);
      if (visibilityListener) doc()?.removeEventListener?.("visibilitychange", visibilityListener);
      clickListener = null;
      changeListener = null;
      toggleListener = null;
      visibilityListener = null;
      root = null;
      state.detail = null;
    },
    route() {
      return state.route;
    }
  };
}
