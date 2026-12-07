// Security workspace: edge protection. The Overview's Edge protection card
// and the Incidents page's Blocks and bans section. Pure renderers: every input
// is the browser API's detection/status response { available, reason,
// lastGoodAt, engine } and every output is an HTML string.
//
// Wording is fixed by what the engine can know: CrowdSec bans are "decided"
// (the engine reads the decision list, not the firewall) and Wazuh blocks are
// "requested" (the alert proves the script ran, not that a rule took effect).
// There is no overall verdict: each part shows its own state word, so one
// unknown can't hide behind a summary. Nothing here runs a command; lift
// commands are shown to copy and run by hand.

import { chip, escapeHtml, securityClock, securityTime } from "./security.js";

/** The gaps that change how the card's states read. The full list stays in the engine docs. */
export const EDGE_GAPS_TEXT = "The engine can't confirm these at the firewall: bans are decided and blocks requested, not checked. A machine that reboots drops its blocks without telling the engine. More in Known gaps (engine docs).";

const isNumber = (value) => typeof value === "number" && Number.isFinite(value);
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const count = (value) => (isNumber(value) ? value.toLocaleString("en-US") : "unknown");

/** What the card and section need from one detection/status response. */
export function edgeOf(statusResponse) {
  const engine = isObject(statusResponse?.engine) ? statusResponse.engine : null;
  const edge = engine && isObject(engine.edge) ? engine.edge : null;
  const sources = Array.isArray(engine?.sources) ? engine.sources : [];
  const alerts = sources.find((source) => source?.name === "alerts");
  const current = statusResponse?.available !== false;
  return {
    known: Boolean(edge),
    edge,
    alertsOk: current && alerts?.state === "ok",
    asOf: current ? null : securityTime(statusResponse?.lastGoodAt)
  };
}

/** The fixed state word and tone for one part of the card. */
export function edgeRowWord(part, value) {
  if (part === "readiness") {
    if (!isObject(value) || value.checkedAt === null || value.checkedAt === undefined) return { word: "Not checked yet", tone: "neutral" };
    const rows = Array.isArray(value.rows) ? value.rows : null;
    if (!rows) return { word: "Can't see", tone: "warning" };
    if (rows.length === 0) return { word: "No agents listed", tone: "neutral" };
    if (rows.some((row) => row?.state === "issue")) return { word: "Problem", tone: "danger" };
    if (rows.some((row) => row?.state !== "ok" && row?.state !== "excluded")) return { word: "Can't see", tone: "warning" };
    return { word: "Ready", tone: "success" };
  }
  const state = isObject(value) ? value.state : null;
  if (state === "ok") return part === "allowlist" ? { word: "Matches", tone: "success" } : { word: "Reporting", tone: "success" };
  if (state === "issue") return part === "allowlist" ? { word: "Differs", tone: "danger" } : { word: "Problem", tone: "danger" };
  if (state === "not_applicable") return { word: "Not set up", tone: "neutral" };
  return { word: "Can't see", tone: "warning" };
}

function row(label, word, details = []) {
  const lines = details.filter(Boolean).map((line) => `<span>${line}</span>`).join("");
  return `<li class="sec-row sec-edge__row"><div><strong>${escapeHtml(label)}</strong>${lines}</div><div class="sec-item__chips">${word ? chip(word.word, word.tone) : ""}</div></li>`;
}

function crowdsecRow(crowdsec, now) {
  const word = edgeRowWord("crowdsec", crowdsec);
  const label = isObject(crowdsec) && crowdsec.assetName ? `CrowdSec at ${crowdsec.assetName}` : "CrowdSec";
  if (!isObject(crowdsec)) return row(label, word, [escapeHtml("The engine didn't send CrowdSec's status.")]);
  if (crowdsec.state === "not_applicable") return row(label, word, [escapeHtml("CrowdSec isn't configured in the engine.")]);
  const twoDays = isNumber(crowdsec.lastTwoDays) ? `${count(crowdsec.lastTwoDays)} decided today and yesterday` : "Bans decided today and yesterday: unknown";
  if (crowdsec.state === "ok") {
    return row(label, word, [
      escapeHtml(`${count(crowdsec.activeCount)} bans decided · community list ${count(crowdsec.communityCount)}`),
      escapeHtml(twoDays)
    ]);
  }
  // Not a live reading: only the stored daily counts are left.
  const lastRead = isNumber(crowdsec.lastOkAt) ? `last read ${securityClock(crowdsec.lastOkAt, now)}` : "no successful read yet";
  return row(label, word, [
    escapeHtml(`${crowdsec.reason || "reason not given"} · ${lastRead}`),
    escapeHtml(isNumber(crowdsec.lastTwoDays) ? `${twoDays}, stored before the engine lost contact` : twoDays)
  ]);
}

