// Security workspace: Patching. The Overview digest, the Security Overview
// line, the Patching page and the preview sheet. Pure renderers: inputs are
// browser API responses, outputs are HTML strings.
//
// The calm rule runs through this file: only what isn't normal gets space.
// Normal states are quiet or absent; one line per item; rare parts share one
// card of folding rows; a row gets colour only when it needs something; every
// status carries a word, never a colour alone; a red banner while any stop is
// on. The calm-* helpers are meant for the later Helmsman-wide redesign too.
//
// Buttons appear only when the server says this session can patch
// (`canPatch`: owner, patch key saved, engine allows it). Stop OFF, snapshots
// and settings are the admin page's alone: here they are links to it.

import { connectCard, escapeHtml, outageBanner, securityAge, securityClock, securityTime } from "./security.js";

export const SECURITY_PATCHING_PATH = "/api/v2/security/patching";

export const PATCHING_FOLDS = Object.freeze({
  wazuh: "patching-wazuh",
  recent: "patching-recent",
  noResults: "patching-noresults",
  apt: "patching-apt",
  setup: "patching-setup",
  packages: "patch-packages",
  checks: "patch-checks"
});

const STATE_WORDS = Object.freeze({
  previewed: "Previewed",
  confirmed: "Starting",
  snapshotting: "Taking snapshot",
  upgrading: "Updating",
  rebooting: "Restarting",
  verifying: "Checking",
  done: "Finishing",
  handed_to_norco: "norco is patching helmsec"
});
const OUTCOME_WORDS = Object.freeze({
  done: ["Patched", "quiet"],
  rolled_back: ["Rolled back", "bad"],
  failed_needs_you: ["Needs you", "bad"],
  cancelled: ["Cancelled", "quiet"],
  expired: ["Expired", "quiet"]
});
const NEEDS_YOU = Object.freeze({
  stop: ["Stopped", "bad"],
  running: ["Running", "quiet"],
  failed: ["Failed", "bad"],
  wazuh: ["Wazuh", "warn"],
  apt_problem: ["apt", "warn"]
});
const CHECK_WORDS = Object.freeze({ ok: "Passed", issue: "Didn't pass", unknown: "Unknown" });

const lookup = (table, key) => (typeof key === "string" && Object.hasOwn(table, key) ? table[key] : null);
const list = (value) => (Array.isArray(value) ? value : []);
const isNumber = (value) => typeof value === "number" && Number.isFinite(value);
const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const icon = (name) => `<svg aria-hidden="true"><use href="#icon-${name}"></use></svg>`;
const engineOf = (response) => (response && typeof response === "object" && response.engine && typeof response.engine === "object" ? response.engine : null);
const machineName = (entry) => (typeof entry?.machine === "string" && entry.machine ? entry.machine : isNumber(entry?.vmid) ? `guest ${entry.vmid}` : "unknown machine");
const machineLabel = (entry) => `${machineName(entry)}${isNumber(entry?.vmid) && entry?.machine ? ` · ${entry.vmid}` : ""}`;

// An admin page address worth linking: http(s) only.
function adminHref(value) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? value : null;
  } catch {
    return null;
  }
}

function adminLink(adminUrl, label) {
  const href = adminHref(adminUrl);
  return href
    ? `<a class="calm-link" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`
    : `<span class="calm-muted">${escapeHtml(`${label} (the admin page's address isn't known)`)}</span>`;
}

// ------------------------------------------------------------ words --

export function stateWord(state) {
  return lookup(STATE_WORDS, state) ?? "Unknown step";
}

export function outcomeWord(outcome, state = null) {
  if (outcome === null || outcome === undefined) return stateWord(state);
  return lookup(OUTCOME_WORDS, outcome)?.[0] ?? "Unknown outcome";
}

function outcomeTone(outcome) {
  return lookup(OUTCOME_WORDS, outcome)?.[1] ?? "warn";
}

