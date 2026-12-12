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

import { chip, detailsSection, escapeHtml, securityClock, securityTime } from "./security.js";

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
    // From the data shown, cached or not: an unreachable engine says nothing
    // about its alert reader (the "as of" note covers staleness).
    alertsOk: alerts?.state === "ok",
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
    // A cut list can't vouch for the rows it left out.
    if (value.truncated || rows.some((row) => row?.state !== "ok" && row?.state !== "excluded")) return { word: "Can't see", tone: "warning" };
    return { word: "Ready", tone: "success" };
  }
  const state = isObject(value) ? value.state : null;
  if (state === "ok") return part === "allowlist" ? { word: "Matches", tone: "success" } : { word: "Reporting", tone: "success" };
  if (state === "issue") return part === "allowlist" ? { word: "Differs", tone: "danger" } : { word: "Problem", tone: "danger" };
  if (state === "not_applicable") return { word: "Not set up", tone: "neutral" };
  return { word: "Can't see", tone: "warning" };
}

function row(label, word, details = [], aside = "") {
  const lines = details.filter(Boolean).map((line) => `<span>${line}</span>`).join("");
  return `<li class="sec-row sec-edge__row"><div><strong>${escapeHtml(label)}</strong>${lines}</div><div class="sec-item__chips">${word ? chip(word.word, word.tone) : aside}</div></li>`;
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
  const value = { rows: edge.readiness, checkedAt: edge.readinessCheckedAt, truncated: edge.readinessTruncated === true };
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
  const caveat = alertsOk ? "" : `<span class="sec-edge__warn">${escapeHtml("may be out of date: the alert reader isn't reporting")}</span>`;
  // The count sits where the other rows keep their status word.
  return row("Active blocks", null, [caveat], link);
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

// --------------------------------------------- Incidents: blocks and bans --

export const EDGE_BANS_SECTION = "incidents-bans";
const RUN_WHERE_BLOCKS = "Run as root on each machine listed. On a VM without SSH, run it from the node; see Unblocking by hand in the engine docs.";
const DROPPED = "Command too long to show safely; see Unblocking by hand in the engine docs.";
const AFTER_REBOOT = "After a reboot the block is gone, but run it anyway: it clears the entry here.";
const TIER_WORDS = Object.freeze({ everywhere: "blocked everywhere", local: "this machine only" });

/** CrowdSec's remaining duration ("3h52m10.5s") in words; anything unparsable as sent. */
export function banTimeLeft(duration) {
  if (typeof duration !== "string" || !duration) return "unknown";
  const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?$/u.exec(duration);
  if (!match || !match[0]) return duration;
  const hours = Number(match[1] ?? 0);
  const minutes = Number(match[2] ?? 0);
  if (hours > 0) return minutes > 0 ? `about ${hours} h ${minutes} min` : `about ${hours} h`;
  if (minutes > 0) return `about ${minutes} min`;
  return "less than a minute";
}

/**
 * A lift command as shown text plus its Copy button (the button copies the
 * <pre> just before it), or the empty text when there is no command.
 */
export function commandBlock(command, emptyText) {
  if (typeof command !== "string" || !command) return `<p class="sec-muted">${escapeHtml(emptyText)}</p>`;
  return `<pre class="sec-command"><code>${escapeHtml(command)}</code></pre><button type="button" class="button button--small" data-security-action="copy-command">Copy</button>`;
}

function machineNames(machines) {
  if (!Array.isArray(machines) || machines.length === 0) return "unknown machines";
  return machines.map((m) => (isObject(m) ? m.assetName || m.agentName || m.assetKey : null) || "unknown machine").join(", ");
}

function expiryText(expiresAt, now) {
  if (!isNumber(expiresAt)) return "at least 1 h, end unknown";
  // Wazuh's time ran out but no lift alert came: the block may still be there.
  if (expiresAt <= now) return "end time passed, no lift reported";
  return `until ${securityClock(expiresAt, now)}`;
}

function blockRow(block, now) {
  const tier = TIER_WORDS[block?.tier] || (block?.tier ? String(block.tier) : "tier unknown");
  const requested = isNumber(block?.requestedAt) ? `requested ${securityClock(block.requestedAt, now)}` : "requested at an unknown time";
  return `<li class="sec-row sec-row--stack sec-edge__item"><div><strong>${escapeHtml(block?.source || "Unknown address")}</strong>`
    + `<span>${escapeHtml(`${tier} · ${requested} · ${expiryText(block?.expiresAt, now)}`)}</span>`
    + `<span>${escapeHtml(`on: ${machineNames(block?.machines)}`)}</span></div>`
    + `<div class="sec-edge__command">${commandBlock(block?.unblockCommand, block?.unblockCommandDropped ? DROPPED : "No command: the address isn't a single IP. See Unblocking by hand in the engine docs.")}</div></li>`;
}

function blocksPart(edge, alertsOk, now) {
  const blocks = Array.isArray(edge.activeBlocks) ? edge.activeBlocks : null;
  const title = blocks ? `Wazuh blocks requested (${edge.activeBlocksTruncated ? `more than ${blocks.length}` : blocks.length})` : "Wazuh blocks requested";
  const parts = [`<h4>${escapeHtml(title)}</h4>`];
  if (!blocks) {
    parts.push(`<p class="sec-muted">${escapeHtml("Wazuh blocks: unknown. The engine didn't send them.")}</p>`);
    return parts.join("");
  }
  if (!alertsOk) parts.push(`<p class="sec-edge__warn">${escapeHtml(blocks.length ? "This list may be out of date: the alert reader isn't reporting." : "None that the engine can see: the alert reader isn't reporting.")}</p>`);
  else if (!blocks.length) parts.push(`<p class="sec-muted">${escapeHtml("No Wazuh blocks requested.")}</p>`);
  if (edge.activeBlocksTruncated) parts.push(`<p class="sec-muted">${escapeHtml("The list is cut short: the engine sent more blocks than Helmsman shows.")}</p>`);
  if (blocks.length) {
    parts.push(`<ul class="sec-list">${blocks.map((block) => blockRow(block, now)).join("")}</ul>`);
    parts.push(`<p class="sec-note">${escapeHtml(`${RUN_WHERE_BLOCKS} ${AFTER_REBOOT}`)}</p>`);
  }
  return parts.join("");
}

function scenarioText(scenario) {
  return typeof scenario === "string" && scenario ? scenario.replace(/^crowdsecurity\//u, "") : "scenario unknown";
}

function bansPart(crowdsec, expanded) {
  const cs = isObject(crowdsec) ? crowdsec : null;
  const bans = cs && Array.isArray(cs.activeBans) ? cs.activeBans : [];
  const title = cs && isNumber(cs.activeCount) ? `CrowdSec bans decided (${cs.activeCount.toLocaleString("en-US")})` : "CrowdSec bans decided";
  const where = cs?.assetName || "the CrowdSec machine";
  const body = [];
  if (!cs || cs.state === "unknown" || (cs.state !== "ok" && cs.state !== "not_applicable")) {
    body.push(`<p class="sec-muted">${escapeHtml("Can't see CrowdSec's bans right now.")}</p>`);
  } else if (cs.state === "not_applicable") {
    body.push(`<p class="sec-muted">${escapeHtml("CrowdSec isn't configured in the engine.")}</p>`);
  } else {
    if (!bans.length) body.push(`<p class="sec-muted">${escapeHtml("No CrowdSec bans decided.")}</p>`);
    if (cs.activeBansTruncated) body.push(`<p class="sec-muted">${escapeHtml("The list is cut short: the engine sent more bans than Helmsman shows.")}</p>`);
    if (bans.length) {
      body.push(`<ul class="sec-list">${bans.map((ban) => `<li class="sec-row sec-row--stack sec-edge__item"><div><strong>${escapeHtml(ban?.value || "Unknown address")}</strong><span>${escapeHtml(`${scenarioText(ban?.scenario)} · ${banTimeLeft(ban?.duration)} left at the last read`)}</span></div><div class="sec-edge__command">${commandBlock(ban?.unblockCommand, ban?.unblockCommandDropped ? DROPPED : "No command: not a single address. Find it with cscli decisions list.")}</div></li>`).join("")}</ul>`);
      body.push(`<p class="sec-note">${escapeHtml(`Run as root on ${where}. Every ban command runs on this machine, whichever agent raised the ban.`)}</p>`);
    }
    const more = isNumber(cs.activeCount) ? cs.activeCount - bans.length : 0;
    if (more > 0 && !cs.activeBansTruncated) body.push(`<p class="sec-muted">${escapeHtml(`and ${more} more not sent by the engine: cscli decisions list on ${where} shows them all.`)}</p>`);
    const community = isNumber(cs.communityCount) ? `Community-list bans (${cs.communityCount.toLocaleString("en-US")}) aren't listed here.` : "Community-list bans aren't listed here.";
    body.push(`<p class="sec-muted">${escapeHtml(`${community} To find one: cscli decisions list --ip <address> on ${where}.`)}</p>`);
  }
  return detailsSection(EDGE_BANS_SECTION, title, body.join(""), { open: expanded.has(EDGE_BANS_SECTION), className: "sec-edge-bans" });
}

function checksPart(edge) {
  const parts = [];
  const a = isObject(edge.allowlist) ? edge.allowlist : null;
  if (a?.state === "issue") {
    const names = (values) => (Array.isArray(values) && values.length ? values.join(", ") : "none");
    parts.push(`<p class="sec-edge__warn">${escapeHtml(`Wazuh allowlist differs: missing ${names(a.missing)} · extra ${names(a.extra)}`)}</p>`);
  }
  const rows = Array.isArray(edge.readiness) ? edge.readiness.filter((r) => r?.state !== "ok" && r?.state !== "excluded") : [];
  if (rows.length) {
    parts.push(`<p class="sec-edge__warn">${escapeHtml(`Readiness: ${rows.map((r) => `${r?.assetName || r?.assetKey || "unknown machine"}: ${r?.reason || "reason not given"}`).join("; ")}`)}</p>`);
  }
  return parts.join("");
}

/**
 * The Incidents page's Blocks and bans: every Wazuh block and CrowdSec ban the
 * engine sends, each with its lift command. "" while loading, with no engine
 * connected, or with no engine data at all (the page's outage banner says so).
 */
export function renderEdgeIncidentsSection(statusResponse, now = Date.now(), { expanded = new Set() } = {}) {
  if (!statusResponse || statusResponse.reason === "NOT_CONFIGURED" || !isObject(statusResponse.engine)) return "";
  const { edge, alertsOk, asOf } = edgeOf(statusResponse);
  const shell = (body) => `<section class="sec-card sec-edge" data-security-section="edge-incidents" aria-labelledby="sec-edge-incidents-title"><h3 id="sec-edge-incidents-title">Blocks and bans</h3>${body}</section>`;
  if (!edge) return shell(`<p class="sec-muted">${escapeHtml("Edge status: unknown. The engine didn't send it.")}</p>`);
  if (edge.state === "not_applicable") return shell(`<p class="sec-muted">${escapeHtml("Edge protection isn't set up in the engine.")}</p>`);
  if (edge.state === "unknown") return shell(`<p class="sec-edge__warn">${escapeHtml(`Edge status: unknown. ${edge.reason || "The engine didn't say why."}`)}</p>`);
  const dated = asOf !== null ? `<p class="sec-edge__warn">${escapeHtml(`Commands below come from engine data as of ${securityClock(asOf, now)}.`)}</p>` : "";
  return `${shell(`${dated}${blocksPart(edge, alertsOk, now)}${checksPart(edge)}`)}${bansPart(edge.crowdsec, expanded)}`;
}

// ------------------------------------------------------------------ Copy --

/**
 * Copies the command shown in the <pre> just before `button`: exactly the
 * text on screen, never a data attribute. Where the clipboard API isn't
 * there (plain HTTP on the LAN, an older browser) or refuses, it selects the
 * command so the owner can copy it by hand. Touches only the clipboard.
 */
export async function copyCommand(button, { clipboard, document, setTimeout = globalThis.setTimeout } = {}) {
  const pre = button?.previousElementSibling;
  const text = typeof pre?.textContent === "string" ? pre.textContent : "";
  if (text && typeof clipboard?.writeText === "function") {
    try {
      await clipboard.writeText(text);
      button.textContent = "Copied";
      setTimeout(() => { button.textContent = "Copy"; }, 2000);
      return "copied";
    } catch {
      // Refused: fall through to selecting the text.
    }
  }
  try {
    const range = document?.createRange?.();
    const selection = document?.getSelection?.();
    if (range && selection && pre) {
      range.selectNodeContents(pre);
      selection.removeAllRanges();
      selection.addRange(range);
    }
  } catch {
    // Selection isn't available either; the text stays on screen to copy.
  }
  if (button) button.textContent = "Selected: copy it";
  return "selected";
}