function allowlistRow(allowlist) {
  const word = edgeRowWord("allowlist", allowlist);
  if (!isObject(allowlist)) return row("Wazuh allowlist", word, [escapeHtml("The engine didn't send the allowlist check.")]);
  if (allowlist.state === "ok") return row("Wazuh allowlist", word);
  if (allowlist.state === "issue") {
    const missing = Array.isArray(allowlist.missing) ? allowlist.missing.length : "unknown";
    const extra = Array.isArray(allowlist.extra) ? allowlist.extra.length : "unknown";
    return row("Wazuh allowlist", word, [escapeHtml(`${missing} missing, ${extra} extra (listed on Incidents)`)]);
  }
  return row("Wazuh allowlist", word, [escapeHtml(allowlist.reason || "reason not given")]);
}

function readinessRow(edge) {
  const value = { rows: edge.readiness, checkedAt: edge.readinessCheckedAt };
  const word = edgeRowWord("readiness", value);
  if (!Array.isArray(edge.readiness) || edge.readinessCheckedAt === null || edge.readinessCheckedAt === undefined) {
    return row("Wazuh readiness", word, Array.isArray(edge.readiness) ? [] : [escapeHtml("The engine didn't send readiness.")]);
  }
  const by = (state) => edge.readiness.filter((r) => r?.state === state).length;
  const unknown = edge.readiness.filter((r) => !["ok", "issue", "excluded"].includes(r?.state)).length;
  const parts = [`${by("ok")} can apply blocks`, `${by("issue")} can't`, `${by("excluded")} excluded by choice`];
  if (unknown) parts.push(`${unknown} can't see`);
  if (edge.readinessTruncated) parts.push("list cut short");
  return row("Wazuh readiness", word, [escapeHtml(parts.join(" · "))]);
}

function blocksRow(edge, alertsOk) {
  const blocks = Array.isArray(edge.activeBlocks) ? edge.activeBlocks : null;
  let text;
  if (!blocks) text = "Unknown";
  else if (edge.activeBlocksTruncated) text = `More than ${blocks.length} requested`;
  else text = blocks.length ? `${blocks.length} requested` : "None requested";
  const link = `<button class="sec-edge__link" type="button" data-security-action="go-incidents">${escapeHtml(text)} ›</button>`;
  const caveat = alertsOk ? "" : escapeHtml("may be out of date: the alert reader isn't reporting");
  return row("Active blocks", null, [link, caveat]);
}

/** The Overview's Edge protection card; "" while loading or with no engine connected. */
export function renderEdgeCard({ status, now = Date.now() } = {}) {
  if (!status || status.reason === "NOT_CONFIGURED") return "";
  const { edge, alertsOk, asOf } = edgeOf(status);
  const age = asOf !== null ? `<span class="sec-age">${escapeHtml(`as of ${securityClock(asOf, now)}`)}</span>` : "";
  const shell = (body) => `<section class="sec-card sec-edge" data-security-section="edge" aria-labelledby="sec-edge-title"><div class="sec-edge__head"><h3 id="sec-edge-title">Edge protection</h3>${age}</div>${body}</section>`;
  if (!isObject(status.engine)) return shell(`<p class="sec-muted">${escapeHtml("Edge status: unknown. The engine didn't answer.")}</p>`);
  if (!edge) return shell(`<p class="sec-muted">${escapeHtml("Edge status: unknown. The engine didn't send it.")}</p>`);
  if (edge.state === "not_applicable") return shell(`<p class="sec-muted">${escapeHtml("Edge protection isn't set up in the engine.")}</p>`);
  if (edge.state === "unknown") return shell(`<p class="sec-edge__warn">${escapeHtml(`Edge status: unknown. ${edge.reason || "The engine didn't say why."}`)}</p>`);
  const rows = [crowdsecRow(edge.crowdsec, now), allowlistRow(edge.allowlist), readinessRow(edge), blocksRow(edge, alertsOk)];
  return shell(`<ul class="sec-list sec-edge__list">${rows.join("")}</ul><p class="sec-note">${escapeHtml(EDGE_GAPS_TEXT)}</p>`);
}