export function needsYouWord(entry) {
  if (entry?.kind === "waiting") {
    return isNumber(entry.fixNow) && entry.fixNow > 0 ? { word: "Fix now", tone: "bad" } : { word: "Waiting", tone: "warn" };
  }
  const known = lookup(NEEDS_YOU, entry?.kind);
  return known ? { word: known[0], tone: known[1] } : { word: "Needs a look", tone: "warn" };
}

// ------------------------------------------------------- calm helpers --

function calmWord(word, tone = "quiet") {
  return `<span class="calm-word is-${tone}">${escapeHtml(word)}</span>`;
}

/**
 * One line: a status word, one short line, and an optional action. `attrs`
 * is trusted markup (data-* attributes built here); everything else is text.
 */
export function calmLine({ word = null, tone = "quiet", text = "", aside = "", action = "", attrs = "", tag = "div" } = {}) {
  const body = `${word ? calmWord(word, tone) : ""}<span class="calm-line__text">${escapeHtml(text)}</span>${aside ? `<span class="calm-line__aside">${escapeHtml(aside)}</span>` : ""}`;
  if (tag === "button") {
    return `<button class="calm-line is-${tone} is-link" type="button" ${attrs}>${body}${icon("chevron")}</button>`;
  }
  return `<div class="calm-line is-${tone}" ${attrs}>${body}${action}</div>`;
}

/** A folding row; `tone` colours it only when it needs something. */
export function foldRow({ id, title, summary = "", tone = "quiet", body = "", open = false } = {}) {
  return `<details class="calm-fold is-${tone}" data-calm-fold="${escapeHtml(id)}"${open ? " open" : ""}><summary class="calm-fold__summary"><span class="calm-fold__title">${escapeHtml(title)}</span>${summary ? calmWord(summary, tone) : ""}${icon("chevron")}</summary><div class="calm-fold__body">${body}</div></details>`;
}

/** The red banner while any emergency stop is on; "" otherwise. */
export function stopBanner(stop, adminUrl, detail = null) {
  if (stop?.any !== true) return "";
  const where = [stop.engine === true ? "the engine" : null, stop.norco === true ? "norco" : null].filter(Boolean);
  const said = typeof detail === "string" && detail ? detail : where.length ? `Set on ${where.join(" and ")}.` : "Where it was set isn't known.";
  return `<div class="calm-banner is-bad" role="alert">${icon("shield")}<div><strong>Emergency stop is on</strong><span>${escapeHtml(said)} Nothing can be patched until it's off.</span>${adminLink(adminUrl, "Turn off on the admin page")}</div></div>`;
}

// --------------------------------------------------- Overview digest --

/**
 * System overview's "needs you" card: one line per needsYou entry, each
 * opening Security → Patching. "" (no space at all) when nothing needs the
 * owner, while loading, when not connected, or when the read isn't current.
 */
export function renderPatchingDigest(response) {
  const engine = engineOf(response);
  if (response?.available !== true || !engine) return "";
  const entries = list(engine.needsYou);
  if (!entries.length) return "";
  const lines = entries.map((entry) => {
    const { word, tone } = needsYouWord(entry);
    return calmLine({
      word,
      tone,
      text: typeof entry?.text === "string" && entry.text ? entry.text : "Patching needs a look",
      tag: "button",
      attrs: 'data-action="switch-workspace" data-workspace="security" data-workspace-route="security-patching"'
    });
  });
  return `<section class="calm-digest" aria-label="Needs you">${lines.join("")}</section>`;
}

/** The Security Overview summary card's patching line; "" when quiet. */
export function renderPatchingOverviewLine(response) {
  const engine = engineOf(response);
  if (response?.available !== true || !engine) return "";
  const entries = list(engine.needsYou);
  if (!entries.length) return "";
  const worst = entries.map(needsYouWord).find(({ tone }) => tone === "bad") ?? needsYouWord(entries[0]);
  const text = entries.length === 1 && typeof entries[0]?.text === "string" ? entries[0].text : `${plural(entries.length, "thing")} in Patching need you`;
  return calmLine({ word: "Patching", tone: worst.tone, text, tag: "button", attrs: 'data-security-action="go-patching"' });
}

// ------------------------------------------------------ Patching page --

function aptLine(row) {
  const tier = typeof row?.tier === "string" && row.tier ? row.tier : "Tier unknown";
  const apt = row?.apt && typeof row.apt === "object" ? row.apt : null;
  const updates = apt && isNumber(apt.count)
    ? `${plural(apt.count, "update")}${isNumber(apt.security) && apt.security > 0 ? `, ${apt.security} security` : ""}`
    : "updates unknown";
  return `${tier} · ${updates}`;
}

// The admin page's spinner. With Reduce Motion on it holds still (CSS) and
// the words beside it carry the meaning.
const SPINNER = `<span class="calm-spin" aria-hidden="true"></span>`;

// The admin page's busy(): the button being waited on turns into a spinner
// and a word; every other button waits, disabled.
function actionButton({ cls, action, attrs = "", label, verb, mine = false, anyBusy = false }) {
  const waiting = anyBusy ? ' disabled aria-busy="true"' : "";
  return `<button class="${cls}" type="button" data-security-action="${action}"${attrs}${waiting}>${mine ? `${SPINNER}${escapeHtml(verb)}` : escapeHtml(label)}</button>`;
}

function waitingRow(row, { canAct, busy, busyVmid = null }) {
  if (row?.nothingToPatch === true) {
    return calmLine({ text: machineLabel(row), aside: typeof row.nothingReason === "string" && row.nothingReason ? row.nothingReason : "Nothing to patch right now.", attrs: 'data-calm-row="nothing"' });
  }
  const tone = row?.tier === "Fix now" ? "bad" : "quiet";
  if (isNumber(row?.vmid) && row.vmid === busyVmid) {
    // Like the admin page: while norco makes the preview, the row says so and spins.
    return `<div class="calm-line is-${tone} calm-line--two" data-calm-row="waiting"><div class="calm-line__stack"><strong>${escapeHtml(machineLabel(row))}</strong><span class="calm-line__text calm-working" role="status">Asking norco what would change. Usually 1–2 minutes.</span></div>${SPINNER}</div>`;
  }
  const just = isNumber(row?.justPatchedAt) ? " · just patched, waiting for Wazuh" : "";
  const button = canAct && isNumber(row?.vmid)
    ? `<button class="button button--compact" type="button" data-security-action="patch-preview" data-vmid="${row.vmid}"${busy ? ' disabled aria-busy="true"' : ""}>Preview</button>`
    : "";
  // The tier is the row's status word; a Fix now row is the only one coloured.
  return `<div class="calm-line is-${tone} calm-line--two" data-calm-row="waiting"><div class="calm-line__stack"><strong>${escapeHtml(machineLabel(row))}</strong><span class="calm-line__text">${escapeHtml(`${aptLine(row)}${just}`)}</span></div>${button}</div>`;
}

function runningLine(engine, job, adminUrl) {
  const polled = job?.job && typeof job.job === "object" ? job.job : null;
  if (polled && polled.outcome) {
    const tone = outcomeTone(polled.outcome);
    const link = polled.outcome === "failed_needs_you" || polled.outcome === "rolled_back" ? adminLink(adminUrl, "Details on the admin page") : "";
    return calmLine({ word: outcomeWord(polled.outcome), tone, text: machineLabel(polled), action: link, attrs: 'data-calm-row="job"' });
  }
  const running = polled ?? (engine.running && typeof engine.running === "object" ? engine.running : null);
  if (!running) return "";
  const lost = typeof job?.error === "string" && job.error;
  return calmLine({
    word: stateWord(job?.running?.state ?? running.state),
    tone: lost ? "warn" : "quiet",
    text: machineLabel(running),
    aside: lost ? "Can't reach the engine, still trying" : "Patching now",
    attrs: 'data-calm-row="running"'
  });
}

// The admin page's running card: a five-part bar, then the steps, the current
// one spinning. Steps and the health countdown come from following the job;
// from the overview alone only the current step is known.
const PROGRESS_STEPS = Object.freeze([
  ["snapshotting", "Safety snapshot"],
  ["upgrading", "Install updates"],
  ["rebooting", "Restart"],
  ["verifying", "Health check"],
  [null, "Done, or rolled back"]
]);

const clockTime = (at) => new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

/** Pure: what the progress block shows for a running job, or null. */
export function patchProgress(running, now = Date.now(), receivedAt = null) {
  if (!running || typeof running !== "object") return null;
  if (running.state === "handed_to_norco") return { single: "norco is patching it." };
  const steps = list(running.steps);
  const startOf = (state) => steps.find((step) => step?.state === state) ?? null;
  // "done" without an outcome yet is the last step (the engine is wrapping up),
  // never the first; any other unknown state starts at the beginning.
  const cur = running.state === "done"
    ? PROGRESS_STEPS.length - 1
    : Math.max(0, PROGRESS_STEPS.findIndex(([state]) => state === running.state));
  const rows = PROGRESS_STEPS.map(([state, label], i) => {
    const finished = i < cur ? securityTime(startOf(PROGRESS_STEPS[i + 1][0])?.at) : null;
    const note = typeof startOf(state)?.note === "string" ? startOf(state).note : null;
    return { label, state: i < cur ? "done" : i === cur ? "now" : "todo", finished, note };
  });
  let leftText = null;
  let byText = null;
  if (running.state === "verifying" && isNumber(running.healthLeftMs)) {
    const elapsed = isNumber(receivedAt) ? Math.max(0, now - receivedAt) : 0;
    const left = Math.max(0, running.healthLeftMs - elapsed);
    if (left > 0) {
      const seconds = Math.ceil(left / 1000);
      leftText = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")} left`;
      byText = `If ${machineLabel(running)} isn't healthy by ${clockTime(now + left)}, it rolls back to the snapshot by itself.`;
    } else {
      leftText = "Deciding…";
    }
  }
  const stepText = running.state === "confirmed" ? "Starting" : `Step ${cur + 1} of 5: ${PROGRESS_STEPS[cur][1].toLowerCase()}`;
  return { single: null, cur, rows, stepText, leftText, byText };
}

function progressBlock(engine, job, now) {
  const polled = job?.job && typeof job.job === "object" ? job.job : null;
  if (polled?.outcome) return "";
  const followed = job?.running && typeof job.running === "object" ? job.running : null;
  const running = followed ?? polled ?? (engine.running && typeof engine.running === "object" ? engine.running : null);
  const model = patchProgress(running, now, job?.receivedAt ?? null);
  if (!model) return "";
  if (model.single) {
    return `<div class="calm-progress"><p class="calm-progress__now" role="status">${escapeHtml(model.single)}</p><p class="calm-muted">norco patches this machine itself, so its steps aren't shown here.</p></div>`;
  }
  const bar = PROGRESS_STEPS.map((_, i) => `<span class="calm-seg is-${i < model.cur ? "done" : i === model.cur ? "now" : "todo"}"></span>`).join("");
  const rows = model.rows.map((row) => {
    const aside = row.state === "now" && model.leftText
      ? model.leftText
      : [row.note, row.state === "done" ? (row.finished === null ? "Done" : `Done ${clockTime(row.finished)}`) : null].filter(Boolean).join(" · ");
    return `<li class="calm-progress__step is-${row.state}"><span class="calm-progress__mark" aria-hidden="true"></span><span>${escapeHtml(row.label)}</span>${aside ? `<span class="calm-progress__aside">${escapeHtml(aside)}</span>` : ""}</li>`;
  }).join("");
  return `<div class="calm-progress"><div class="calm-bar" aria-hidden="true">${bar}</div><p class="calm-progress__now" role="status">${escapeHtml(model.stepText)}</p><ol class="calm-progress__steps">${rows}</ol>${model.byText ? `<p class="calm-muted">${escapeHtml(model.byText)}</p>` : ""}</div>`;
}

function recentFold(engine, expanded, now) {
  const recent = list(engine.recent);
  const rows = recent.map((job) => {
    const ended = securityTime(job?.endedAt);
    const when = ended === null ? "still going" : `${securityAge(ended, now)} ago`;
    const from = job?.origin === "helmsman" ? " · from Helmsman" : "";
    return calmLine({ word: outcomeWord(job?.outcome, job?.state), tone: outcomeTone(job?.outcome), text: machineLabel(job), aside: `${when}${from}` });
  });
  return foldRow({
    id: PATCHING_FOLDS.recent,
    title: "Recent patches",
    summary: recent.length ? String(recent.length) : "None yet",
    body: rows.join("") || `<p class="calm-muted">No patches in the last 30 days.</p>`,
    open: expanded.has(PATCHING_FOLDS.recent)
  });
}

function noResultsFold(engine, expanded) {
  const rows = list(engine.noResults);
  if (!rows.length) return "";
  return foldRow({
    id: PATCHING_FOLDS.noResults,
    title: "Didn't report",
    summary: `${rows.length} ${rows.length === 1 ? "needs" : "need"} a look`,
    tone: "warn",
    body: `<p class="calm-muted">Wazuh has no results for these, and apt couldn't be asked either, so what's waiting on them is unknown.</p>${rows.map((row) => calmLine({ text: machineLabel(row) })).join("")}`,
    open: expanded.has(PATCHING_FOLDS.noResults)
  });
}

function aptFold(engine, expanded, now) {
  const apt = engine.aptCheck && typeof engine.aptCheck === "object" ? engine.aptCheck : null;
  let summary;
  let tone = "quiet";
  let body;
  if (!apt) {
    summary = "Unknown";
    tone = "warn";
    body = "The engine didn't say how its apt check is doing.";
  } else if (apt.enabled !== true) {
    summary = "Off";
    body = "apt is only asked when Wazuh has no results. Turn it on in the admin page's settings.";
  } else if (apt.runnerTooOld === true) {
    summary = "Needs norco's runner reinstalled";
    tone = "warn";
    body = "norco's runner is too old for the apt check. Reinstall it (rollout step 3a).";
  } else if (isNumber(apt.failing) && apt.failing > 0) {
    summary = `Couldn't ask ${plural(apt.failing, "machine")}`;
    tone = "warn";
    body = "apt couldn't be asked on some machines. The admin page lists them.";
  } else {
    summary = apt.running === true ? "Running now" : securityTime(apt.lastAt) === null ? "Not run yet" : `Last ran ${securityClock(apt.lastAt, now)}`;
    body = "Asks apt what's waiting on machines Wazuh has no results for.";
  }
  return foldRow({ id: PATCHING_FOLDS.apt, title: "Daily apt check", summary, tone, body: `<p class="calm-muted">${escapeHtml(body)}</p>`, open: expanded.has(PATCHING_FOLDS.apt) });
}

function setupFold(response, engine, expanded) {
  if (response?.canPatch === true) return "";
  let summary;
  let body;
  if (response?.patchKeyConfigured !== true) {
    summary = "Patching from Helmsman isn't set up";
    body = "To patch from here: on the admin page's Access tab, turn on Allow Helmsman to patch and copy the key. Then paste it into the Patch key field of this engine's connector, under Infrastructure → Connectors.";
  } else if (engine.patchFromHelmsman !== true) {
    summary = "The engine doesn't allow patching from Helmsman";
    body = "A patch key is saved here, but the engine has none. Turn on Allow Helmsman to patch on the admin page's Access tab, then save the new key here.";
  } else {
    summary = "Patching paused";
    body = "The engine isn't reporting right now, so the buttons are hidden until it answers.";
  }
  return foldRow({ id: PATCHING_FOLDS.setup, title: "Patch from Helmsman", summary, body: `<p class="calm-muted">${escapeHtml(body)}</p>`, open: expanded.has(PATCHING_FOLDS.setup) });
}

function wazuhLine(engine, expanded) {
  const trouble = engine.wazuhTrouble && typeof engine.wazuhTrouble === "object" ? engine.wazuhTrouble : null;
  if (!trouble) return "";
  const lines = list(trouble.lines).map((line) => `<p>${escapeHtml(String(line ?? ""))}</p>`).join("");
  const steps = list(trouble.steps).map((step) => `<li>${escapeHtml(String(step ?? ""))}</li>`).join("");
  return foldRow({
    id: PATCHING_FOLDS.wazuh,
    title: typeof trouble.title === "string" && trouble.title ? trouble.title : "Wazuh is having trouble",
    summary: "Wazuh",
    tone: "warn",
    body: `${lines}${steps ? `<ol class="calm-steps">${steps}</ol>` : ""}`,
    open: expanded.has(PATCHING_FOLDS.wazuh)
  });
}

function stopControl(canAct, confirmStop, busy) {
  if (!canAct) return "";
  if (confirmStop) {
    return `<div class="calm-confirm" role="group" aria-label="Emergency stop"><p>Stop all patching? Only the admin page can turn it back on.</p><div class="calm-actions">${actionButton({ cls: "button button--danger", action: "patch-stop", label: "Stop patching", verb: "Stopping", mine: busy, anyBusy: busy })}<button class="button" type="button" data-security-action="patch-stop-keep">Keep going</button></div></div>`;
  }
  return `<button class="button button--compact calm-stop" type="button" data-security-action="patch-stop-ask">Emergency stop</button>`;
}

/**
 * The Patching page. `view`: { response, job: {job, running, error}|null,
 * expanded: Set, now, busy: action name|null, busyVmid: the machine being
 * previewed|null, error: sentence|null, confirmStop: boolean }.
 */
export function renderSecurityPatching({ response = null, job = null, expanded = new Set(), now = Date.now(), busy = null, busyVmid = null, error = null, confirmStop = false } = {}) {
  const header = (aside = "") => `<header class="sec-header"><div><span class="section-kicker">Security</span><h2>Patching</h2></div>${aside}</header>`;
  if (!response) return `<div class="sec-page calm-page">${header()}<p class="sec-loading">Loading patching…</p></div>`;
  if (response.reason === "NOT_CONFIGURED") return `<div class="sec-page calm-page">${header()}${connectCard()}</div>`;
  const engine = engineOf(response);
  if (!engine) {
    return `<div class="sec-page calm-page">${header()}${outageBanner(response, null, now)}<p class="calm-muted">Patching: unknown.</p></div>`;
  }
  const stopped = engine.stop?.any === true;
  const running = Boolean(engine.running) || Boolean(job?.job && !job.job.outcome);
  const canPatch = response.canPatch === true;
  const canAct = canPatch && !stopped && !running;
  const stopDetail = list(engine.needsYou).find((entry) => entry?.kind === "stop")?.detail ?? null;
  const waiting = list(engine.waiting);
  const waitingCard = waiting.length
    ? `<section class="calm-card" aria-label="Waiting">${waiting.map((row) => waitingRow(row, { canAct, busy: Boolean(busy), busyVmid: busy === "preview" ? busyVmid : null })).join("")}</section>`
    : "";
  const failed = list(engine.needsYou).filter((entry) => entry?.kind === "failed")
    .map((entry) => calmLine({ word: "Failed", tone: "bad", text: typeof entry.text === "string" ? entry.text : "A patch failed", action: adminLink(engine.adminUrl, "Details on the admin page") }))
    .join("");
  const jobLine = runningLine(engine, job, engine.adminUrl) + progressBlock(engine, job, now);
  const rare = [
    recentFold(engine, expanded, now),
    noResultsFold(engine, expanded),
    aptFold(engine, expanded, now),
    setupFold(response, engine, expanded),
    `<div class="calm-line" data-calm-row="admin"><span class="calm-line__text">Settings and snapshots</span>${adminLink(engine.adminUrl, "Admin page")}</div>`
  ].join("");
  return `<div class="sec-page calm-page">
    ${header(stopped ? "" : stopControl(canPatch, confirmStop, busy === "stop"))}
    ${outageBanner(response, null, now)}
    ${stopBanner(engine.stop, engine.adminUrl, stopDetail)}
    ${error ? `<p class="calm-error" role="alert">${escapeHtml(error)}</p>` : ""}
    ${wazuhLine(engine, expanded)}
    ${jobLine || failed ? `<section class="calm-card" aria-label="Now">${jobLine}${failed}</section>` : ""}
    ${waitingCard}
    <section class="calm-card calm-card--rare" aria-label="More">${rare}</section>
  </div>`;
}

// ------------------------------------------------------- preview sheet --

function countdown(expiresAt, now) {
  const at = securityTime(expiresAt);
  if (at === null) return { text: "Expiry unknown", expired: false };
  const left = at - now;
  if (left <= 0) return { text: "This preview expired", expired: true };
  const seconds = Math.ceil(left / 1000);
  return { text: `Expires in ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`, expired: false };
}

function packageRows(view, expanded) {
  const packages = view.packages && typeof view.packages === "object" ? view.packages : {};
  const updates = list(packages.update);
  const shown = updates.slice(0, 5).map((row) => calmLine({ text: String(row?.pkg ?? "unknown"), aside: `${row?.from || "?"} → ${row?.to || "?"}` })).join("");
  const rest = updates.slice(5);
  const more = rest.length
    ? foldRow({ id: PATCHING_FOLDS.packages, title: `+ ${rest.length} more`, body: rest.map((row) => calmLine({ text: String(row?.pkg ?? "unknown"), aside: `${row?.from || "?"} → ${row?.to || "?"}` })).join(""), open: expanded.has(PATCHING_FOLDS.packages) })
    : "";
  const extra = [];
  const newInstall = list(packages.newInstall);
  if (newInstall.length) extra.push(calmLine({ text: plural(newInstall.length, "new package"), aside: newInstall.map((row) => row?.pkg).filter(Boolean).join(", ") }));
  const remove = list(packages.remove);
  if (remove.length) extra.push(calmLine({ word: "Removes", tone: "warn", text: plural(remove.length, "package"), aside: remove.join(", ") }));
  const keptBack = list(packages.keptBack);
  if (keptBack.length) extra.push(calmLine({ text: `${keptBack.length} kept back`, aside: keptBack.join(", ") }));
  const total = isNumber(view.count) ? view.count : updates.length;
  return `<section class="calm-card" aria-label="Packages"><h3 class="calm-heading">${escapeHtml(plural(total, "package"))}</h3>${shown}${more}${extra.join("")}</section>`;
}

function warningRows(view) {
  const rows = [];
  if (view.mayReboot === true) rows.push(calmLine({ word: "Restart", tone: "warn", text: "May restart this machine" }));
  if (typeof view.unreachableWarning === "string" && view.unreachableWarning) {
    const because = list(view.unreachableBecause).filter((reason) => typeof reason === "string" && reason);
    rows.push(calmLine({ word: "Offline", tone: "warn", text: view.unreachableWarning, aside: because.join(" · ") }));
  }
  const foreign = list(view.packages?.foreign).filter((pkg) => typeof pkg === "string" && pkg);
  if (foreign.length) rows.push(calmLine({ word: "Outside", tone: "warn", text: `From outside Debian or Ubuntu: ${foreign.join(", ")}` }));
  if (typeof view.dependsOn === "string" && view.dependsOn) rows.push(calmLine({ word: "Depends", tone: "warn", text: `Other things rely on this machine: ${view.dependsOn}` }));
  const containers = list(view.noRestartContainers);
  if (containers.length) rows.push(calmLine({ word: "Containers", tone: "warn", text: `These won't restart by themselves: ${containers.join(", ")}` }));
  // Not knowing is not the same as none: say so.
  if (view.noRestartContainersKnown !== true) rows.push(calmLine({ word: "Unknown", tone: "warn", text: "Couldn't tell which containers won't restart by themselves" }));
  return rows.length ? `<section class="calm-card" aria-label="Before you patch">${rows.join("")}</section>` : "";
}

function checksFold(view, expanded) {
  const checks = list(view.preflight);
  const failing = checks.filter((check) => check?.state !== "ok");
  const tone = failing.length ? "bad" : "quiet";
  const rows = checks.map((check) => calmLine({
    word: lookup(CHECK_WORDS, check?.state) ?? "Unknown",
    tone: check?.state === "ok" ? "quiet" : "bad",
    text: typeof check?.label === "string" ? check.label : "Check",
    aside: check?.state !== "ok" && typeof check?.reason === "string" ? check.reason : ""
  })).join("");
  return foldRow({
    id: PATCHING_FOLDS.checks,
    title: "Checks",
    summary: !checks.length ? "None reported" : failing.length ? `${failing.length} didn't pass` : "All passed",
    tone,
    body: rows,
    open: failing.length > 0 || expanded.has(PATCHING_FOLDS.checks)
  });
}

/**
 * The preview sheet. `view`: { preview: {job, view}, now, busy, error,
 * expanded, adminUrl }. Patch now exists only here, only when the engine
 * says every check passed and the preview hasn't expired.
 */
export function renderPatchPreview({ preview, now = Date.now(), busy = null, error = null, expanded = new Set(), adminUrl = null } = {}) {
  const view = preview?.view && typeof preview.view === "object" ? preview.view : {};
  const jobId = typeof view.jobId === "string" ? view.jobId : preview?.job?.id;
  const clock = countdown(view.expiresAt, now);
  const canConfirm = view.ok === true && !clock.expired && typeof view.hash === "string" && typeof jobId === "string";
  const anyBusy = Boolean(busy);
  const cancel = actionButton({ cls: "button", action: "patch-cancel", attrs: ` data-job-id="${escapeHtml(jobId ?? "")}"`, label: "Cancel preview", verb: "Cancelling", mine: busy === "cancel", anyBusy });
  let actions;
  if (canConfirm) {
    actions = `${actionButton({ cls: "button button--primary", action: "patch-confirm", attrs: ` data-job-id="${escapeHtml(jobId)}" data-hash="${escapeHtml(view.hash)}"`, label: "Patch now", verb: "Starting", mine: busy === "confirm", anyBusy })}${cancel}`;
  } else if (clock.expired && isNumber(view.vmid)) {
    actions = `${actionButton({ cls: "button button--primary", action: "patch-preview", attrs: ` data-vmid="${view.vmid}"`, label: "Preview again", verb: "Making the preview", mine: busy === "preview", anyBusy })}${cancel}`;
  } else {
    actions = cancel;
  }
  const removeOld = view.offerRemovePrevious === true
    ? calmLine({ word: "Snapshot", tone: "warn", text: "An old patch snapshot is in the way.", action: adminLink(adminUrl, "Remove the old snapshot on the admin page") })
    : "";
  return `<div class="sec-page calm-page calm-sheet" role="dialog" aria-labelledby="patch-preview-title">
    <header class="sec-header"><div><span class="section-kicker">Preview</span><h2 id="patch-preview-title">${escapeHtml(machineLabel(view))}</h2></div><span class="calm-word is-${clock.expired ? "warn" : "quiet"}">${escapeHtml(clock.text)}</span></header>
    ${error ? `<p class="calm-error" role="alert">${escapeHtml(error)}</p>` : ""}
    ${packageRows(view, expanded)}
    ${warningRows(view)}
    <section class="calm-card" aria-label="Checks">${checksFold(view, expanded)}${removeOld}</section>
    ${typeof view.rollbackWarning === "string" && view.rollbackWarning ? `<p class="calm-muted">A snapshot is taken first. If the patch fails, the engine rolls back to it. ${escapeHtml(view.rollbackWarning)}</p>` : ""}
    <div class="calm-actions">${actions}</div>
    <p class="calm-muted">Sends a Discord ping · listed as from Helmsman</p>
  </div>`;
}
