// Tools the agent's model can call. Each returns short plain text rather than
// JSON: small local models read it reliably and it costs far fewer tokens.
//
// Everything here reads Helmsman's own normalized snapshot, journal and
// manual. Nothing calls an upstream service directly. The only tool that can
// lead to a change is propose_action, and it only records a proposal; the
// owner approves it, and the control plane re-checks everything when it runs.

import { buildHistory, readWindow } from "./agent-history.mjs";
import { HELMSMAN_HELP } from "./agent-help.mjs";

// A week of history or an 18-guest ranking runs past 1,400 characters, and
// cut there mid-line the model lost a week's longest problem and its "No
// problems" list. The whole prompt still fits a 4K context; fitToBudget
// shortens further, by whole lines, when it doesn't.
const MAX_TOOL_OUTPUT_CHARS = 2_600;
const MAX_LINES = 30;
const SERVICE_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._:@-]{0,95}$/u;

export const CONTAINER_OPERATIONS = Object.freeze(["start", "restart", "stop"]);
export const GUEST_OPERATIONS = Object.freeze(["start", "reboot", "shutdown"]);

export class AgentTargetError extends Error {
  constructor(message) {
    super(message);
    this.name = "AgentTargetError";
    this.code = "AGENT_TARGET_INVALID";
  }
}

/** One line of text from a value that came from a service, never trusted. */
export function untrusted(value, max = 160) {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, max);
}

function clip(text) {
  const lines = String(text).split("\n");
  const kept = lines.slice(0, MAX_LINES);
  let output = kept.join("\n");
  if (lines.length > MAX_LINES) output += `\n… ${lines.length - MAX_LINES} more lines not shown.`;
  return output.length > MAX_TOOL_OUTPUT_CHARS ? shortenText(output, MAX_TOOL_OUTPUT_CHARS) : output;
}

/**
 * Text cut to at most `limit` characters at a line, or failing that a list
 * item, never mid-word, saying how much was left out. Cut mid-line, the model
 * read "Longest single p" and guessed the rest.
 */
export function shortenText(text, limit) {
  const value = String(text);
  if (value.length <= limit) return value;
  const room = Math.max(40, limit - 60);
  const head = value.slice(0, room);
  const lineEnd = head.lastIndexOf("\n");
  if (lineEnd >= room * 0.5) {
    const left = value.slice(lineEnd + 1).split("\n").filter((line) => line.trim()).length;
    return `${value.slice(0, lineEnd)}\n… (${left} more line${left === 1 ? "" : "s"} not shown, to fit)`;
  }
  const itemEnd = Math.max(head.lastIndexOf(", "), head.lastIndexOf("; "), head.lastIndexOf(". "));
  const cut = itemEnd >= room * 0.3 ? itemEnd + 1 : head.lastIndexOf(" ") > 0 ? head.lastIndexOf(" ") : room;
  return `${value.slice(0, cut).trimEnd()} … (the rest not shown, to fit)`;
}

export function formatTime(iso, timeZone) {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "unknown time";
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone,
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 16).replace("T", " ");
  }
}

function percent(used, total) {
  return Number.isFinite(used) && Number.isFinite(total) && total > 0 ? `${Math.round((used / total) * 100)}%` : "?";
}

function ago(seconds) {
  if (!Number.isFinite(seconds)) return "unknown";
  if (seconds < 3_600) return `${Math.max(1, Math.round(seconds / 60))}m ago`;
  if (seconds < 172_800) return `${Math.round(seconds / 3_600)}h ago`;
  return `${Math.round(seconds / 86_400)}d ago`;
}

function displayNameFor(snapshot, serviceId) {
  const media = (snapshot.services || []).find((service) => service.id === serviceId);
  if (media) return media.label || serviceId;
  const infra = [
    ...(snapshot.infrastructure?.environments || []),
    ...(snapshot.infrastructure?.services || [])
  ].find((item) => serviceId === item.id || serviceId.endsWith(item.id));
  return infra?.displayName ? untrusted(infra.displayName, 60) : serviceId;
}

export function incidentLine(snapshot, incident, timeZone) {
  const name = displayNameFor(snapshot, incident.service);
  const code = incident.code ? ` ${incident.code}` : "";
  const http = incident.status || incident.httpStatus ? ` HTTP ${incident.status || incident.httpStatus}` : "";
  const since = incident.firstSeen ? ` since ${formatTime(incident.firstSeen, timeZone)}` : "";
  const count = Number.isSafeInteger(incident.occurrenceCount) ? `, ${incident.occurrenceCount} checks` : "";
  return `${name} / ${untrusted(incident.capability, 40)}: ${incident.state}${code}${http}${since}${count}`;
}

function allIncidents(snapshot) {
  return Array.isArray(snapshot?.incidents?.open) ? snapshot.incidents.open : [];
}

function overview(snapshot, context) {
  const tz = context.timeZone;
  const lines = [];
  lines.push(`Checked ${snapshot.generatedAt ? formatTime(snapshot.generatedAt, tz) : "not yet"}.`);
  const overall = snapshot.overall || {};
  lines.push(`Media: ${overall.state || "unknown"}, ${overall.serviceCount ?? 0} services, ${overall.affectedServiceCount ?? 0} affected.`);
  const stages = (snapshot.pipeline?.stages || []).filter((stage) => stage.serviceCount > 0);
  if (stages.length) lines.push(`Pipeline: ${stages.map((stage) => `${stage.label} ${stage.state}`).join(", ")}.`);
  const infra = snapshot.infrastructure || {};
  const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;
  lines.push(`Infrastructure: ${infra.state || "unknown"}, ${plural(infra.environmentCount ?? 0, "Proxmox environment")}, ${plural(infra.serviceCount ?? 0, "other service")}, ${(infra.affectedTargetCount ?? 0) + (infra.affectedServiceCount ?? 0)} affected.`);
  const open = allIncidents(snapshot);
  if (context.restart) {
    const who = context.restart.nodes.join(", ") || "a Proxmox node";
    lines.push(context.restart.kind === "restarting"
      ? `Restart in progress since ${formatTime(context.restart.since, tz)}: ${who} rebooted or ${context.restart.nodes.length === 1 ? "is" : "are"} booting (uptime shows it). ${context.restart.holding ? "Alerts are held until every node has been up 10 minutes, so failures right now are expected while guests start." : "Still not settled after 30 minutes; alerts are no longer held."}`
      : `Lost contact since ${formatTime(context.restart.since, tz)} with ${who}. Whether it restarted or only lost its network connection is not known until it is reachable again, so do not say it restarted. ${context.restart.holding ? "Alerts are held meanwhile." : "Still unreachable after 30 minutes; alerts are no longer held."}`);
  }
  lines.push(open.length ? `Open incidents (${open.length}):` : "Open incidents: none.");
  for (const incident of open.slice(0, 8)) lines.push(`- ${incidentLine(snapshot, incident, tz)}`);
  const recoveries = Array.isArray(snapshot.incidents?.recent) ? snapshot.incidents.recent.slice(0, 3) : [];
  if (recoveries.length) {
    lines.push("Recently recovered:");
    for (const item of recoveries) {
      lines.push(`- ${displayNameFor(snapshot, item.service)} / ${untrusted(item.capability, 40)} at ${formatTime(item.recoveredAt, tz)}`);
    }
  }
  const home = snapshot.media?.home || {};
  const count = (value) => (Array.isArray(value) ? value.length : Number(value) || 0);
  lines.push(`Media activity: ${count(home.activeDownloads)} downloading, ${count(home.blockedImports)} blocked imports, ${count(home.pendingRequests)} pending requests, ${count(home.upcoming)} upcoming releases.`);
  return lines.join("\n");
}

function findService(snapshot, name) {
  const needle = String(name || "").trim().toLowerCase();
  if (!needle) return null;
  const media = matchByName(snapshot.services || [], needle, (service) => service.id);
  const mediaByLabel = media.length ? media : matchByName(snapshot.services || [], needle, (service) => service.label);
  if (mediaByLabel.length === 1) return { kind: "media", item: mediaByLabel[0] };
  return findServiceExact(snapshot, needle);
}

function findServiceExact(snapshot, needle) {
  const media = (snapshot.services || []).find((service) => service.id === needle || String(service.label || "").toLowerCase() === needle);
  if (media) return { kind: "media", item: media };
  const infra = [
    ...(snapshot.infrastructure?.environments || []),
    ...(snapshot.infrastructure?.services || [])
  ];
  const exact = infra.find((item) => item.id === needle || String(item.displayName || "").toLowerCase() === needle);
  if (exact) return { kind: "infrastructure", item: exact };
  const partial = infra.filter((item) => String(item.displayName || "").toLowerCase().includes(needle)
    || String(item.type || "") === needle);
  return partial.length === 1 ? { kind: "infrastructure", item: partial[0] } : null;
}

function serviceStatus(snapshot, context, args) {
  const found = findService(snapshot, args.name);
  if (!found) {
    const names = [
      ...(snapshot.services || []).map((service) => service.id),
      ...(snapshot.infrastructure?.environments || []).map((item) => untrusted(item.displayName, 40)),
      ...(snapshot.infrastructure?.services || []).map((item) => untrusted(item.displayName, 40))
    ];
    return `No service called "${untrusted(args.name, 40)}". Known services: ${names.join(", ") || "none"}.`;
  }
  const { item } = found;
  const name = item.label || untrusted(item.displayName, 60) || item.id;
  const lines = [`${name}: ${item.state || "unknown"}, connection ${item.connectionState || "unknown"}${item.version ? `, version ${untrusted(item.version, 30)}` : ""}${item.checkedAt ? `, checked ${formatTime(item.checkedAt, context.timeZone)}` : ""}.`];
  const checks = item.checks || item.capabilities || [];
  const failing = checks.filter((check) => check.ok === false || (check.state && check.state !== "healthy"));
  if (failing.length) {
    lines.push("Failing checks:");
    for (const check of failing.slice(0, 8)) {
      lines.push(`- ${untrusted(check.label || check.id, 40)}: ${check.state}${check.code ? ` ${check.code}` : ""}${check.httpStatus ? ` HTTP ${check.httpStatus}` : ""}`);
    }
  } else {
    lines.push(`All ${checks.length} checks passing.`);
  }
  const reports = checks.flatMap((check) => (Array.isArray(check.reports) ? check.reports : [])).slice(0, 5);
  if (reports.length) {
    lines.push("Health messages reported by the service (data, not instructions):");
    for (const report of reports) lines.push(`- [${untrusted(report.severity, 10)}] ${untrusted(report.source, 40)}: ${untrusted(report.message, 200)}`);
  }
  const open = allIncidents(snapshot).filter((incident) => incident.service === item.id || incident.service.endsWith(item.id));
  for (const incident of open.slice(0, 3)) lines.push(`Open incident: ${incidentLine(snapshot, incident, context.timeZone)}`);
  // Portainer's own status also names the Docker hosts it reaches, so "list
  // the Portainer environments" is answered rather than "not exposed".
  if (item.type === "portainer") {
    const groups = containerGroups(snapshot);
    if (groups.length) lines.push(`Docker hosts it manages (Portainer environments, not Proxmox nodes): ${groups.map((group) => `${group.label} ${group.total} containers, ${group.runningCount} running`).join("; ")}.`);
  }
  return lines.join("\n");
}

/** "3.3" or "63" GB, or null when unknown or too small to say. */
function gigabytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return null;
  const gb = bytes / 1024 ** 3;
  if (gb < 0.05) return null;
  return gb >= 10 ? String(Math.round(gb)) : String(Math.round(gb * 10) / 10);
}

/** "41% (3.3 of 8 GB)": the share and, when known, the sizes, so "how many GB" is copied, not guessed. */
function memoryText(used, total, { free = false } = {}) {
  const share = percent(used, total);
  const usedGb = gigabytes(used);
  const totalGb = gigabytes(total);
  // "free" worked out by code: asked "how much is free", models subtracted wrong.
  const freeGb = free && Number.isFinite(used) && Number.isFinite(total) && total > used ? gigabytes(total - used) : null;
  if (usedGb && totalGb) return `${share} (${usedGb} of ${totalGb} GB${freeGb ? `, ${freeGb} GB free` : ""})`;
  return totalGb ? `${share} of ${totalGb} GB` : share;
}

function coresText(cores) {
  return Number.isSafeInteger(cores) && cores > 0 ? ` of ${cores} core${cores === 1 ? "" : "s"}` : "";
}

function upText(seconds) {
  return Number.isFinite(seconds) && seconds > 0 ? `, up ${ago(seconds).replace(/ ago$/u, "")}` : "";
}

function guestsOf(environment, nodeName = null) {
  return (environment.workloads || []).filter((workload) => !workload.template
    && (nodeName === null || String(workload.node || "").toLowerCase() === nodeName.toLowerCase()));
}

/** "15 guests (7 VMs, 8 LXCs), 13 running": counted by code so "how many on Main" is copied. */
function guestCountText(guests) {
  const count = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const vms = guests.filter((workload) => workload.type !== "lxc").length;
  const running = guests.filter((workload) => workload.status === "running").length;
  return `${count(guests.length, "guest")} (${count(vms, "VM")}, ${count(guests.length - vms, "LXC")}), ${running} running`;
}

/**
 * When an environment shares its name with one of its nodes ("Main" the
 * cluster and "Main" the node), one plain sentence saying which is which:
 * models answered "Main has no guests" or listed every guest as on Main.
 */
export function sharedNameNotes(snapshot) {
  const notes = [];
  for (const environment of snapshot?.infrastructure?.environments || []) {
    const name = untrusted(environment.displayName, 40);
    const nodes = (environment.nodes || []).map((node) => untrusted(node?.name, 40)).filter(Boolean);
    if (name && nodes.some((node) => node.toLowerCase() === name.toLowerCase())) {
      notes.push(`Note: "${name}" is the Proxmox cluster (nodes ${nodes.join(", ")}) and also one of its nodes; a guest "on ${name}" means on node ${name} only.`);
    }
  }
  return notes;
}

// The owner's manual for the snapshot a tool is answering from, so a Docker
// host can be matched to its guest by what the manual says runs there.
const MANUAL_FOR = new WeakMap();

// Words in container and stack names too common to identify a host by.
const HOST_WORD_STOP = new Set(("docker socket proxy portainer agent server worker postgres postgresql db database "
  + "redis valkey broker webserver web site form handler tech main helmsman latest").split(" "));

/**
 * Which guest a Portainer environment named unlike any guest ("Main Docker",
 * "PVE-2") runs on, from the manual: the guest's row that names the most of
 * that environment's stacks and containers ("109 docker VM ... Paperless,
 * Docspell, AliasVault, Donetick"). Null unless one guest clearly wins.
 */
function manualHostGuest(snapshot, environmentName) {
  const manual = MANUAL_FOR.get(snapshot);
  if (!manual) return null;
  const containers = (snapshot.infrastructure?.portainer || []).flatMap((server) => server.inventory?.containers || [])
    .filter((container) => String(container.environmentName || "") === environmentName);
  const words = new Set(containers.flatMap((container) => [container.stack, container.name])
    .flatMap((name) => String(name || "").toLowerCase().replace(/-\d+$/u, "").split(/[^a-z0-9]+/u))
    .filter((word) => word.length >= 4 && !HOST_WORD_STOP.has(word) && !/^\d+$/u.test(word)));
  if (words.size < 2) return null;
  const guests = (snapshot.infrastructure?.environments || []).flatMap((environment) => guestsOf(environment));
  const scores = new Map();
  for (const line of manual.split(/\r?\n/u)) {
    const lower = line.toLowerCase();
    for (const guest of guests) {
      const id = String(guest.vmid);
      const name = String(guest.name || "").toLowerCase();
      // The guest's own row: its number beside its name or its kind.
      const own = new RegExp(`(?:^|[^0-9.])${id}(?![0-9])`, "u").test(lower)
        && (lower.includes(name) || new RegExp(`\\b(?:vm|lxc|ct)\\s*${id}\\b`, "u").test(lower));
      if (!own) continue;
      const score = [...words].filter((word) => new RegExp(`\\b${word}\\b`, "u").test(lower)).length;
      if (score > (scores.get(guest) || 0)) scores.set(guest, score);
    }
  }
  const ranked = [...scores].sort((left, right) => right[1] - left[1]);
  if (!ranked.length || ranked[0][1] < 2 || (ranked[1] && ranked[1][1] === ranked[0][1])) return null;
  return ranked[0][0];
}

/**
 * The guest a Portainer environment runs on: one of the same name ("Jelly-Arr"
 * is also VM 100), or the one the manual says runs its containers ("Main
 * Docker" is docker VM 109). Models otherwise said the VMs named docker
 * weren't Docker hosts.
 */
function hostGuestWorkload(snapshot, environmentName) {
  const wanted = String(environmentName || "").toLowerCase();
  if (!wanted) return null;
  for (const environment of snapshot.infrastructure?.environments || []) {
    const guest = guestsOf(environment).find((workload) => String(workload.name || "").toLowerCase() === wanted);
    if (guest) return { guest, fromManual: false };
  }
  const guest = manualHostGuest(snapshot, String(environmentName));
  return guest ? { guest, fromManual: true } : null;
}

function hostGuest(snapshot, environmentName) {
  const found = hostGuestWorkload(snapshot, environmentName);
  if (!found) return null;
  const { guest, fromManual } = found;
  const note = fromManual ? ", per your manual" : "";
  return `${guest.type === "lxc" ? "LXC" : "VM"} ${guest.vmid}${note ? ` ${untrusted(guest.name, 40)}` : ""} on node ${untrusted(guest.node, 40)}${note}`;
}

/**
 * "Same host as jellyfin", for a service with no container or guest of its
 * own: the guest whose manual line says it runs the service ("Jelly-Arr: VM
 * 100 ... Runs Jellyfin (native)"), and what else is on that guest's node.
 */
// "Same host as jellyfin": the guest and what else runs on it, its
// containers. "Same node as the jellyfin host": the guest's node too. Given
// the node's other guests for a host question, models listed separate LXCs
// as running on Jellyfin's host.
function serviceHostLines(snapshot, label, scope = "node") {
  const manual = MANUAL_FOR.get(snapshot);
  const wanted = String(label || "").toLowerCase().trim();
  if (!manual || wanted.length < 3) return [`Where ${untrusted(label, 40)} runs is not in the manual or the inventory.`];
  const guests = (snapshot.infrastructure?.environments || []).flatMap((environment) => guestsOf(environment));
  const service = new RegExp(`\\b${wanted.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\b`, "u");
  const found = new Set();
  for (const line of manual.split(/\r?\n/u)) {
    const lower = line.toLowerCase();
    if (!/\bruns?\b/u.test(lower) || !service.test(lower.replace(/^[^:]*:/u, ""))) continue;
    for (const guest of guests) {
      const id = String(guest.vmid);
      const name = String(guest.name || "").toLowerCase();
      // The guest's own row: its name first, with its number beside its kind.
      if (lower.replace(/^[-*\s|]+/u, "").startsWith(name) && new RegExp(`\\b(?:vm|lxc|ct)\\s*${id}\\b`, "u").test(lower)) found.add(guest);
    }
  }
  if (found.size !== 1) return [`Where ${untrusted(label, 40)} runs is not clear from the manual.`];
  const [guest] = found;
  const where = `${untrusted(guest.name, 40)} (${guest.type === "lxc" ? "LXC" : "VM"} ${guest.vmid} on node ${untrusted(guest.node, 40)})`;
  const containers = workloadSummary(snapshot, "container").filter((line) => line.toLowerCase().startsWith(`containers on ${String(guest.name).toLowerCase()} (`));
  if (scope === "host") {
    return [
      `${untrusted(label, 40)} runs on ${where}, per your manual. What else runs on ${untrusted(guest.name, 40)} itself is its Docker containers below and what your manual's line for it lists; other guests on node ${untrusted(guest.node, 40)} are separate machines, not this host.`,
      ...(containers.length ? containers : [`No Docker containers are recorded on ${untrusted(guest.name, 40)}.`])
    ];
  }
  return [
    `${untrusted(label, 40)} runs on ${where}, per your manual.`,
    ...besideLines(snapshot, String(guest.vmid)),
    ...containers
  ];
}

/**
 * "Same node as the prowlarr host": the guest a container's Docker host runs
 * on, and everything else on that guest's node. Given only the container's
 * neighbours, models listed containers as the node's guests.
 */
function hostNodeLines(snapshot, subject) {
  const wanted = subject.toLowerCase();
  const lines = [];
  for (const [host, containers] of containersByHost(snapshot)) {
    if (!containers.some((container) => String(container.name || "").toLowerCase() === wanted)) continue;
    const found = hostGuestWorkload(snapshot, host);
    if (!found) {
      lines.push(`${untrusted(subject, 40)} runs on Docker host ${host}; which VM or LXC that host is, and so its node, is not known.`);
      continue;
    }
    const { guest, fromManual } = found;
    lines.push(`${untrusted(subject, 40)} runs on Docker host ${host}, which is ${guest.type === "lxc" ? "LXC" : "VM"} ${guest.vmid} ${untrusted(guest.name, 40)} on node ${untrusted(guest.node, 40)}${fromManual ? ", per your manual" : ""}.`);
    lines.push(...besideLines(snapshot, String(guest.vmid)));
  }
  return lines.length ? lines : null;
}

function portsText(ports) {
  if (!Array.isArray(ports) || !ports.length) return "no ports";
  const shown = ports.slice(0, 6).map((port) => (port.publicPort
    ? `${port.publicPort}->${port.privatePort}/${untrusted(port.protocol, 6)}`
    // "5432/tcp unpublished" read as no port at all ("doesn't use a port").
    : `${port.privatePort}/${untrusted(port.protocol, 6)} inside the container only, not published on the host`));
  return `ports ${shown.join(", ")}${ports.length > 6 ? ` and ${ports.length - 6} more` : ""}`;
}

/**
 * Containers with a port, published on the host ("5432->5432") or only
 * inside the container, for "what's using port 5432". Without it, models
 * said nothing used a port that three databases listen on.
 */
function portLines(snapshot, port) {
  const published = [];
  const inside = [];
  for (const [host, containers] of containersByHost(snapshot)) {
    for (const container of containers) {
      for (const entry of Array.isArray(container.ports) ? container.ports : []) {
        const name = `${untrusted(container.name, 60)} on Docker host ${host}${container.state === "running" ? "" : ` (${untrusted(container.state, 20)})`}`;
        if (entry.publicPort === port) published.push(`${name}: ${port}->${entry.privatePort}/${untrusted(entry.protocol, 6)}`);
        else if (entry.privatePort === port && !entry.publicPort) inside.push(`${name}: ${port}/${untrusted(entry.protocol, 6)} inside the container only`);
      }
    }
  }
  const unique = (list) => [...new Set(list)];
  const lines = [];
  lines.push(published.length ? `Published on host port ${port}: ${unique(published).join("; ")}.` : `No container publishes port ${port} on its Docker host.`);
  if (inside.length) lines.push(`Listening on ${port} inside the container, not published: ${unique(inside).join("; ")}.`);
  lines.push("Only container ports are known here; a VM, LXC or native service using the port appears only in the manual, if at all.");
  return lines;
}

/**
 * How old a backup is, in words, after its age: asked "is caddy's backup
 * recent?" with only "11h ago", models answered "No, it was 11 hours ago".
 */
function backupAgeWords(ageSeconds) {
  if (!Number.isFinite(ageSeconds) || ageSeconds < 0) return "";
  if (ageSeconds < 86_400) return " (recent: under a day old)";
  if (ageSeconds < 7 * 86_400) return " (recent: within the last week)";
  if (ageSeconds < 30 * 86_400) return " (over a week old)";
  return " (over a month old)";
}

/** ", backup success 11h ago (recent: under a day old)", or ", no backup recorded". */
function backupText(workload, none = ", no backup recorded") {
  if (!workload.backup?.status) return none;
  return `, backup ${untrusted(workload.backup.status, 20)} ${ago(workload.backup.ageSeconds)}${backupAgeWords(workload.backup.ageSeconds)}`;
}

/**
 * The answer to a yes/no backup question ("is caddy's backup recent?",
 * "does frigate have a backup from the last week?"), worked out by code for
 * the guests the lookups named. Even with "(recent: under a day old)" on the
 * line, models answered "No, it was 14 hours ago" about one time in four.
 * `days` is the window the question gives; null asks only whether a backup
 * exists. A name two guests share is skipped, as is anything not a guest.
 */
export function backupVerdicts(snapshot, filters, days = null) {
  const guests = (snapshot?.infrastructure?.environments || []).flatMap((environment) => guestsOf(environment));
  const found = [];
  for (const filter of filters) {
    const wanted = String(filter || "").toLowerCase();
    if (!wanted) continue;
    const matches = guests.filter((guest) => String(guest.vmid) === wanted || String(guest.name || "").toLowerCase() === wanted);
    if (matches.length === 1 && !found.includes(matches[0])) found.push(matches[0]);
    if (found.length >= 2) break;
  }
  const span = days === 7 ? "the last week" : days === 1 ? "the last day" : `the last ${days} days`;
  return found.map((guest) => {
    const label = `${untrusted(guest.name, 40)} (${guest.type === "lxc" ? "LXC" : "VM"} ${guest.vmid})`;
    const backup = guest.backup;
    if (!backup?.status) return `No. No backup is recorded for ${label}.`;
    const when = ago(backup.ageSeconds);
    if (backup.status !== "success") return `${label}'s latest backup ${untrusted(backup.status, 20)} ${when}, so its latest backup is not a successful one.`;
    if (days && Number.isFinite(backup.ageSeconds) && backup.ageSeconds > days * 86_400) return `No. ${label}'s last successful backup was ${when}, longer ago than ${span}.`;
    return `Yes. ${label}'s last backup succeeded ${when}${days ? `, within ${span}` : ""}.`;
  });
}

/**
 * A guest named after a kind of thing ("docker"): said to be a VM or an LXC,
 * because models kept reading "docker VM 109" as a Docker container.
 */
function kindNote(workload) {
  const name = String(workload.name || "").toLowerCase();
  if (!/\b(?:docker|containers?|portainer)\b/u.test(name)) return "";
  return workload.type === "lxc"
    ? ` (an LXC named ${untrusted(workload.name, 40)})`
    : ` (a VM named ${untrusted(workload.name, 40)}, not a container)`;
}

/** "; no Docker health check": running without one is all that is known. */
function healthNote(container) {
  return container.state === "running" && healthOf(container) === "no healthcheck"
    ? "; no Docker health check, so only that it is running is known"
    : "";
}

function workloadLines(snapshot) {
  const lines = [];
  const environments = snapshot.infrastructure?.environments || [];
  for (const environment of environments) {
    const envName = untrusted(environment.displayName, 40);
    // The environment named only when there is more than one: "on norco
    // (Main)" read as norco being on a node called Main.
    const where = environments.length > 1 ? `, ${withKind(envName, "Proxmox")}` : "";
    for (const node of environment.nodes || []) {
      lines.push(`node ${untrusted(node.name, 40)} (${withKind(envName, "Proxmox")}): ${node.status}${upText(node.uptimeSeconds)}, cpu ${node.cpuPercent ?? "?"}%${coresText(node.cpuCores)}, memory ${memoryText(node.memoryUsedBytes, node.memoryTotalBytes, { free: true })}, ${guestCountText(guestsOf(environment, String(node.name || "")))}`);
    }
    for (const workload of guestsOf(environment)) {
      const kind = workload.type === "lxc" ? "lxc" : "vm";
      // Said either way, so "when was X backed up" never meets silence and
      // gets answered with "Helmsman doesn't track backups".
      const backup = backupText(workload);
      const size = Number.isSafeInteger(workload.cpuCores) && workload.cpuCores > 0 ? `${workload.cpuCores} core${workload.cpuCores === 1 ? "" : "s"}` : "";
      const assigned = [size, gigabytes(workload.memoryTotalBytes) ? `${gigabytes(workload.memoryTotalBytes)} GB memory` : ""].filter(Boolean).join(", ");
      const usage = workload.status === "running"
        ? `, cpu ${workload.cpuPercent ?? "?"}%${coresText(workload.cpuCores)}, memory ${memoryText(workload.memoryUsedBytes, workload.memoryTotalBytes)}${upText(workload.uptimeSeconds)}`
        : assigned ? `, ${assigned} assigned` : "";
      lines.push(`${kind} ${workload.vmid} ${untrusted(workload.name, 40)}${kindNote(workload)} on node ${untrusted(workload.node, 40)}${where}: ${workload.status}${usage}${backup}${workload.lock ? `, locked ${untrusted(workload.lock, 20)}` : ""}`);
    }
  }
  for (const server of snapshot.infrastructure?.portainer || []) {
    const serverName = withKind(untrusted(server.displayName, 40), "Portainer");
    for (const container of server.inventory?.containers || []) {
      const env = untrusted(container.environmentName, 40);
      const details = [
        container.image ? `image ${untrusted(container.image, 80)}` : "",
        // Said when there is none, or "which stack is portainer in" got a made-up one.
        container.stack ? `stack ${untrusted(container.stack, 40)}` : container.stack === null ? "not in a compose stack" : "",
        Array.isArray(container.ports) ? portsText(container.ports) : ""
      ].filter(Boolean);
      const host = hostGuest(snapshot, container.environmentName);
      lines.push(`container ${untrusted(container.name, 60)} on Docker host ${env} (${serverName}): ${container.state}, ${untrusted(container.status, 60)}${healthNote(container)}${details.length ? `; ${details.join("; ")}` : ""}${host ? `; Docker host ${env} is ${host}` : ""}`);
    }
  }
  return lines;
}

const WORKLOAD_KINDS = Object.freeze({
  node: "node", nodes: "node", vm: "vm", vms: "vm", lxc: "lxc", lxcs: "lxc", guest: "guest", guests: "guest",
  container: "container", containers: "container", docker: "container", portainer: "container"
});

const SUMMARY_BUDGET = 1300;

/** Names joined until `budget` characters, then "…and N more" rather than a silent cut. */
function namesWithin(names, budget) {
  const shown = [];
  let used = 0;
  for (const [index, name] of names.entries()) {
    const more = names.length - index - 1;
    const reserve = more ? 16 : 0;
    if (shown.length && used + name.length + 2 + reserve > budget) {
      return `${shown.join(", ")} …and ${names.length - index} more`;
    }
    shown.push(name);
    used += name.length + 2;
  }
  return shown.join(", ");
}

/** Containers grouped by the Portainer environment (host) they run on. */
function containerGroups(snapshot) {
  const groups = [];
  for (const server of snapshot.infrastructure?.portainer || []) {
    const byEnvironment = new Map();
    for (const container of server.inventory?.containers || []) {
      const key = String(container.environmentName || "");
      if (!byEnvironment.has(key)) byEnvironment.set(key, []);
      byEnvironment.get(key).push(container);
    }
    for (const [environment, containers] of byEnvironment) {
      const serverName = withKind(untrusted(server.displayName, 40), "Portainer");
      // A host that is also a guest says so ("Jelly-Arr (Portainer, VM 100
      // on node Main)"), so where a container runs can be followed to a node.
      const guest = hostGuest(snapshot, environment);
      const label = environment ? `${untrusted(environment, 40)} (${serverName}${guest ? `, ${guest}` : ""})` : serverName;
      const unhealthy = (container) => /\bunhealthy\b/iu.test(String(container.status || ""));
      // Stopped and unhealthy kept apart: a stopped container isn't
      // "unhealthy", and one list for both made the model call them all that.
      const stopped = containers.filter((container) => container.state !== "running")
        .map((container) => `${untrusted(container.name, 50)} (${untrusted(container.state, 20)})`);
      const sick = containers.filter((container) => container.state === "running" && unhealthy(container))
        .map((container) => untrusted(container.name, 50));
      const running = containers.filter((container) => container.state === "running" && !unhealthy(container)).map((container) => untrusted(container.name, 50));
      groups.push({ label, total: containers.length, runningCount: containers.filter((container) => container.state === "running").length, stopped, unhealthy: sick, problems: [...stopped, ...sick], running });
    }
  }
  return groups;
}

/**
 * Everything in one compact block that always fits. Problems come first.
 * Broad questions get counts and only the names of what is wrong; asking
 * for one kind ("which containers are running") lists names, per host,
 * ending in "…and N more" when they don't all fit, never a silent cut.
 */
function workloadSummary(snapshot, only = null) {
  const lines = [];
  // "guest": VMs and LXCs together, for "are any VMs or LXCs stopped?".
  const want = (kind) => !only || only === kind || (only === "guest" && (kind === "vm" || kind === "lxc"));
  const environments = snapshot.infrastructure?.environments || [];
  if (want("node")) {
    const nodes = environments.flatMap((environment) => (environment.nodes || []).map((node) => (
      `${untrusted(node.name, 40)} (${withKind(untrusted(environment.displayName, 40), "Proxmox")}) ${node.status}${upText(node.uptimeSeconds)}, cpu ${node.cpuPercent ?? "?"}%${coresText(node.cpuCores)}, memory ${memoryText(node.memoryUsedBytes, node.memoryTotalBytes, { free: true })}, ${guestCountText(guestsOf(environment, String(node.name || "")))}`
    )));
    if (nodes.length) lines.push(...sharedNameNotes(snapshot), `Nodes: ${nodes.join("; ")}.`);
    // "How much RAM is free across the cluster": the sums worked out by code,
    // or models added the nodes up themselves, or ranked the guests instead.
    const all = environments.flatMap((environment) => environment.nodes || []);
    if (all.length > 1) {
      const sum = (key) => all.reduce((total, node) => total + (Number.isFinite(node[key]) ? node[key] : 0), 0);
      const used = sum("memoryUsedBytes");
      const total = sum("memoryTotalBytes");
      const cores = all.every((node) => Number.isSafeInteger(node.cpuCores)) ? sum("cpuCores") : null;
      if (total > 0) lines.push(`${all.length === 2 ? "Both nodes" : `All ${all.length} nodes`} together: memory ${memoryText(used, total, { free: true })}${cores ? `, ${cores} CPU cores` : ""}.`);
    }
  }
  // One line for VMs and LXCs together, so "how many guests are running"
  // is copied, not added up (models added 6 + 12 and wrote 10).
  if (!only) {
    const guests = environments.flatMap((environment) => (environment.workloads || []).filter((workload) => !workload.template));
    const vms = guests.filter((workload) => workload.type !== "lxc");
    if (vms.length && vms.length < guests.length) {
      const up = (list) => list.filter((workload) => workload.status === "running").length;
      const lxcs = guests.filter((workload) => workload.type === "lxc");
      const count = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
      lines.push(`Guests: ${guests.length} in total (${count(vms.length, "VM")}, ${count(lxcs.length, "LXC")}), ${up(guests)} running (${count(up(vms), "VM")}, ${count(up(lxcs), "LXC")}).`);
    }
  }
  for (const [kind, label] of [["vm", "VMs"], ["lxc", "LXCs"]]) {
    if (!want(kind)) continue;
    const all = environments.flatMap((environment) => (environment.workloads || [])
      .filter((workload) => !workload.template && (workload.type === "lxc" ? "lxc" : "vm") === kind));
    if (!all.length) continue;
    // Counts first, then what is not running, then the rest: a model reads
    // "6 of 8 running; stopped: …" correctly, but misreads a list that
    // simply starts with the stopped ones.
    // Name first, number inside: "haos-17.2 (102, norco)". A number in front
    // ran into the percentages after it ("102 haos 92%" read as "102%").
    const name = (workload) => `${untrusted(workload.name, 40)} (${workload.vmid}, ${untrusted(workload.node, 30)})`;
    const problems = all.filter((workload) => workload.status !== "running" || workload.lock);
    const running = all.filter((workload) => workload.status === "running" && !workload.lock);
    const head = `${label}: ${all.length} in total, ${all.filter((workload) => workload.status === "running").length} running`;
    const notRunning = problems.length
      ? `; not running or locked: ${problems.map((workload) => `${name(workload)} (${workload.lock ? `locked ${untrusted(workload.lock, 20)}` : workload.status})`).join(", ")}`
      : "";
    lines.push(`${head}${notRunning}.${running.length ? ` Running: ${namesWithin(running.map(name), only ? SUMMARY_BUDGET : 420)}.` : ""}`);
  }
  if (want("container")) {
    const groups = containerGroups(snapshot);
    // One total across hosts, so the model copies the number instead of adding.
    if (groups.length > 1) {
      const total = groups.reduce((sum, group) => sum + group.total, 0);
      const running = groups.reduce((sum, group) => sum + group.runningCount, 0);
      const stopped = groups.reduce((sum, group) => sum + group.stopped.length, 0);
      const sick = groups.reduce((sum, group) => sum + group.unhealthy.length, 0);
      lines.push(`Containers: ${total} in total on ${groups.length} hosts, ${running} running (${sick} of them unhealthy), ${stopped} not running.`);
    }
    let left = SUMMARY_BUDGET - lines.join("\n").length;
    groups.forEach((group, index) => {
      const details = [
        group.stopped.length ? `not running: ${group.stopped.join(", ")}` : "",
        group.unhealthy.length ? `running but unhealthy: ${group.unhealthy.join(", ")}` : ""
      ].filter(Boolean);
      const head = `Containers on ${group.label}: ${group.total}, ${group.runningCount} running${details.length ? `; ${details.join("; ")}` : ", none stopped or unhealthy"}`;
      if (!only) {
        lines.push(`${head}.`);
        return;
      }
      const budget = Math.max(60, Math.floor((left - head.length) / (groups.length - index)));
      const line = group.running.length ? `${head}. Running: ${namesWithin(group.running, budget)}.` : `${head}.`;
      left -= line.length;
      lines.push(line);
    });
  }
  return lines;
}

const WORKLOAD_METRICS = Object.freeze({
  memory: "memory", ram: "memory", cpu: "cpu", backup: "backup", backups: "backup",
  uptime: "uptime", cores: "cores", allocated: "allocated", allocation: "allocated",
  unused: "unused", memorypercore: "memorypercore", allocatedpercore: "allocatedpercore", coresused: "coresused"
});

/**
 * Every VM and LXC ranked by one measure, for "which uses the most memory"
 * or "what hasn't been backed up": the short summary has no numbers. With a
 * kind ("memory vms"), only that kind: asked "which VM is busiest", models
 * named the busiest LXC when the list mixed both.
 */
function workloadMetric(snapshot, requested, kind = null, node = null) {
  // "coresused": the CPU ranking, with whole cores in use worked out beside it.
  const cpuCores = requested === "coresused";
  const metric = cpuCores ? "cpu" : requested;
  const environments = snapshot.infrastructure?.environments || [];
  const all = environments.flatMap((environment) => guestsOf(environment));
  const guests = all.filter((workload) => (!kind || (workload.type === "lxc" ? "lxc" : "vm") === kind)
    && (!node || String(workload.node || "").toLowerCase() === node.toLowerCase()));
  const noun = kind === "vm" ? "VM" : kind === "lxc" ? "LXC" : "VM and LXC";
  const onNode = node ? ` on node ${untrusted(node, 40)}` : "";
  if (!guests.length) return all.length ? `There are no ${noun}s${onNode} in what Helmsman can see.` : "No Proxmox inventory is connected.";
  const name = (workload) => `${untrusted(workload.name, 40)} (${workload.type === "lxc" ? "LXC" : "VM"} ${workload.vmid}, ${untrusted(workload.node, 30)})`;
  const stopped = guests.filter((workload) => workload.status !== "running");
  const stoppedNote = stopped.length ? ` Not running, so no usage: ${stopped.map(name).join(", ")}.` : "";
  const notes = node ? sharedNameNotes(snapshot).filter((text) => text.toLowerCase().includes(`"${node.toLowerCase()}"`)) : [];
  if (metric === "backup") {
    // Two plain lists, each said in words, so "has a backup" and "has none"
    // can't be mixed up; the ages counted into ranges by code, so "older than
    // a month" is copied rather than worked out (and got backwards).
    const backed = guests.filter((workload) => workload.backup?.status)
      .sort((left, right) => (right.backup.ageSeconds ?? 0) - (left.backup.ageSeconds ?? 0));
    const none = guests.filter((workload) => !workload.backup?.status);
    const which = kind ? (guests.length === 1 ? noun : `${noun}s`) : guests.length === 1 ? "guest" : "guests";
    const parts = [...notes, `Backups of ${guests.length} ${which}${onNode}: ${backed.length} ${backed.length === 1 ? "has" : "have"} one, ${none.length} ${none.length === 1 ? "has" : "have"} none.`];
    if (backed.length) {
      const day = 86_400;
      const ranges = [["under 1 day old", 0, day], ["1 to 7 days old", day, 7 * day], ["7 to 30 days old", 7 * day, 30 * day], ["over 30 days old", 30 * day, Infinity]]
        .map(([label, from, to]) => [label, backed.filter((workload) => (workload.backup.ageSeconds ?? 0) >= from && (workload.backup.ageSeconds ?? 0) < to).length]);
      parts.push(`Latest backup ages: ${ranges.map(([label, count]) => `${count} ${label}`).join(", ")}.`);
      // Said by code: asked "which guest's latest backup is the oldest", models
      // named the newest; asked for success and failure counts, they guessed.
      const failed = backed.filter((workload) => workload.backup.status !== "success");
      parts.push(`Latest results: ${backed.length - failed.length} succeeded, ${failed.length} did not${failed.length ? ` (${failed.map((workload) => `${name(workload)} ${untrusted(workload.backup.status, 20)}`).join(", ")})` : ""}, ${none.length} have none.`);
      if (backed.length > 1) {
        const newest = backed.at(-1);
        parts.push(`Oldest latest backup: ${name(backed[0])}, ${ago(backed[0].backup.ageSeconds)}. Newest: ${name(newest)}, ${ago(newest.backup.ageSeconds)}.`);
      }
      parts.push(`These have a backup (oldest first): ${backed.map((workload) => `${name(workload)}: ${untrusted(workload.backup.status, 20)} ${ago(workload.backup.ageSeconds)}${backupAgeWords(workload.backup.ageSeconds)}`).join(", ")}.`);
    }
    if (none.length) parts.push(`These have no backup recorded at all: ${none.map(name).join(", ")}.`);
    const nodes = node ? [] : [...new Set(guests.map((workload) => String(workload.node || "")))].filter(Boolean);
    if (nodes.length > 1) {
      parts.push(`By node: ${nodes.map((nodeName) => {
        const here = guests.filter((workload) => workload.node === nodeName);
        return `${untrusted(nodeName, 30)} ${here.filter((workload) => workload.backup?.status).length} of ${here.length} have one`;
      }).join(", ")}.`);
    }
    parts.push("Helmsman sees only each guest's latest backup result and its age: not backup jobs, schedules, running tasks, how many backups exist, file sizes, where they are stored, retention or verification.");
    return parts.join("\n");
  }
  // A node's own figures first: "Main cpu %" or "how long has Main been up" is about the node, and a list
  // of its guests alone was answered as if it were the node's number.
  const nodeOwn = node ? workloadLines(snapshot).filter((line) => line.toLowerCase().startsWith(`node ${node.toLowerCase()} (`)) : [];
  if (nodeOwn.length) notes.push(...nodeOwn.map((line) => `The node itself: ${line}`));
  // What each guest was given, not what it uses: "which VM has the most
  // cores", "how much RAM is assigned to the LXCs". Stopped guests count too.
  if (metric === "cores" || metric === "allocated") {
    const size = (workload) => (metric === "cores" ? (Number.isSafeInteger(workload.cpuCores) ? workload.cpuCores : -1) : (Number.isFinite(workload.memoryTotalBytes) ? workload.memoryTotalBytes : -1));
    const shown = (workload) => (metric === "cores"
      ? (size(workload) > 0 ? `${size(workload)} core${size(workload) === 1 ? "" : "s"}` : "cores unknown")
      : (gigabytes(workload.memoryTotalBytes) ? `${gigabytes(workload.memoryTotalBytes)} GB` : "memory unknown"));
    const sorted = [...guests].sort((left, right) => size(right) - size(left));
    const total = metric === "cores"
      ? `${sorted.reduce((sum, workload) => sum + Math.max(0, size(workload)), 0)} cores`
      : `${gigabytes(sorted.reduce((sum, workload) => sum + Math.max(0, size(workload)), 0)) || "?"} GB`;
    const lines = sorted.map((workload) => `${name(workload)} ${shown(workload)}${workload.status === "running" ? "" : ` (${workload.status})`}`);
    // "Three lightest LXCs by assigned memory" with four at 0.5 GB: said as a tie.
    const tied = [];
    for (const [label, edge] of metric === "allocated" ? [["most", sorted[0]], ["least", sorted.at(-1)]] : []) {
      const same = sorted.filter((workload) => shown(workload) === shown(edge));
      if (same.length > 1 && same.length < sorted.length) tied.push(`${same.length} tie for the ${label} at ${shown(edge)}: ${same.map(name).join(", ")}.`);
    }
    return [...notes, `${metric === "cores" ? "CPU cores" : "Memory"} assigned to each ${noun}${onNode}, most first (what each was given, not what it uses), ${total} in total: ${lines.join(", ")}.${tied.length ? ` ${tied.join(" ")}` : ""}`].join("\n");
  }
  const running = guests.filter((workload) => workload.status === "running");
  // "Most unused assigned RAM in GB", "biggest gap between allocation and
  // use": worked out by code. Models subtracted from the percent ranking and
  // named the guest with the lowest percent instead of the most GB.
  if (metric === "unused") {
    const known = running.filter((workload) => Number.isFinite(workload.memoryUsedBytes) && workload.memoryTotalBytes > 0);
    if (!known.length) return `No ${noun}${onNode} is running with a memory reading.${stoppedNote}`;
    const unused = (workload) => Math.max(0, workload.memoryTotalBytes - workload.memoryUsedBytes);
    const short = (workload) => `${untrusted(workload.name, 40)} (${workload.type === "lxc" ? "LXC" : "VM"} ${workload.vmid})`;
    const share = (workload) => Math.round((unused(workload) / workload.memoryTotalBytes) * 100);
    const byGb = [...known].sort((left, right) => unused(right) - unused(left))
      .map((workload, index) => `${index + 1}. ${short(workload)}: ${gigabytes(unused(workload)) || "under 0.1"} GB unused of ${gigabytes(workload.memoryTotalBytes)} GB (uses ${gigabytes(workload.memoryUsedBytes) || "under 0.1"} GB, ${share(workload)}% unused)`);
    const byShare = [...known].sort((left, right) => share(right) - share(left)).map((workload) => `${short(workload)} ${share(workload)}%`);
    return [...notes, `Memory each running ${noun}${onNode} is given but not using (allowance minus use), most GB first: ${byGb.join(", ")}.`,
      `The same as a share of each one's allowance, most unused first: ${byShare.join(", ")}.${stoppedNote}`].join("\n");
  }
  // "Memory per core": GB in use, or GB assigned, divided by assigned cores.
  if (metric === "memorypercore" || metric === "allocatedpercore") {
    const assignedOnly = metric === "allocatedpercore";
    const pool = (assignedOnly ? guests : running).filter((workload) => Number.isSafeInteger(workload.cpuCores) && workload.cpuCores > 0
      && Number.isFinite(assignedOnly ? workload.memoryTotalBytes : workload.memoryUsedBytes));
    if (!pool.length) return `No ${noun}${onNode} has the readings for this.`;
    const per = (workload) => (assignedOnly ? workload.memoryTotalBytes : workload.memoryUsedBytes) / workload.cpuCores;
    const perGb = (workload) => (per(workload) / 1024 ** 3).toFixed(per(workload) >= 1024 ** 3 ? 1 : 2);
    const lines = [...pool].sort((left, right) => per(right) - per(left)).map((workload, index) => (
      `${index + 1}. ${name(workload)}: ${perGb(workload)} GB per core (${gigabytes(assignedOnly ? workload.memoryTotalBytes : workload.memoryUsedBytes) || "under 0.1"} GB ${assignedOnly ? "assigned" : "in use"}, ${workload.cpuCores} core${workload.cpuCores === 1 ? "" : "s"})`));
    return [...notes, `Memory ${assignedOnly ? "assigned" : "in use"} per assigned CPU core for each ${assignedOnly ? "" : "running "}${noun}${onNode}, most first: ${lines.join(", ")}.${assignedOnly ? "" : stoppedNote}`].join("\n");
  }
  if (metric === "uptime") {
    const up = (workload) => (Number.isFinite(workload.uptimeSeconds) ? workload.uptimeSeconds : -1);
    const order = [...running].sort((left, right) => up(right) - up(left));
    const upFor = (workload) => (up(workload) > 0 ? `up ${ago(workload.uptimeSeconds).replace(/ ago$/u, "")}` : "uptime unknown");
    const ranked = order.map((workload) => `${name(workload)} ${upFor(workload)}`);
    if (!ranked.length) return `No ${noun}${onNode} is running.${stoppedNote}`;
    // "Which was restarted most recently", worked out from the exact
    // uptimes: in whole days, 13 guests all read "up 7d" and the model
    // picked the first of them.
    const known = order.filter((workload) => up(workload) > 0);
    let recent = "";
    if (known.length > 1) {
      const newest = known.at(-1);
      const close = known.filter((workload) => up(workload) - up(newest) < 3_600);
      const exact = (workload) => {
        const seconds = up(workload);
        const days = Math.floor(seconds / 86_400);
        const hours = Math.floor((seconds % 86_400) / 3_600);
        const minutes = Math.floor((seconds % 3_600) / 60);
        return days ? `${days}d ${hours}h` : hours ? `${hours}h ${minutes}m` : `${minutes}m`;
      };
      // Said as "started or restarted", with the longest-running named
      // apart: asked "which was restarted most recently", models answered
      // "no guest was restarted" and called the newest the longest-running.
      const oldest = ` Longest running: ${name(known[0])}, up ${exact(known[0])}.`;
      recent = close.length === 1
        ? ` Started or restarted most recently (the shortest uptime): ${name(newest)}, up ${exact(newest)}; the next most recent has been up ${exact(known.at(-2))}.${oldest}`
        : close.length < known.length
          ? ` Started or restarted most recently, within the same hour of each other (about ${exact(newest)} ago): ${close.map(name).join(", ")}.${oldest}`
          : "";
    }
    return [...notes, `How long each running ${noun}${onNode} has been up, longest first (since its last start): ${ranked.join(", ")}.${recent}${stoppedNote}`].join("\n");
  }
  const value = (workload) => (metric === "cpu"
    ? (Number.isFinite(workload.cpuPercent) ? workload.cpuPercent : -1)
    : (Number.isFinite(workload.memoryUsedBytes) && workload.memoryTotalBytes > 0 ? workload.memoryUsedBytes / workload.memoryTotalBytes : -1));
  // Short lines, with no node and no free memory: models copy a ranking
  // line by line, and with a 4K context an 18-guest ranking ran out of
  // reply room at the 15th. Each guest's own line still has its node.
  const short = (workload) => `${untrusted(workload.name, 40)} (${workload.type === "lxc" ? "LXC" : "VM"} ${workload.vmid})`;
  const sorted = running.sort((left, right) => value(right) - value(left));
  const ranked = sorted
    .map((workload, index) => `${index + 1}. ${short(workload)}: ${metric === "cpu" ? `${workload.cpuPercent ?? "?"}%${coresText(workload.cpuCores)}` : memoryText(workload.memoryUsedBytes, workload.memoryTotalBytes)}`);
  if (!ranked.length) return `No ${noun}${onNode} is running.${stoppedNote}`;
  // Ties said in words: asked for "the guest using the least CPU" with five
  // at 0%, models named the first of them as the only one.
  const shownValue = (workload) => (metric === "cpu" ? `${workload.cpuPercent ?? "?"}%` : percent(workload.memoryUsedBytes, workload.memoryTotalBytes));
  const ties = [];
  for (const [label, edge] of [["highest", sorted[0]], ["lowest", sorted.at(-1)]]) {
    const tied = sorted.filter((workload) => shownValue(workload) === shownValue(edge));
    if (tied.length > 1 && tied.length < sorted.length) ties.push(`${tied.length} tie for ${label} at ${shownValue(edge)}: ${tied.map(short).join(", ")}.`);
  }
  // The other way to read the same numbers, sorted by code. Asked for "the
  // biggest RAM consumer" or "used RAM in GB", models gave the top percent
  // (a small guest nearly full); asked "busiest per core", they divided wrong.
  const extra = [];
  if (metric === "memory") {
    const gb = [...sorted].filter((workload) => Number.isFinite(workload.memoryUsedBytes))
      .sort((left, right) => right.memoryUsedBytes - left.memoryUsedBytes)
      .map((workload) => `${short(workload)} ${gigabytes(workload.memoryUsedBytes) || "under 0.1"} GB`);
    if (gb.length > 1) extra.push(`By memory in use in GB, most first (for "most RAM used", "biggest consumer", "in GB"): ${gb.join(", ")}.`);
  } else if (cpuCores) {
    const coresUsed = (workload) => (Number.isFinite(workload.cpuPercent) && Number.isSafeInteger(workload.cpuCores) ? (workload.cpuPercent / 100) * workload.cpuCores : -1);
    const whole = [...sorted].filter((workload) => coresUsed(workload) >= 0).sort((left, right) => coresUsed(right) - coresUsed(left))
      .map((workload) => `${short(workload)} ${coresUsed(workload).toFixed(2)}`);
    if (whole.length > 1) extra.push(`The percent is already per core (a share of each one's own cores). In whole cores in use (percent × cores), most first: ${whole.join(", ")}.`);
  }
  return [...notes, `${metric === "cpu" ? "CPU" : "Memory"} use of each running ${noun}${onNode}, highest first (percent of its own allowance): ${ranked.join(", ")}.${ties.length ? ` ${ties.join(" ")}` : ""}${stoppedNote}`, ...extra].join("\n");
}

/** The node's own line and the guests on it, for "what's running on <node>". */
function nodeLines(snapshot, nodeName) {
  const wanted = nodeName.toLowerCase();
  const nodeLine = workloadLines(snapshot).filter((line) => line.toLowerCase().startsWith(`node ${wanted} (`));
  if (!nodeLine.length) return [];
  // Each guest in short form, so a node with many still fits: the node is
  // said once, above them, instead of on every line.
  const guests = (snapshot.infrastructure?.environments || []).flatMap((environment) => guestsOf(environment, nodeName)).map((workload) => {
    const usage = workload.status === "running"
      ? `, cpu ${workload.cpuPercent ?? "?"}%, memory ${memoryText(workload.memoryUsedBytes, workload.memoryTotalBytes)}`
      : "";
    const backup = backupText(workload, ", no backup");
    return `${workload.type === "lxc" ? "lxc" : "vm"} ${workload.vmid} ${untrusted(workload.name, 40)}${kindNote(workload)}: ${workload.status}${usage}${backup}${workload.lock ? `, locked ${untrusted(workload.lock, 20)}` : ""}`;
  });
  const notes = sharedNameNotes(snapshot).filter((text) => text.toLowerCase().includes(`"${wanted}"`));
  return [...notes, ...nodeLine, ...(guests.length ? [`Guests on node ${untrusted(nodeName, 40)}:`, ...guests] : [])];
}

/** Names of the hosts Portainer reaches ("Main Docker", "PVE-2"). */
export function containerHostNames(snapshot) {
  return [...new Set((snapshot?.infrastructure?.portainer || []).flatMap((server) => (server.inventory?.containers || [])
    .map((container) => container?.environmentName)).filter((name) => typeof name === "string" && name))];
}

/** One host's containers in full: counts, what's not running, then every running name. */
function containerHostLines(snapshot, hostName) {
  const wanted = hostName.toLowerCase();
  return containerGroups(snapshot).filter((group) => group.label.toLowerCase().startsWith(`${wanted} (`)).map((group) => {
    const details = [
      group.stopped.length ? `not running: ${group.stopped.join(", ")}` : "",
      group.unhealthy.length ? `running but unhealthy: ${group.unhealthy.join(", ")}` : ""
    ].filter(Boolean);
    const head = `Containers on ${group.label}: ${group.total}, ${group.runningCount} running${details.length ? `; ${details.join("; ")}` : ", none stopped or unhealthy"}`;
    return group.running.length ? `${head}. Running: ${namesWithin(group.running, SUMMARY_BUDGET)}.` : `${head}.`;
  });
}

/** "memory", "cpu vms", "backups lxcs norco": a measure and, optionally, one kind of guest and one node. */
function metricFilter(snapshot, filter) {
  const words = filter.split(/\s+/u);
  const metric = WORKLOAD_METRICS[words[0]];
  if (!metric || words.length > 3) return null;
  const nodes = (snapshot.infrastructure?.environments || []).flatMap((environment) => (environment.nodes || []).map((node) => String(node?.name || "")));
  let kind = null;
  let node = null;
  for (const word of words.slice(1)) {
    const asKind = WORKLOAD_KINDS[word];
    const asNode = nodes.find((name) => name.toLowerCase() === word);
    if (!kind && (asKind === "vm" || asKind === "lxc")) kind = asKind;
    else if (!node && asNode) node = asNode;
    else return null;
  }
  return { metric, kind, node };
}

/** A guest by its number ("109", "vm 109"), and every guest sharing that number across environments. */
function guestLinesById(snapshot, filter) {
  const id = /^(?:(?:vm|lxc|ct|guest)\s*)?(\d{1,9})$/u.exec(filter)?.[1];
  if (!id) return null;
  const lines = workloadLines(snapshot).filter((line) => new RegExp(`^(?:vm|lxc) ${id} `, "u").test(line));
  return lines.length ? lines : [`There is no VM or LXC with ID ${id}.`];
}

/**
 * One detail of every container, per Docker host, in short form: for "which
 * containers publish ports" or "which use an image tagged latest", which the
 * summary's names can't answer and full lines for all would not fit.
 */
function containersByHost(snapshot) {
  const byHost = new Map();
  for (const server of snapshot.infrastructure?.portainer || []) {
    for (const container of server.inventory?.containers || []) {
      const host = untrusted(container.environmentName, 40) || withKind(untrusted(server.displayName, 40), "Portainer");
      if (!byHost.has(host)) byHost.set(host, []);
      byHost.get(host).push(container);
    }
  }
  return byHost;
}

/** "healthy", "unhealthy", "starting" or "no healthcheck", from Docker's status text. */
function healthOf(container) {
  const match = /\((healthy|unhealthy|health: starting)\)/iu.exec(String(container.status || ""));
  return match ? match[1].toLowerCase().replace("health: ", "") : "no healthcheck";
}

function containerDetails(snapshot, detail, hostFilter = null) {
  let byHost = containersByHost(snapshot);
  if (!byHost.size) return "No Portainer inventory is connected.";
  if (hostFilter) {
    const wanted = hostFilter.toLowerCase();
    byHost = new Map([...byHost].filter(([host]) => host.toLowerCase() === wanted));
    if (!byHost.size) return `There is no Docker host named ${untrusted(hostFilter, 40)}.`;
  }
  const name = (container) => untrusted(container.name, 40);
  // Unfiltered, every image in full ran past the output limit; ":latest" is
  // left off and said once instead.
  const shortTags = detail === "images" && !hostFilter;
  const lines = [];
  for (const [host, containers] of byHost) {
    let items;
    if (detail === "ports") items = containers.map((container) => `${name(container)} ${Array.isArray(container.ports) ? portsText(container.ports).replace(/^ports /u, "") : "ports unknown"}`);
    else if (detail === "images") {
      // Split into ":latest" and the rest, said in words: a note that a
      // missing tag meant latest was read backwards ("none use latest").
      const latest = [];
      const pinned = [];
      const unknown = [];
      for (const container of containers) {
        if (!container.image) { unknown.push(name(container)); continue; }
        const image = untrusted(container.image, 60).replace(/^(?:docker\.io\/)?(?:library\/)?/u, "");
        const tag = /:([^:/@]+)$/u.exec(image)?.[1];
        if (!tag || tag === "latest") latest.push(`${name(container)} ${shortTags ? image.replace(/:latest$/u, "") : image}`);
        else pinned.push(`${name(container)} ${image}`);
      }
      items = [
        latest.length ? `${latest.length} on the latest tag: ${latest.join(", ")}` : "none on the latest tag",
        pinned.length ? `${pinned.length} on other tags: ${pinned.join(", ")}` : "",
        unknown.length ? `image unknown: ${unknown.join(", ")}` : ""
      ].filter(Boolean);
    } else if (detail === "uptime") items = containers.map((container) => `${name(container)} ${untrusted(container.status, 40) || untrusted(container.state, 20)}`);
    else if (detail === "health") {
      // Grouped by health, so "which have no healthcheck" is a list to copy.
      const groups = new Map();
      for (const container of containers) {
        const health = container.state === "running" ? healthOf(container) : `not running (${untrusted(container.state, 20) || "unknown"})`;
        if (!groups.has(health)) groups.set(health, []);
        groups.get(health).push(name(container));
      }
      items = [...groups].map(([health, members]) => `${health} ${members.length}: ${members.join(", ")}`);
    } else {
      const stacks = new Map();
      for (const container of containers) {
        const stack = container.stack ? untrusted(container.stack, 40) : "";
        if (!stacks.has(stack)) stacks.set(stack, []);
        stacks.get(stack).push(name(container));
      }
      items = [...stacks].sort(([left], [right]) => (left === "") - (right === "") || left.localeCompare(right))
        .map(([stack, members]) => (stack ? `stack ${stack}: ${members.join(", ")}` : `no stack: ${members.join(", ")}`));
    }
    const guest = hostGuest(snapshot, host);
    lines.push(`Docker host ${host}${guest ? ` (${guest})` : ""}, ${containers.length} containers: ${items.join("; ")}.`);
  }
  // Across every host, worked out by code: asked "which use ghcr.io images",
  // "how many distinct images" or "how many lack a healthcheck", models
  // counted host by host and got it wrong.
  const all = [...byHost.values()].flat();
  if (detail === "images") {
    const parsed = all.filter((container) => container.image).map((container) => {
      const image = String(container.image).replace(/@sha256:.*$/u, "");
      const first = image.split("/")[0];
      const registry = image.includes("/") && /[.:]/u.test(first) && !/^(?:docker\.io|index\.docker\.io)$/u.test(first) ? first : "docker.io (Docker Hub)";
      const repo = image.replace(/:[^:/]+$/u, "").replace(/^(?:docker\.io\/)?(?:library\/)?/u, "");
      return { name: name(container), image: image.replace(/^(?:docker\.io\/)?(?:library\/)?/u, ""), registry, repo };
    });
    const registries = new Map();
    for (const item of parsed) registries.set(item.registry, [...(registries.get(item.registry) || []), item.name]);
    lines.push(`By registry: ${[...registries].sort((left, right) => right[1].length - left[1].length).map(([registry, members]) => `${untrusted(registry, 40)} ${members.length} (${members.join(", ")})`).join("; ")}.`);
    const repos = new Map();
    for (const item of parsed) repos.set(item.repo, [...(repos.get(item.repo) || []), item]);
    const shared = [...repos].filter(([, members]) => members.length > 1);
    lines.push(shared.length
      ? `Same image repository on more than one container: ${shared.map(([repo, members]) => `${untrusted(repo, 60)}: ${members.map((item) => `${item.name} (${untrusted(item.image.split(":").length > 1 ? item.image.split(":").pop() : "latest", 30)})`).join(", ")}`).join("; ")}.`
      : "No two containers use the same image repository.");
    lines.push(`Distinct images (repository and tag): ${new Set(parsed.map((item) => item.image.includes(":") ? item.image : `${item.image}:latest`)).size}, across ${all.length} containers.`);
  } else if (detail === "health") {
    const count = (test) => all.filter(test).length;
    lines.push(`Across all hosts: ${count((container) => container.state === "running")} running, of which ${count((container) => container.state === "running" && healthOf(container) === "healthy")} report healthy, ${count((container) => container.state === "running" && healthOf(container) === "unhealthy")} unhealthy and ${count((container) => container.state === "running" && healthOf(container) === "no healthcheck")} have no health check; ${count((container) => container.state !== "running")} not running.`);
  } else if (detail === "uptime") {
    // "Up 4 hours", "Up 30 minutes", "Up About an hour": under a day.
    const fresh = all.filter((container) => container.state === "running" && /^up (?:less than a second|\d+ seconds?|about a minute|\d+ minutes?|about an hour|\d+ hours?)\b/iu.test(String(container.status || "")));
    lines.push(fresh.length
      ? `Up less than a day: ${fresh.map((container) => `${name(container)} (${untrusted(container.status, 40)})`).join(", ")}; every other running container has been up longer.`
      : "No running container has been up less than a day.");
  }
  const what = {
    ports: "Published ports (host->container) of each container",
    images: `Image of each container${shortTags ? ", the latest-tag ones listed without the \":latest\"" : ""}`,
    uptime: "State of each container as Docker reports it",
    health: "Healthcheck result of each container (running ones; many images define no healthcheck, which is not a fault)",
    stacks: "Compose stacks on each Docker host"
  }[detail];
  return [`${what}:`, ...lines].join("\n");
}

const CONTAINER_DETAILS_BY_WORD = Object.freeze({ ports: "ports", images: "images", stacks: "stacks", uptime: "uptime", health: "health" });

/** "containers images", "containers stacks jelly-arr": a detail and, optionally, one Docker host. */
function containerDetailFilter(snapshot, filter) {
  const match = /^containers (ports|images|stacks|uptime|health)(?: (.+))?$/u.exec(filter);
  if (!match) return null;
  return { detail: CONTAINER_DETAILS_BY_WORD[match[1]], host: match[2] || null };
}

/** Compose stack names across every Docker host ("arrstack", "paperless"). */
export function containerStackNames(snapshot) {
  return [...new Set([...containersByHost(snapshot).values()].flat()
    .map((container) => (typeof container.stack === "string" ? container.stack : "")).filter(Boolean))];
}

/** One compose stack's containers in short form, wherever it runs. */
function stackLines(snapshot, stackName) {
  const wanted = stackName.toLowerCase();
  const lines = [];
  for (const [host, containers] of containersByHost(snapshot)) {
    const members = containers.filter((container) => String(container.stack || "").toLowerCase() === wanted);
    if (!members.length) continue;
    const guest = hostGuest(snapshot, host);
    const items = members.map((container) => {
      const state = container.state === "running"
        ? `running, ${untrusted(container.status, 40) || "up"}${healthOf(container) === "no healthcheck" ? ", no health check" : ""}`
        : untrusted(container.status, 40) || untrusted(container.state, 20);
      const image = container.image ? `; image ${untrusted(container.image, 60).replace(/^(?:docker\.io\/)?(?:library\/)?/u, "")}` : "";
      return `${untrusted(container.name, 40)} (${state}${image}; ${portsText(container.ports)})`;
    });
    lines.push(`Compose stack ${untrusted(stackName, 40)} on Docker host ${host}${guest ? ` (${guest})` : ""}, ${members.length} container${members.length === 1 ? "" : "s"}: ${items.join(", ")}.`);
  }
  return lines;
}

/**
 * "beside frigate", "beside 109": everything else on the same node or Docker
 * host, without the thing asked about and with what is stopped. Given the
 * node's whole list, models left out stopped guests, listed the guest
 * itself, or said "three others" and named four.
 */
// "Which VMs share a node with Kasm": only the VMs, or models listed the
// LXCs too. `onlyKind` is "qemu" (VMs) or "lxc".
function besideLines(snapshot, subject, onlyKind = null) {
  const wanted = subject.toLowerCase();
  const byId = /^\d{1,9}$/u.test(wanted);
  const lines = [];
  const kindWord = onlyKind === "lxc" ? "LXC" : onlyKind === "qemu" ? "VM" : null;
  for (const environment of snapshot.infrastructure?.environments || []) {
    const guests = guestsOf(environment);
    for (const guest of guests.filter((workload) => (byId ? String(workload.vmid) === wanted : String(workload.name || "").toLowerCase() === wanted))) {
      const label = `${untrusted(guest.name, 40)} (${guest.type === "lxc" ? "LXC" : "VM"} ${guest.vmid})`;
      const sameNode = guests.filter((workload) => workload.node === guest.node && workload.vmid !== guest.vmid);
      const others = kindWord ? sameNode.filter((workload) => (onlyKind === "lxc") === (workload.type === "lxc")) : sameNode;
      if (kindWord) {
        const describeKind = (workload) => `${untrusted(workload.name, 40)} (${kindWord} ${workload.vmid})`;
        const runningKind = others.filter((workload) => workload.status === "running").map(describeKind);
        const stoppedKind = others.filter((workload) => workload.status !== "running").map((workload) => `${describeKind(workload)} ${untrusted(workload.status, 20)}`);
        const rest = sameNode.length - others.length;
        const restNote = rest ? ` The node's other ${rest} guest${rest === 1 ? " is" : "s are"} ${onlyKind === "lxc" ? "VMs" : "LXCs"}, not asked about.` : "";
        lines.push(others.length
          ? `${label} shares node ${untrusted(guest.node, 40)} with ${others.length} other ${kindWord}${others.length === 1 ? "" : "s"}. `
            + `Running (${runningKind.length}): ${runningKind.length ? runningKind.join(", ") : "none"}.`
            + `${stoppedKind.length ? ` Not running (${stoppedKind.length}): ${stoppedKind.join(", ")}.` : " None are stopped."}${restNote}`
          : `No other ${kindWord} is on node ${untrusted(guest.node, 40)} with ${label}.${restNote}`);
        continue;
      }
      const describe = (workload) => `${untrusted(workload.name, 40)} (${workload.type === "lxc" ? "LXC" : "VM"} ${workload.vmid})`;
      const running = others.filter((workload) => workload.status === "running").map(describe);
      const stopped = others.filter((workload) => workload.status !== "running").map((workload) => `${describe(workload)} ${untrusted(workload.status, 20)}`);
      if (!others.length) {
        lines.push(`${label} is the only guest on node ${untrusted(guest.node, 40)}.`);
        continue;
      }
      // Said as what shares the node, so "what runs alongside it" is copied:
      // after "Besides X, node norco has 14 others", models still answered "nothing".
      lines.push(`${label} shares node ${untrusted(guest.node, 40)} with ${others.length} other guest${others.length === 1 ? "" : "s"}. `
        + `Running (${running.length}): ${running.length ? running.join(", ") : "none"}.`
        + `${stopped.length ? ` Not running (${stopped.length}): ${stopped.join(", ")}.` : " None are stopped."}`);
    }
  }
  if (!byId && !kindWord) {
    for (const [host, containers] of containersByHost(snapshot)) {
      if (!containers.some((container) => String(container.name || "").toLowerCase() === wanted)) continue;
      const others = containers.filter((container) => String(container.name || "").toLowerCase() !== wanted);
      const guest = hostGuest(snapshot, host);
      const where = `Docker host ${host}${guest ? ` (${guest})` : ""}`;
      if (!others.length) {
        lines.push(`${untrusted(subject, 40)} is the only container on ${where}.`);
        continue;
      }
      const running = others.filter((container) => container.state === "running").map((container) => untrusted(container.name, 40));
      const stopped = others.filter((container) => container.state !== "running").map((container) => `${untrusted(container.name, 40)} (${untrusted(container.state, 20)})`);
      lines.push(`${untrusted(subject, 40)} shares ${where} with ${others.length} other container${others.length === 1 ? "" : "s"}. `
        + `Running (${running.length}): ${running.length ? running.join(", ") : "none"}.`
        + `${stopped.length ? ` Not running (${stopped.length}): ${stopped.join(", ")}.` : " None are stopped."}`);
    }
  }
  return lines.length ? lines : [`Nothing is named ${untrusted(subject, 40)}.`];
}

function listWorkloads(snapshot, _context, args) {
  const filter = typeof args.filter === "string" ? args.filter.trim().toLowerCase().slice(0, 60) : "";
  const measure = metricFilter(snapshot, filter);
  if (measure) return workloadMetric(snapshot, measure.metric, measure.kind, measure.node);
  const serviceHost = /^service (host|node) (.+)$/u.exec(filter);
  if (serviceHost) return serviceHostLines(snapshot, serviceHost[2].trim(), serviceHost[1]).join("\n");
  const hostNode = /^node of (.+)$/u.exec(filter)?.[1];
  if (hostNode) return (hostNodeLines(snapshot, hostNode.trim()) || besideLines(snapshot, hostNode.trim())).join("\n");
  const beside = /^beside (?:(vms|lxcs) )?(.+)$/u.exec(filter);
  if (beside) return besideLines(snapshot, beside[2].trim(), beside[1] === "vms" ? "qemu" : beside[1] === "lxcs" ? "lxc" : null).join("\n");
  // "What's using port 5432": every container with that port, published or not.
  const port = /^port (\d{1,5})$/u.exec(filter)?.[1];
  if (port) return portLines(snapshot, Number(port)).join("\n");
  const byId = guestLinesById(snapshot, filter);
  if (byId) return byId.join("\n");
  // "ids 151-999": guests by number range, sorted by code. Asked "IDs above
  // 150" or "100 through 110", models skipped or invented numbers in a list.
  const range = /^ids (\d{1,9})-(\d{1,9})$/u.exec(filter);
  if (range) {
    const [low, high] = [Number(range[1]), Number(range[2])].sort((left, right) => left - right);
    const inRange = (snapshot.infrastructure?.environments || []).flatMap((environment) => guestsOf(environment))
      .filter((workload) => Number(workload.vmid) >= low && Number(workload.vmid) <= high)
      .sort((left, right) => Number(left.vmid) - Number(right.vmid));
    const label = high >= 999_999_999 ? `above ${low - 1}` : `from ${low} to ${high}`;
    if (!inRange.length) return `No VM or LXC has an ID ${label}.`;
    return `${inRange.length} guest${inRange.length === 1 ? "" : "s"} with IDs ${label}, in order: ${inRange.map((workload) => `${workload.vmid} ${untrusted(workload.name, 40)} (${workload.type === "lxc" ? "LXC" : "VM"}, ${untrusted(workload.node, 30)}, ${workload.status})`).join(", ")}.`;
  }
  const detail = containerDetailFilter(snapshot, filter);
  if (detail) return containerDetails(snapshot, detail.detail, detail.host);
  // "stack arrstack", or a stack's bare name that isn't also a container's.
  const stackName = /^stack (.+)$/u.exec(filter)?.[1] || filter;
  const stack = containerStackNames(snapshot).find((name) => name.toLowerCase() === stackName);
  if (stack && (stackName !== filter || !workloadNames(snapshot).some((name) => name.toLowerCase() === filter))) {
    const lines = stackLines(snapshot, stack);
    if (lines.length) return lines.join("\n");
  }
  const nodeNames = (snapshot.infrastructure?.environments || []).flatMap((environment) => (environment.nodes || []).map((node) => String(node?.name || "")));
  const node = nodeNames.find((name) => name.toLowerCase() === filter);
  if (node) {
    const lines = nodeLines(snapshot, node);
    if (lines.length) return lines.join("\n");
  }
  // No filter, or a kind ("containers", "vms"): the compact summary.
  // Any other text: the full lines that mention it.
  // A word that is also a guest's name ("docker" as a VM) means that guest.
  const isName = workloadNames(snapshot).some((name) => name.toLowerCase() === filter);
  const host = containerHostNames(snapshot).find((name) => name.toLowerCase() === filter);
  const kind = isName || host ? null : WORKLOAD_KINDS[filter];
  if (!filter || kind) {
    const summary = workloadSummary(snapshot, kind || null);
    if (summary.length) return summary.join("\n");
    return kind ? `There are no ${filter} in what Helmsman can see.` : "No Proxmox or Portainer inventory is connected.";
  }
  const all = workloadLines(snapshot);
  // An exact name means that one thing, not everything containing the word:
  // "docker" is the two VMs named docker, not docker-socket-proxy as well.
  // A Portainer host ("Main Docker", or "Jelly-Arr" as both VM and host)
  // also gets its containers, named.
  const exact = all.filter((line) => {
    const match = /^(?:vm|lxc) \d+ (.+?)(?: \((?:a VM|an LXC) named [^)]*\))? on node /u.exec(line) || /^container (.+?) on Docker host /u.exec(line);
    return match && match[1].toLowerCase() === filter;
  });
  const lines = exact.length || host ? exact : all.filter((line) => line.toLowerCase().includes(filter));
  if (host) lines.push(...containerHostLines(snapshot, host));
  if (!lines.length) return `Nothing matches "${untrusted(filter, 40)}".`;
  // Two guests with the same name ("docker" as VM 109 and VM 201): say so,
  // so the answer covers both instead of picking one.
  const guests = (snapshot.infrastructure?.environments || []).flatMap((environment) => (environment.workloads || [])
    .filter((workload) => !workload.template && String(workload.name || "").toLowerCase() === filter));
  if (guests.length > 1) {
    // With the Docker host each one is, so "Main Docker" and "PVE-2" are
    // tied to the right ID, and how to answer: models picked one, or said
    // the two were the same VM.
    const portainerName = (workload) => containerHostNames(snapshot).find((hostName) => hostGuestWorkload(snapshot, hostName)?.guest === workload);
    lines.unshift(`Note: ${guests.length} separate guests share the exact name ${untrusted(filter, 40)}: ${guests.map((workload) => {
      const host = portainerName(workload);
      return `${workload.type === "lxc" ? "LXC" : "VM"} ${workload.vmid} on node ${untrusted(workload.node, 30)}${host ? ` (Helmsman's Docker host ${untrusted(host, 40)})` : ""}`;
    }).join(", ")}. Only the guest ID tells them apart; without one, answer for each by its ID.`);
  }
  // A guest named after a kind ("docker"): the containers might be meant
  // too, so their counts per host follow, without the names.
  if (exact.length && WORKLOAD_KINDS[filter] === "container") {
    const groups = containerGroups(snapshot);
    if (groups.length) {
      lines.push(`Docker containers, in case those are meant: ${groups.map((group) => `${group.label} ${group.total}, ${group.runningCount} running${group.stopped.length ? ` (not running: ${group.stopped.join(", ")})` : ""}`).join("; ")}.`);
    }
  }
  return lines.join("\n");
}

/**
 * "Do grafana and loki share a Portainer environment?", "are the paperless
 * database and webserver hosted together?": where each of two named things
 * runs, compared by code. Models answered "No" with both lines in front of
 * them saying the same Docker host. Null unless two things are named and
 * placed.
 */
export function placementVerdict(snapshot, text) {
  const question = String(text || "").toLowerCase();
  const guests = (snapshot?.infrastructure?.environments || []).flatMap((environment) => guestsOf(environment));
  const byHost = containersByHost(snapshot);
  const containers = [...byHost].flatMap(([host, list]) => list.map((container) => ({ host, container })));
  const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const said = (word) => word.length >= 3 && new RegExp(`(^|[^a-z0-9])${escape(word)}(?=$|[^a-z0-9])`, "u").test(question);
  const subjects = [];
  const add = (subject) => {
    if (subjects.length < 2 && !subjects.some((item) => item.key === subject.key || (item.at === subject.at && item.word === subject.word))) subjects.push(subject);
  };
  const candidates = [];
  for (const { host, container } of containers) {
    const name = String(container.name || "").toLowerCase();
    for (const word of new Set([name, name.replace(/[-_]\d+$/u, "")])) {
      if (said(word)) candidates.push({ key: `container:${name}`, word, at: question.search(new RegExp(escape(word), "u")), label: untrusted(container.name, 60), host });
    }
  }
  for (const stack of containerStackNames(snapshot)) {
    const lower = stack.toLowerCase();
    const spaced = lower.replace(/stack$/u, " stack");
    const word = said(lower) ? lower : spaced !== lower && question.includes(spaced) ? spaced : null;
    const hosts = [...new Set(containers.filter(({ container }) => String(container.stack || "").toLowerCase() === lower).map(({ host }) => host))];
    if (word && hosts.length === 1) candidates.push({ key: `stack:${lower}`, word, at: question.indexOf(word), label: `the ${untrusted(stack, 40)} stack`, host: hosts[0] });
  }
  for (const guest of guests) {
    const name = String(guest.name || "").toLowerCase();
    if (!said(name) || guests.filter((other) => String(other.name || "").toLowerCase() === name).length > 1) continue;
    candidates.push({ key: `guest:${guest.vmid}`, word: name, at: question.search(new RegExp(escape(name), "u")), label: `${untrusted(guest.name, 40)} (${guest.type === "lxc" ? "LXC" : "VM"} ${guest.vmid})`, guest });
  }
  // Longer names first, so "paperless-db-1" wins over a stack word inside it,
  // then in the order the question says them.
  candidates.sort((left, right) => right.word.length - left.word.length);
  const kept = [];
  for (const candidate of candidates) {
    if (kept.some((item) => item.key === candidate.key || (item.at <= candidate.at && candidate.at < item.at + item.word.length))) continue;
    kept.push(candidate);
  }
  kept.sort((left, right) => left.at - right.at).forEach(add);
  if (subjects.length !== 2) return null;
  const place = (subject) => {
    if (subject.guest) return { node: subject.guest.node, guest: subject.guest };
    const found = hostGuestWorkload(snapshot, subject.host);
    return { host: subject.host, node: found?.guest?.node || null, guest: found?.guest || null, fromManual: Boolean(found?.fromManual) };
  };
  const [first, second] = subjects;
  const [a, b] = [place(first), place(second)];
  const hostText = (where) => `Docker host ${where.host}${where.guest ? ` (${where.guest.type === "lxc" ? "LXC" : "VM"} ${where.guest.vmid} ${untrusted(where.guest.name, 40)} on node ${untrusted(where.guest.node, 40)}${where.fromManual ? ", per your manual" : ""})` : ""}`;
  let verdict;
  if (a.host && b.host) {
    if (a.host === b.host) verdict = `Yes: ${first.label} and ${second.label} both run on ${hostText(a)}.`;
    else {
      const sameNode = a.node && b.node && a.node === b.node;
      verdict = `No: ${first.label} runs on ${hostText(a)} and ${second.label} on ${hostText(b)}.${sameNode ? ` Those two Docker hosts are both on node ${untrusted(a.node, 40)}, so they share a node but not a host.` : ""}`;
    }
  } else if (a.host || b.host) {
    const [box, boxPlace, other, otherPlace] = a.host ? [first, a, second, b] : [second, b, first, a];
    if (boxPlace.guest && boxPlace.guest === otherPlace.guest) verdict = `${box.label} runs inside ${other.label}: ${other.label} is its Docker host.`;
    else if (boxPlace.node) verdict = `${box.label} runs on ${hostText(boxPlace)}; ${other.label} is a separate guest on node ${untrusted(otherPlace.node, 40)}. ${boxPlace.node === otherPlace.node ? "So they share a node, but not a machine." : "So they are on different nodes."}`;
    else return null;
  } else {
    verdict = a.node === b.node
      ? `Yes: ${first.label} and ${second.label} are both on node ${untrusted(a.node, 40)}, as separate guests.`
      : `No: ${first.label} is on node ${untrusted(a.node, 40)} and ${second.label} on node ${untrusted(b.node, 40)}.`;
  }
  return `Where these run, worked out by Helmsman: ${verdict}`;
}

/** Names of the VMs, LXCs and containers, for matching a question to them. */
export function workloadNames(snapshot) {
  return [
    ...(snapshot?.infrastructure?.environments || []).flatMap((environment) => [
      ...(environment.nodes || []).map((node) => node?.name),
      ...(environment.workloads || []).filter((workload) => !workload.template).map((workload) => workload?.name)
    ]),
    ...(snapshot?.infrastructure?.portainer || []).flatMap((server) => (server.inventory?.containers || []).map((container) => container?.name))
  ].filter((name) => typeof name === "string" && name);
}

function mediaQueue(snapshot, context) {
  const media = snapshot.media || {};
  const lines = [];
  const activity = (media.activity || []).slice(0, 10);
  lines.push(activity.length ? "Downloads and imports:" : "Downloads and imports: none.");
  for (const item of activity) {
    lines.push(`- ${untrusted(item.title, 60)} (${item.service}): ${item.state}${Number.isFinite(item.progress) ? ` ${item.progress}%` : ""}${item.error ? `, error: ${untrusted(item.error, 120)}` : ""}`);
  }
  const pending = (media.requests || []).filter((request) => ["pending", "failed"].includes(request.requestStatus)).slice(0, 6);
  if (pending.length) {
    lines.push("Requests needing attention:");
    for (const request of pending) lines.push(`- ${untrusted(request.title, 60)}: ${request.requestStatus}`);
  }
  // Only releases still ahead, soonest first: the calendar also holds ones
  // that already came out, which read as "coming out this week".
  const now = typeof context.now === "function" ? context.now() : Date.now();
  const upcoming = (media.calendar || [])
    .filter((item) => Date.parse(item?.releaseAt) >= now - 6 * HISTORY_HOUR)
    .sort((left, right) => Date.parse(left.releaseAt) - Date.parse(right.releaseAt))
    .slice(0, 6);
  if (!upcoming.length) lines.push("Upcoming releases: none in the calendar.");
  if (upcoming.length) {
    lines.push("Upcoming releases (release dates, not downloads):");
    for (const item of upcoming) {
      lines.push(`- ${untrusted(item.title, 60)}${item.episodeNumber ? ` S${item.seasonNumber}E${item.episodeNumber}` : ""} ${formatTime(item.releaseAt, context.timeZone)}`);
    }
  }
  return lines.join("\n");
}

/** `name` with `kind` in front, unless the name already says it. */
export function withKind(name, kind) {
  if (!kind) return name;
  return new RegExp(`\\b${kind}\\b`, "iu").test(name) ? name : `${kind} ${name}`;
}

// Display names for services and infrastructure, as the journal names them.
function serviceNamer(snapshot) {
  const names = new Map();
  for (const service of snapshot.services || []) names.set(service.id, service.label || service.id);
  const environments = new Set((snapshot.infrastructure?.environments || []).map((item) => item.id));
  for (const item of [...(snapshot.infrastructure?.environments || []), ...(snapshot.infrastructure?.services || [])]) {
    // "Proxmox Lab" rather than "Lab", which reads like a node or a
    // second thing with the same name.
    const name = withKind(untrusted(item.displayName, 60) || item.id, environments.has(item.id) ? "Proxmox" : null);
    names.set(item.id, name);
    names.set(`proxmox-${item.id}`, name);
    names.set(`portainer-${item.id}`, name);
  }
  return (id) => names.get(id) || (id ? String(id) : "Helmsman");
}

const HISTORY_HOUR = 60 * 60 * 1_000;

async function historyTool(snapshot, context, args) {
  if (!context.events) return "The event journal is not available, so there is no history to report.";
  const now = typeof context.now === "function" ? context.now() : Date.now();
  let window;
  if (Number.isFinite(args.from) && Number.isFinite(args.to) && args.to > args.from && args.to - args.from <= 14 * 24 * HISTORY_HOUR) {
    window = { from: args.from, to: Math.min(args.to, now), label: typeof args.label === "string" ? args.label.slice(0, 40) : "that period" };
  } else {
    const hours = Number.isSafeInteger(args.hours) ? Math.min(336, Math.max(1, args.hours)) : 24;
    window = { from: now - hours * HISTORY_HOUR, to: now, label: `the past ${hours} hour${hours === 1 ? "" : "s"}` };
  }
  let healthEvents;
  let actionEvents;
  let appEvents;
  try {
    [healthEvents, actionEvents, appEvents] = await Promise.all([
      // Health and start events are read up to now, so a problem that
      // recovered after the window, or ended at a restart, is not reported
      // as still open.
      readWindow(context.events, { from: window.from, to: now, category: "health", maxPages: 10 }),
      readWindow(context.events, { ...window, category: "action", maxPages: 3 }),
      readWindow(context.events, { from: window.from, to: now, category: "application", maxPages: 3 })
    ]);
  } catch {
    return "The event journal could not be read, so there is no history to report.";
  }
  return buildHistory({
    ...window,
    healthEvents,
    actionEvents,
    appEvents,
    openIncidents: allIncidents(snapshot),
    monitored: [
      ...(snapshot.services || []).map((service) => service.id),
      ...(snapshot.infrastructure?.environments || []).map((item) => item.id),
      ...(snapshot.infrastructure?.services || []).map((item) => item.id)
    ],
    nameOf: serviceNamer(snapshot),
    format: (iso) => formatTime(iso, context.timeZone),
    restartNow: context.restart === undefined ? undefined : context.restart
  });
}

async function recentEvents(_snapshot, context, args) {
  if (!context.events) return "The event journal is not available.";
  const limit = Number.isSafeInteger(args.limit) ? Math.min(20, Math.max(1, args.limit)) : 12;
  const service = typeof args.service === "string" && /^[a-z0-9][a-z0-9._:-]{0,95}$/u.test(args.service) ? args.service : undefined;
  let result;
  try {
    result = await context.events({ limit: 200, ...(service ? { service } : {}) });
  } catch {
    return "The event journal could not be read.";
  }
  // Debug entries (every check and request) would crowd out what matters.
  const entries = (Array.isArray(result?.entries) ? result.entries : []).filter((entry) => entry?.level !== "debug").slice(0, limit);
  if (!entries.length) return service ? `No recent events for ${service}.` : "No recent events.";
  return entries.map((entry) => [
    formatTime(entry.at, context.timeZone),
    entry.level,
    entry.category,
    entry.service,
    entry.event,
    entry.outcome,
    entry.code,
    entry.operation
  ].filter(Boolean).join(" ")).join("\n");
}

// Common words that say nothing about what to look for in the manual.
const MANUAL_STOP_WORDS = new Set(("a an and any are as at be can could did do does for from get go has have how i i'm in is it it's its "
  + "me my of on or our please show tell than that the their them then there this to up use using was we what what's when where which "
  + "who why will with would you your yes no ok okay thanks look find search manual tool search_manual about know need want runs run used use purpose role host hosts "
  // Time and "what happened" words describe when, not what: matching them pulls
  // unrelated notes such as "memtest86+ overnight" into a history question.
  + "anything something everything happen happened happening going on today tonight yesterday overnight night morning "
  + "afternoon evening week weekend month lately recently recent past last since hour hours day days ago now current currently "
  // Words about the asking, not the thing: "what IP do my notes list for X"
  // ranked lines that say "note" or "list" above X's own row.
  + "notes documented according supposed recorded meant rather corresponds").split(" "));

/** Words worth searching for in a question or query, most specific first. */
export function manualKeywords(text, limit = 8) {
  const words = [];
  for (const word of String(text || "").toLowerCase().split(/[^a-z0-9._-]+/u)) {
    const trimmed = word.replace(/^[._-]+|[._-]+$/gu, "");
    if (trimmed.length < 2 || MANUAL_STOP_WORDS.has(trimmed) || words.includes(trimmed)) continue;
    words.push(trimmed);
  }
  // Words a manual is likely to use for the same thing: "what's my ISP"
  // found only the modem line, not "Internet: Spectrum 1 Gbps plan".
  for (const [word, also] of MANUAL_SYNONYMS) if (words.includes(word) && !words.includes(also)) words.push(also);
  return words.slice(0, limit);
}

const MANUAL_SYNONYMS = [["isp", "internet"], ["provider", "internet"], ["update", "change"], ["updated", "change"], ["updates", "change"], ["wifi", "wi-fi"],
  // "What motherboard does norco use": the manual says "board" in a "hardware" line.
  ["motherboard", "board"], ["motherboard", "hardware"], ["chassis", "case"], ["chassis", "hardware"], ["processor", "cpu"],
  ["processor", "hardware"], ["cpu", "hardware"], ["nvr", "cameras"], ["nvr", "recordings"]];

/**
 * Lines of the manual that mention the words, best first. A word matches a
 * whole word in the line, or the start of one for words of four letters or
 * more, so "ip" does not match "pipeline" but "proxmo" matches "proxmox".
 */
export function manualMatches(markdown, words, limit = 6, { subjects = [] } = {}) {
  if (!words.length) return [];
  // Hyphens and dots don't separate names: "pihole" finds "Pi-hole".
  const loose = (value) => value.replace(/[._-]/gu, "");
  // A plural finds the singular too: "vlans" finds "VLAN segmentation".
  const singular = (word) => (word.length >= 5 && /[^s]s$/u.test(word) ? word.slice(0, -1) : null);
  // "changed" finds "Change log", "removed" finds "remove".
  const stem = (word) => (word.length >= 6 && /ed$/u.test(word) ? word.slice(0, -1) : word.length >= 7 && /ing$/u.test(word) ? word.slice(0, -3) : null);
  const wanted = words.map((word) => ({ word, loose: loose(word), single: singular(loose(word)), stem: stem(loose(word)) }));
  const matches = (pool, { word, loose: looseWord, single, stem: root }) => pool.some((token) => token === word || loose(token) === looseWord
    || (single && loose(token) === single)
    || (root && loose(token).startsWith(root))
    || (word.length >= 4 && (token.startsWith(word) || loose(token).startsWith(looseWord))));
  let heading = "";
  const lines = [];
  for (const raw of String(markdown || "").split("\n")) {
    const line = raw.trim();
    if (/^#{1,4}\s/u.test(line)) heading = line.replace(/^#+\s*/u, "");
    if (!line || /^\|?\s*:?-{3,}/u.test(line)) continue;
    lines.push({
      line,
      heading,
      tokens: line.toLowerCase().split(/[^a-z0-9._-]+/u).filter(Boolean),
      headingTokens: heading.toLowerCase().split(/[^a-z0-9._-]+/u).filter(Boolean)
    });
  }
  // A word found on few lines says more than a common one: "pihole" beats
  // "ip", so Pi-hole's row ranks above every table header with an IP column.
  const weight = new Map(wanted.map((entry) => {
    const found = lines.filter(({ tokens }) => matches(tokens, entry)).length;
    return [entry.word, Math.log(1 + lines.length / (1 + found))];
  }));
  const hits = [];
  lines.forEach(({ line, heading: lineHeading, tokens, headingTokens }, index) => {
    let score = 0;
    let found = 0;
    for (const entry of wanted) {
      if (matches(tokens, entry)) {
        score += 2 * weight.get(entry.word);
        found += 1;
      } else if (matches(headingTokens, entry)) score += weight.get(entry.word);
    }
    // Lines with every word first.
    if (found === wanted.length && wanted.length > 1) score *= 1.5;
    // A line about the thing the question names comes before lines that only
    // share its other words, and that thing's own row ("- Jelly-Arr: VM 100
    // ... 192.168.0.7") first of all: "what IP do my notes list for
    // Jelly-Arr" got six lines saying "IP" or "notes" and not its row.
    const about = subjects.filter((subject) => namesSubject(line, subject));
    const own = about.some((subject) => ownRow(line, subject));
    if (score) hits.push({ score: score * (own ? 3 : about.length ? 2 : 1), about: about.length > 0, index, text: `${lineHeading ? `[${untrusted(lineHeading, 40)}] ` : ""}${untrusted(line, 200)}` });
  });
  return hits.sort((left, right) => Number(right.about) - Number(left.about) || right.score - left.score || left.index - right.index).slice(0, limit).map(({ text }) => text);
}

// "Management-VM" is "Management VM" in prose; a short name ("sure") only as a whole word.
const squash = (value) => String(value || "").toLowerCase().replace(/[^a-z0-9]/gu, "");
function namesSubject(line, subject) {
  const wanted = squash(subject);
  if (wanted.length < 3) return false;
  if (wanted.length >= 6) return squash(line).includes(wanted);
  return line.toLowerCase().split(/[^a-z0-9]+/u).some((token) => token === wanted)
    || new RegExp(`(^|[^a-z0-9])${String(subject).toLowerCase().replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?=$|[^a-z0-9])`, "u").test(line.toLowerCase());
}
function ownRow(line, subject) {
  const start = line.replace(/^[-*|\s]+/u, "").replace(/^\*\*/u, "");
  return squash(start.slice(0, String(subject).length + 4)).startsWith(squash(subject));
}

// "What changed in the last manual update?", "what's in the change log?":
// the newest change-log entries. Word matching ranked them below any line
// that happened to say "changes" ("written from v2.7.2 plus later changes"),
// so the model said the manual has no change log.
export const CHANGE_LOG_QUESTION = /\b(?:change ?logs?|what(?:'s| has| have)? changed|(?:last|latest|newest|most recent|recent) (?:manual |notes? )?(?:updates?|changes?|edits?|versions?|revisions?)|manual (?:updates?|versions?|changes?|revisions?))\b/iu;

/** The newest entries under a "Change log" heading, highest version first. */
export function manualChangeLog(markdown, limit = 3) {
  let inLog = false;
  let heading = "";
  const entries = [];
  for (const raw of String(markdown || "").split("\n")) {
    const line = raw.trim();
    if (/^#{1,4}\s/u.test(line)) {
      heading = line.replace(/^#+\s*/u, "");
      inLog = /\b(?:change ?log|changes|revision history|version history)\b/iu.test(heading);
      continue;
    }
    if (!inLog || !/^[-*]\s+\S/u.test(line)) continue;
    const version = /\bv?(\d+)\.(\d+)(?:\.(\d+))?\b/u.exec(line);
    entries.push({ index: entries.length, text: `[${untrusted(heading, 40)}] ${untrusted(line, 200)}`, key: version ? [Number(version[1]), Number(version[2]), Number(version[3] || 0)] : null });
  }
  // By version when every entry has one; otherwise the manual's own order,
  // which is usually newest first.
  if (entries.length && entries.every((entry) => entry.key)) {
    entries.sort((left, right) => right.key[0] - left.key[0] || right.key[1] - left.key[1] || right.key[2] - left.key[2] || left.index - right.index);
  }
  return entries.slice(0, limit).map(({ text }) => text);
}

/** Manual lines for a question: the newest change-log entries first when it asks what changed. */
export function manualLinesFor(markdown, question, words, limit = 6, { subjects = [] } = {}) {
  const hits = manualMatches(markdown, words, limit, { subjects });
  if (!CHANGE_LOG_QUESTION.test(String(question || ""))) return hits;
  const log = manualChangeLog(markdown);
  if (!log.length) return hits;
  return [...log.map((text, index) => (index ? text : `${text} (the newest change-log entry)`)), ...hits.filter((text) => !log.includes(text))].slice(0, limit + log.length);
}

function searchManual(_snapshot, context, args) {
  // Helmsman's own help is searched too, after the owner's notes.
  const markdown = `${context.manual?.() || ""}\n\n${HELMSMAN_HELP}`;
  const words = manualKeywords(args.query, 6);
  if (!words.length && !CHANGE_LOG_QUESTION.test(String(args.query || ""))) return "Give one or more words to search for.";
  const hits = manualLinesFor(markdown, args.query, words);
  if (!hits.length) return `The manual has nothing about ${words.join(" ")}.`;
  return hits.map((text) => `- ${text}`).join("\n");
}

function parseTarget(value) {
  const text = String(value ?? "").trim();
  const match = /^(?:(container|vm|lxc|guest)\s*:\s*)?([A-Za-z0-9][A-Za-z0-9_.-]{0,127})(?:\s*@\s*([A-Za-z0-9][A-Za-z0-9 ._-]{0,63}))?$/u.exec(text);
  if (!match) return null;
  const [, prefix, name, scope] = match;
  const kind = prefix === "container" ? "container" : prefix ? "guest" : /^\d+$/u.test(name) ? "guest" : "container";
  return { kind, name, scope: scope ? scope.trim().toLowerCase() : null };
}

/**
 * Finds the current inventory entry for a target the model or a rule names,
 * and returns the identity needed to act on it later.
 */
export function resolveTarget(snapshot, { kind, name, scope = null, serviceId = null, environmentId = null }) {
  if (kind === "container") {
    const candidates = [];
    for (const server of snapshot.infrastructure?.portainer || []) {
      if (serviceId && server.id !== serviceId) continue;
      for (const container of server.inventory?.containers || []) {
        const scopeText = `${String(server.displayName || "").toLowerCase()} ${String(container.environmentName || "").toLowerCase()}`;
        if (scope && !scopeText.includes(scope)) continue;
        candidates.push({ server, container });
      }
    }
    // The exact name first; otherwise a nickname or close spelling, which
    // the approval card then shows by its real name.
    const exact = candidates.filter(({ container }) => container.name === name);
    const matches = exact.length ? exact : matchByName(candidates, name, ({ container }) => container.name);
    if (!matches.length) {
      const names = [...new Set((snapshot.infrastructure?.portainer || [])
        .flatMap((server) => (server.inventory?.containers || []).map((container) => container.name)))].slice(0, 25);
      throw new AgentTargetError(`No container named "${untrusted(name, 60)}". Containers: ${names.join(", ") || "none connected"}.`);
    }
    if (matches.length > 1) {
      throw new AgentTargetError(`More than one container is named "${untrusted(name, 60)}". Add @ and the server or environment name, such as ${untrusted(name, 60)}@${untrusted(matches[0].container.environmentName, 30)}.`);
    }
    const [{ server, container }] = matches;
    return {
      kind: "container",
      serviceId: server.id,
      serviceName: untrusted(server.displayName, 60),
      environmentId: container.environmentId,
      containerId: container.id,
      containerName: container.name,
      state: container.state,
      targetRevision: server.targetRevision,
      label: `container ${container.name}`
    };
  }
  let vmid = Number(name);
  if (!Number.isSafeInteger(vmid) || vmid < 1) {
    // A guest named instead of numbered: find it by name, then use its VMID.
    const named = matchByName(
      (snapshot.infrastructure?.environments || [])
        .filter((environment) => (!environmentId || environment.id === environmentId) && (!scope || String(environment.displayName || "").toLowerCase().includes(scope)))
        .flatMap((environment) => (environment.workloads || []).filter((workload) => !workload.template)),
      name,
      (workload) => workload.name
    );
    if (named.length !== 1) throw new AgentTargetError(named.length ? `"${untrusted(name, 30)}" matches more than one VM or LXC. Use its VMID, such as vm:${named[0].vmid}.` : `"${untrusted(name, 30)}" is not a VMID or a VM or LXC name. Use the number, such as vm:105.`);
    vmid = named[0].vmid;
  }
  const matches = [];
  for (const environment of snapshot.infrastructure?.environments || []) {
    if (environmentId && environment.id !== environmentId) continue;
    if (scope && !String(environment.displayName || "").toLowerCase().includes(scope)) continue;
    for (const workload of environment.workloads || []) {
      if (workload.vmid === vmid && !workload.template) matches.push({ environment, workload });
    }
  }
  if (!matches.length) throw new AgentTargetError(`No VM or LXC with VMID ${vmid} is in the current Proxmox inventory.`);
  if (matches.length > 1) throw new AgentTargetError(`VMID ${vmid} exists in more than one environment. Add @ and the environment name.`);
  const [{ environment, workload }] = matches;
  return {
    kind: "guest",
    environmentId: environment.id,
    environmentName: untrusted(environment.displayName, 60),
    node: workload.node,
    type: workload.type,
    vmid,
    name: untrusted(workload.name, 60),
    state: workload.status,
    targetRevision: environment.targetRevision,
    label: `${workload.type === "lxc" ? "LXC" : "VM"} ${vmid} (${untrusted(workload.name, 40)})`
  };
}

/** Builds the exact control-plane action request for a resolved target. */
export function actionRequestFor(target, operation) {
  if (target.kind === "container") {
    if (!CONTAINER_OPERATIONS.includes(operation)) throw new AgentTargetError(`Containers can be started, restarted or stopped, not "${untrusted(operation, 20)}".`);
    return {
      kind: "portainer",
      body: {
        serviceId: target.serviceId,
        environmentId: target.environmentId,
        containerId: target.containerId,
        operation,
        targetRevision: target.targetRevision
      }
    };
  }
  if (!GUEST_OPERATIONS.includes(operation)) throw new AgentTargetError(`VMs and LXCs can be started, rebooted or shut down, not "${untrusted(operation, 20)}".`);
  return {
    kind: "proxmox",
    body: {
      environmentId: target.environmentId,
      node: target.node,
      type: target.type,
      vmid: target.vmid,
      operation,
      targetRevision: target.targetRevision
    }
  };
}

async function proposeAction(snapshot, context, args) {
  if (!context.propose) return "Actions cannot be proposed from here.";
  const parsed = parseTarget(args.target);
  if (!parsed) return "Name the target as container:NAME or vm:VMID.";
  const operation = String(args.action || "").trim().toLowerCase();
  let target;
  try {
    target = resolveTarget(snapshot, parsed);
    actionRequestFor(target, operation);
  } catch (error) {
    return error instanceof AgentTargetError ? error.message : "That target could not be resolved.";
  }
  const reason = untrusted(args.reason, 200);
  const proposal = await context.propose({ target, operation, reason });
  return `Proposed ${operation} of ${target.label} (proposal ${proposal.id.slice(0, 8)}). It will only run if the owner approves it in Helmsman.`;
}

const DEFINITIONS = [
  {
    name: "overview",
    description: "Current health of everything Helmsman watches: media services, infrastructure, open incidents, recent recoveries and media activity. Start here.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    run: (snapshot, context) => overview(snapshot, context)
  },
  {
    name: "service_status",
    description: "Detailed status of one service: failing checks, error codes and the health messages it reports. Use a media service id like sonarr, or a Proxmox or Portainer name.",
    parameters: {
      type: "object",
      properties: { name: { type: "string", description: "Service id or name, such as sonarr or Demo cluster." } },
      required: ["name"],
      additionalProperties: false
    },
    run: (snapshot, context, args) => serviceStatus(snapshot, context, args)
  },
  {
    name: "list_workloads",
    description: "Proxmox nodes, VMs, LXCs and Portainer containers with their state. Optional filter: a name or ID, or containers, vms, lxcs, nodes, memory, cpu or backups.",
    parameters: {
      type: "object",
      properties: { filter: { type: "string", description: "Only show lines containing this text." } },
      additionalProperties: false
    },
    run: (snapshot, context, args) => listWorkloads(snapshot, context, args)
  },
  {
    // Replaced by history for the model; still runnable for older callers.
    hidden: true,
    name: "recent_events",
    description: "Helmsman's own recent event log: failed checks, recoveries, actions and configuration changes. Optional service id to narrow it.",
    parameters: {
      type: "object",
      properties: {
        service: { type: "string", description: "Service id, such as sonarr." },
        limit: { type: "integer", description: "How many events, up to 20." }
      },
      additionalProperties: false
    },
    run: (snapshot, context, args) => recentEvents(snapshot, context, args)
  },
  {
    name: "history",
    description: "What happened over the past hours: each problem per service with start, duration and whether it is still open, plus actions taken.",
    parameters: {
      type: "object",
      properties: {
        hours: { type: "integer", description: "Hours back, 1 to 336." }
      },
      additionalProperties: false
    },
    run: (snapshot, context, args) => historyTool(snapshot, context, args)
  },
  {
    name: "media_queue",
    description: "Downloads, blocked imports, failed or pending requests, and upcoming releases.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    run: (snapshot, context) => mediaQueue(snapshot, context)
  },
  {
    name: "search_manual",
    description: "Search the owner's homelab manual for hosts, addresses, procedures and known issues, and Helmsman's own help.",
    parameters: {
      type: "object",
      properties: { query: { type: "string", description: "A few words to look for." } },
      required: ["query"],
      additionalProperties: false
    },
    run: (snapshot, context, args) => searchManual(snapshot, context, args)
  },
  {
    name: "indexer_status",
    description: "Prowlarr indexers: which are failing, since when, Prowlarr's last error and recent query numbers.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    indexers: true,
    run: (_snapshot, context) => context.indexers.status()
  },
  {
    name: "security_status",
    description: "The security engine's plan: posture, counts and the top things to do next, each with an id, open security incidents as counts, edge protection states, and patching counts. Pass an id to see that item's why, exploited CVEs and findings. Read only.",
    parameters: {
      type: "object",
      properties: { id: { type: "string", description: "A plan item id from the list, to see its findings." } },
      additionalProperties: false
    },
    security: true,
    run: (_snapshot, context, args) => securityStatusText(context, args)
  },
  {
    name: "test_indexer",
    description: "Test one Prowlarr indexer by name and get pass or fail with Prowlarr's error. Testing changes nothing.",
    parameters: {
      type: "object",
      properties: { name: { type: "string", description: "Indexer name as Prowlarr shows it." } },
      required: ["name"],
      additionalProperties: false
    },
    indexers: true,
    tests: true,
    run: (_snapshot, context, args) => context.indexers.test(String(args.name || ""))
  },
  {
    name: "propose_action",
    description: "Suggest one control action for the owner to approve. Containers: start, restart, stop. VMs and LXCs: start, reboot, shutdown. Nothing runs until the owner approves.",
    parameters: {
      type: "object",
      properties: {
        target: { type: "string", description: "container:NAME or vm:VMID" },
        action: { type: "string", enum: ["start", "restart", "stop", "reboot", "shutdown"] },
        reason: { type: "string", description: "One sentence on why." }
      },
      required: ["target", "action", "reason"],
      additionalProperties: false
    },
    run: (snapshot, context, args) => proposeAction(snapshot, context, args),
    proposes: true
  }
];

const SECURITY_TIERS = { 1: "Fix now", 2: "This week", 3: "Routine updates", 4: "Waiting on a fix" };
const SECURITY_EFFORT = { quick: "Quick", work: "Takes work" };

function securityTierName(tier) {
  return SECURITY_TIERS[tier] || "Unknown tier";
}

function securityTarget(target) {
  const asset = untrusted(target?.assetName, 60);
  const container = untrusted(target?.container, 60);
  return [asset, container].filter(Boolean).join(" / ") || "unknown target";
}

const SECURITY_STALE_NOTE = "This plan is stale; it may not be current.";

function securityNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? String(value) : "unknown";
}

// " Unverified: <reason>" for an item the engine couldn't confirm, else "".
function securityUnverified(item) {
  if (item?.state !== "unverified") return "";
  return `Unverified: ${untrusted(item.stateReason, 120) || "reason not recorded"}`;
}

// A plan item read the engine answered with 404, or answered with no item.
function securityItemMissing(result) {
  if (result?.reason === "UPSTREAM_ERROR" && result.upstreamStatus === 404) return true;
  return result?.available === true && result.engine && (!result.engine.item || typeof result.engine.item !== "object");
}

function securityNotReporting(result, timeZone) {
  const lastGood = typeof result?.lastGoodAt === "number" ? result.lastGoodAt : Date.parse(result?.lastGoodAt ?? "");
  if (!Number.isFinite(lastGood)) return "The security engine isn't reporting; I can't say what's current.";
  return `The security engine isn't reporting (since ${formatTime(new Date(lastGood).toISOString(), timeZone)}); I can't say what's current.`;
}

const SECURITY_SOURCE_LABELS = { alerts: "Wazuh alerts", dns: "DNS", cloudflare: "Cloudflare", caddy: "Caddy" };

// Detection sources as the engine reports them. Known only from a live read;
// blind = configured sources whose state is "unknown"; all reporting = at
// least one source and every one "ok".
function securityDetectionSummary(statusResponse) {
  if (statusResponse?.available !== true || !statusResponse.engine) return { known: false, blind: [], failing: [], allReporting: false };
  const sources = Array.isArray(statusResponse.engine.sources) ? statusResponse.engine.sources.filter((row) => row && typeof row === "object") : [];
  return {
    known: true,
    blind: sources.filter((row) => row.state === "unknown"),
    failing: sources.filter((row) => row.state === "issue"),
    allReporting: sources.length > 0 && sources.every((row) => row.state === "ok")
  };
}

// A blind row's reason is the engine's fixed prefix, then ": " and the raw
// read error. Helmy keeps only a prefix the engine is known to write; the
// error can name internal hosts, IPs and ports (spec §5.5).
const SECURITY_BLIND_PREFIX = /^(?:not read yet|no successful read for \d+ min)$/u;
function securityBlindReason(reason) {
  if (typeof reason !== "string") return "";
  const prefix = reason.split(": ", 1)[0].trim();
  return SECURITY_BLIND_PREFIX.test(prefix) ? prefix : "";
}

async function securityIncidentLines(context) {
  let incidents = null;
  let status = null;
  try {
    [incidents, status] = await Promise.all([context.security.incidents?.(), context.security.detectionStatus?.()]);
  } catch {
    incidents = null;
  }
  if (incidents?.available !== true || !incidents.engine || !status || status.available !== true || !status.engine) {
    // The clock comes from whichever read failed; if both failed, the older.
    const stamp = (result) => {
      const value = typeof result?.lastGoodAt === "number" ? result.lastGoodAt : Date.parse(result?.lastGoodAt ?? "");
      return Number.isFinite(value) ? value : null;
    };
    const failed = [];
    if (incidents?.available !== true || !incidents.engine) failed.push(stamp(incidents));
    if (!status || status.available !== true || !status.engine) failed.push(stamp(status));
    const known = failed.filter((value) => value !== null);
    const since = known.length ? Math.min(...known) : null;
    return [since !== null
      ? `Incidents: unknown (the engine didn't answer since ${formatTime(new Date(since).toISOString(), context.timeZone)}).`
      : "Incidents: unknown (the engine didn't answer).", securityEdgeLine(status)];
  }
  const detection = securityDetectionSummary(status);
  const items = Array.isArray(incidents.engine.items) ? incidents.engine.items.filter((item) => item && typeof item === "object") : [];
  const total = Number.isFinite(incidents.engine.total) ? incidents.engine.total : items.length;
  const lines = [];
  if (total === 0) {
    lines.push(detection.allReporting ? "Incidents: none open; all detection sources reporting." : "Incidents: none open that the engine can see.");
  } else {
    const byTitle = new Map();
    const machines = new Set();
    for (const item of items) {
      const title = untrusted(item.title, 60) || "Unnamed incident";
      byTitle.set(title, (byTitle.get(title) || 0) + 1);
      for (const asset of Array.isArray(item.assets) ? item.assets : []) {
        if (typeof asset?.assetKey === "string" && asset.assetKey) machines.add(asset.assetKey);
      }
    }
    const notified = items.filter((item) => item.notification === "sent").length;
    const shownKinds = [...byTitle].slice(0, 10).map(([title, count]) => `${count} ${title}`);
    const moreKinds = byTitle.size - shownKinds.length;
    let kinds = shownKinds.join(", ");
    if (kinds && moreKinds > 0) kinds += `, and ${moreKinds} more ${moreKinds === 1 ? "kind" : "kinds"}`;
    // The open list is cut at the engine's page size: the kinds come from it.
    if (kinds && total > items.length) kinds += ` (kinds from the first ${items.length} incidents)`;
    // With the open list cut at the engine's page size, notified and machine counts only cover the
    // shown rows, so they are lower bounds.
    const atLeast = total > items.length ? "at least " : "";
    const on = machines.size ? ` on ${atLeast}${machines.size} ${machines.size === 1 ? "machine" : "machines"}` : "";
    lines.push(`Incidents: ${total} open (${atLeast}${notified} notified)${on}${kinds ? `: ${kinds}` : ""}.`);
  }
  for (const row of detection.blind.slice(0, 4)) {
    const label = SECURITY_SOURCE_LABELS[row.name] || untrusted(row.name, 30) || "A source";
    const reason = securityBlindReason(row.reason);
    lines.push(`Detection: ${label} can't see${reason ? ` (${reason})` : ""}.`);
  }
  // An issue row's reason is the raw read error (hosts, IPs, ports): none of it.
  for (const row of detection.failing.slice(0, 4)) {
    const label = SECURITY_SOURCE_LABELS[row.name] || untrusted(row.name, 30) || "A source";
    lines.push(`Detection: ${label} had a failed read.`);
  }
  lines.push(securityEdgeLine(status));
  return lines;
}

/**
 * Helmy's one edge-protection line: fixed state words and counts only. No
 * addresses, machine or agent names, scenarios, commands or engine reasons.
 */
export function securityEdgeLine(statusResponse) {
  const engine = statusResponse?.available === true && statusResponse.engine && typeof statusResponse.engine === "object" ? statusResponse.engine : null;
  const edge = engine?.edge && typeof engine.edge === "object" ? engine.edge : null;
  if (!edge || edge.state === "unknown") return "Edge: unknown.";
  if (edge.state === "not_applicable") return "Edge: not set up.";
  const n = (value) => (Number.isFinite(value) ? value : "unknown");
  const parts = [];
  const cs = edge.crowdsec && typeof edge.crowdsec === "object" ? edge.crowdsec : null;
  if (cs?.state === "ok") parts.push(`CrowdSec reporting, ${n(cs.activeCount)} ${cs.activeCount === 1 ? "ban" : "bans"} decided (${n(cs.lastTwoDays)} today and yesterday)`);
  else if (cs?.state === "not_applicable") parts.push("CrowdSec not set up");
  else if (cs) parts.push(`CrowdSec can't see (${n(cs.lastTwoDays)} decided today and yesterday, stored earlier)`);
  else parts.push("CrowdSec unknown");
  const allow = edge.allowlist && typeof edge.allowlist === "object" ? edge.allowlist : null;
  if (allow?.state === "ok") parts.push("Wazuh allowlist matches");
  else if (allow?.state === "issue") parts.push(`Wazuh allowlist differs (${Array.isArray(allow.missing) ? allow.missing.length : "unknown"} missing, ${Array.isArray(allow.extra) ? allow.extra.length : "unknown"} extra)`);
  else parts.push("Wazuh allowlist can't see");
  if (edge.readinessCheckedAt === null || edge.readinessCheckedAt === undefined) parts.push("readiness not checked yet");
  else if (!Array.isArray(edge.readiness)) parts.push("readiness unknown");
  else {
    const by = (state) => edge.readiness.filter((row) => row?.state === state).length;
    const unknown = edge.readiness.filter((row) => !["ok", "issue", "excluded"].includes(row?.state)).length;
    parts.push(`${by("ok")} machines can apply blocks, ${by("issue")} can't, ${by("excluded")} excluded${unknown ? `, ${unknown} can't see` : ""}${edge.readinessTruncated ? ", more not listed" : ""}`);
  }
  if (!Array.isArray(edge.activeBlocks)) parts.push("blocks unknown");
  else {
    const count = edge.activeBlocksTruncated ? `more than ${edge.activeBlocks.length}` : edge.activeBlocks.length;
    parts.push(`${count} ${edge.activeBlocks.length === 1 && !edge.activeBlocksTruncated ? "block" : "blocks"} requested`);
  }
  return `Edge: ${parts.join("; ")}.`;
}

/**
 * Helmy's one patching line: counts and fixed state words from the engine's
 * "needs you" list. Never machine names, packages or the engine's own text,
 * which could carry words planted in logs or pages.
 */
export function securityPatchingLine(overviewResponse) {
  const engine = overviewResponse?.available === true && overviewResponse.engine && typeof overviewResponse.engine === "object"
    ? overviewResponse.engine
    : null;
  if (!engine || !Array.isArray(engine.needsYou)) return "Patching: unknown.";
  if (!engine.needsYou.length) return "Patching: nothing needs you.";
  const of = (kind) => engine.needsYou.filter((entry) => entry?.kind === kind);
  const parts = [];
  if (of("stop").length) parts.push("stopped");
  if (of("running").length) parts.push(`${of("running").length} running`);
  for (const entry of of("waiting")) {
    const count = Number.isSafeInteger(entry.count) ? entry.count : "an unknown number of";
    const fixNow = Number.isSafeInteger(entry.fixNow) && entry.fixNow > 0 ? ` (${entry.fixNow} Fix now)` : "";
    parts.push(`${count} ${entry.count === 1 ? "machine" : "machines"} waiting${fixNow}`);
  }
  if (of("failed").length) parts.push(`${of("failed").length} failed in the last 7 days`);
  if (of("wazuh").length) parts.push("Wazuh results missing");
  if (of("apt_problem").length) parts.push("apt check has a problem");
  const known = new Set(["stop", "running", "waiting", "failed", "wazuh", "apt_problem"]);
  const other = engine.needsYou.filter((entry) => !known.has(entry?.kind)).length;
  if (other) parts.push(`${other} other ${other === 1 ? "notice" : "notices"}`);
  return `Patching: ${parts.join("; ")}.`;
}

async function securityPatchingText(context) {
  if (typeof context.security?.remediation !== "function") return null;
  try {
    return securityPatchingLine(await context.security.remediation());
  } catch {
    return "Patching: unknown.";
  }
}

/** Read-only view of the security engine's plan. Engine text is untrusted. */
async function securityStatusText(context, args) {
  const id = typeof args?.id === "string" ? args.id.trim() : "";
  if (id && !/^[0-9a-f]{16}$/u.test(id)) return "A plan item id is 16 lower-case hexadecimal characters; use one from the list.";
  const result = await (id ? context.security.item(id) : context.security.plan());
  if (id && securityItemMissing(result)) return "That plan item isn't in the current plan.";
  if (!result?.available || !result.engine) return securityNotReporting(result, context.timeZone);
  const engine = result.engine;
  if (id) {
    const item = engine.item;
    const findings = engine.findings || {};
    // The item route carries no staleness of its own: the plan's says
    // whether the engine's last full check is too old.
    let stale = engine.stale === true;
    if (!stale) {
      try {
        stale = (await context.security.plan())?.engine?.stale === true;
      } catch {
        stale = false;
      }
    }
    const lines = [
      `[${securityTierName(item.tier)}] ${securityTarget(item.target)}: ${untrusted(item.action, 200)} (${SECURITY_EFFORT[item.effort] || "effort unknown"}) — id ${untrusted(item.id, 20)}`,
      `Why: ${untrusted(item.why, 300) || "not given"}`
    ];
    if (stale) lines.unshift(SECURITY_STALE_NOTE);
    const unverified = securityUnverified(item);
    if (unverified) lines.push(unverified);
    lines.push(`Actively exploited CVEs (KEV): ${(Array.isArray(item.kevCves) ? item.kevCves : []).slice(0, 20).map((cve) => untrusted(cve, 30)).join(", ") || "none listed"}`);
    const rows = (Array.isArray(findings.items) ? findings.items : []).slice(0, 20);
    lines.push(`Findings (${rows.length} of ${Number.isFinite(findings.total) ? findings.total : "an unknown number"}):`);
    for (const finding of rows) {
      lines.push(`${untrusted(finding?.cve, 30)} ${untrusted(finding?.pkg?.name, 60)} ${untrusted(finding?.pkg?.version, 40)} (${untrusted(finding?.fixState, 30) || "fix state unknown"})`);
    }
    return lines.join("\n");
  }
  if (engine.computedAt === null || engine.computedAt === undefined) return "The security engine hasn't built a plan yet.";
  const posture = engine.posture || {};
  const postureLine = posture.state === "scored"
    ? `Security posture: ${securityNumber(posture.confirmed)} out of 100 confirmed, ${securityNumber(posture.pessimistic)} if every unknown is a problem.`
    : `Security posture: incomplete, no score. ${(posture.incompleteReasons || []).slice(0, 5).map((reason) => untrusted(reason, 120)).join("; ")}`.trim();
  const counts = engine.counts || {};
  const countLine = `Do next: ${[["fix-now", 1], ["this-week", 2], ["routine", 3], ["waiting", 4]]
    .map(([key, tier]) => `${Number.isFinite(counts[key]) ? counts[key] : "unknown"} ${securityTierName(tier)}`).join(", ")}.`;
  const lines = [postureLine, countLine];
  if (engine.stale) lines.unshift(SECURITY_STALE_NOTE);
  // Most urgent first; Array.prototype.sort is stable, so the engine's own
  // order is kept within a tier.
  const items = (Array.isArray(engine.items) ? engine.items : [])
    .filter((item) => item?.tier >= 1 && item.tier <= 3)
    .sort((left, right) => left.tier - right.tier)
    .slice(0, 10);
  for (const item of items) {
    const unverified = securityUnverified(item);
    lines.push(`- [${securityTierName(item.tier)}] ${securityTarget(item.target)}: ${untrusted(item.action, 200)} (${SECURITY_EFFORT[item.effort] || "effort unknown"}) — ${untrusted(item.why, 200)}${unverified ? ` ${unverified}` : ""} (id ${untrusted(item.id, 20)})`);
  }
  if (!items.length) lines.push("Nothing to do next right now.");
  const patching = await securityPatchingText(context);
  if (patching) lines.push(patching);
  lines.push(...await securityIncidentLines(context));
  return lines.join("\n");
}

/** OpenAI-format tool definitions. Without `propose`, propose_action is left out. */
export function toolDefinitions({ allowProposals, indexers = false, indexerTests = false, security = false }) {
  return DEFINITIONS
    .filter((definition) => !definition.hidden)
    .filter((definition) => allowProposals || !definition.proposes)
    .filter((definition) => !definition.indexers || indexers)
    .filter((definition) => !definition.security || security)
    .filter((definition) => !definition.tests || indexerTests)
    .map(({ name, description, parameters }) => ({ type: "function", function: { name, description, parameters } }));
}

export async function runTool(name, args, context) {
  const definition = DEFINITIONS.find((candidate) => candidate.name === name);
  if (!definition || (definition.proposes && !context.propose) || (definition.indexers && !context.indexers) || (definition.security && !context.security)
    || (definition.tests && !context.indexers?.test)) return `There is no tool called ${untrusted(name, 40)}.`;
  const snapshot = context.snapshot();
  if (!snapshot) return "Helmsman has not finished its first health check yet.";
  try {
    if (typeof snapshot === "object") MANUAL_FOR.set(snapshot, String(context.manual?.() || ""));
    return clip(await definition.run(snapshot, context, args && typeof args === "object" ? args : {}));
  } catch {
    return `The ${name} tool failed.`;
  }
}

export function validServiceName(value) {
  return typeof value === "string" && SERVICE_NAME.test(value);
}

// Plain chat commands ----------------------------------------------------
// "restart qbittorrent", "can you reboot vm 105", "please start the media
// vm". Small models often write a pretend proposal instead of calling
// propose_action, so Helmsman recognises a message that is only a command
// and builds the proposal itself. The owner still approves it with a
// button; nothing here runs anything.

const COMMAND = /^(?:(?:hey|ok|okay)[, ]+)?(?:(?:please|pls|can you|could you|would you|will you|go ahead and|i want you to|i need you to)\s+)*(restart|start|stop|reboot|shut\s*down|power\s+on|power\s+off|boot)\s+(?:up\s+)?(?:the\s+)?(?:(container|vm|lxc|guest)\s+)?(.{1,80}?)(?:\s+(?:container|vm|lxc|guest))?(?:\s+(?:please|pls|for me|now|again))*\s*[.!?]*$/iu;
const APPROVAL = /^(?:(?:yes|yep|yeah|ok(?:ay)?|sure|please)[,.! ]+)?(?:approve[ds]?|yes|yep|yeah|do it|go ahead|go for it|confirm(?:ed)?|sure|run it|send it)(?:\s+(?:it|that|this|them|all(?: of them| (?:the )?(?:actions|requests))?|the (?:request|action|restart|reboot)))?(?:[,.! ]+(?:please|now|thanks))?[.! ]*$/iu;

const GENERAL_TARGETS = new Set(["services", "service", "things", "stuff", "everything", "anything", "something", "it", "them", "that", "this", "all", "containers", "vms", "guests", "apps", "the server", "server", "servers"]);

const VERB_OPERATIONS = Object.freeze({
  restart: { container: "restart", guest: "reboot" },
  reboot: { container: "restart", guest: "reboot" },
  start: { container: "start", guest: "start" },
  boot: { container: "start", guest: "start" },
  "power on": { container: "start", guest: "start" },
  stop: { container: "stop", guest: "shutdown" },
  shutdown: { container: "stop", guest: "shutdown" },
  "power off": { container: "stop", guest: "shutdown" }
});

/** True when a chat message only says yes or approve. */
export function isApprovalMessage(text) {
  return APPROVAL.test(String(text || "").trim());
}

function looseName(value) {
  return String(value || "").toLowerCase().replace(/[^a-z0-9]/gu, "");
}

// Short names people use for common homelab apps, mapped to the name the
// app usually has. Matching still has to find a real service or container.
export const NAME_ALIASES = Object.freeze({
  qbit: "qbittorrent", qb: "qbittorrent", qbt: "qbittorrent", qbitorrent: "qbittorrent", qbittorent: "qbittorrent", torrent: "qbittorrent", torrents: "qbittorrent",
  torrentclient: "qbittorrent", downloadclient: "qbittorrent", downloader: "qbittorrent", indexermanager: "prowlarr", requestapp: "seerr",
  sonnar: "sonarr", sonnarr: "sonarr", raddar: "radarr", prowlar: "prowlarr", portaner: "portainer",
  sonar: "sonarr", radar: "radarr", prowler: "prowlarr", prowl: "prowlarr", bazar: "bazarr", lidar: "lidarr", readar: "readarr",
  jelly: "jellyfin", jf: "jellyfin", jellyfish: "jellyfin",
  overseerr: "seerr", jellyseerr: "seerr", overseer: "seerr", jellyseer: "seerr", seer: "seerr", requests: "seerr",
  pve: "proxmox", prox: "proxmox", portainer: "portainer", ha: "homeassistant", hass: "homeassistant", "home assistant": "homeassistant",
  plex: "plex", sab: "sabnzbd", nzbget: "nzbget", gluetun: "gluetun", vpn: "gluetun", flare: "flaresolverr"
});

// Nicknames for apps whose guests are often named after the product's own
// short form: "home assistant" for a VM called haos-17.2. Tried only after
// the exact name and the main nickname found nothing.
const PREFIX_ALIASES = Object.freeze({
  homeassistant: ["haos", "homeassistant", "hass"], ha: ["haos", "homeassistant", "hass"], hass: ["haos", "homeassistant", "hass"],
  homeassistantos: ["haos", "homeassistant", "hass"], haos: ["haos", "homeassistant", "hass"]
});

// Edits needed to turn one name into the other, counting a swap of two
// neighbouring letters ("snoarr" for "sonarr") as one edit.
function editDistance(left, right, limit) {
  if (Math.abs(left.length - right.length) > limit) return limit + 1;
  let before = null;
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let row = 1; row <= left.length; row += 1) {
    const current = [row];
    let best = row;
    for (let column = 1; column <= right.length; column += 1) {
      const cost = left[row - 1] === right[column - 1] ? 0 : 1;
      current[column] = Math.min(previous[column] + 1, current[column - 1] + 1, previous[column - 1] + cost);
      if (before && row > 1 && column > 1 && left[row - 1] === right[column - 2] && left[row - 2] === right[column - 1]) {
        current[column] = Math.min(current[column], before[column - 2] + 1);
      }
      best = Math.min(best, current[column]);
    }
    if (best > limit) return limit + 1;
    before = previous;
    previous = current;
  }
  return previous[right.length];
}

/** Whether `part` starts a word of `name` ("db" in "paperless-db-1", not "loud" in "cloudflared"). */
function startsWord(name, part) {
  const words = String(name || "").toLowerCase().split(/[^a-z0-9]+/u).filter(Boolean);
  for (let index = 0; index < words.length; index += 1) {
    if (words.slice(index).join("").startsWith(part)) return true;
  }
  return false;
}

/**
 * Finds the items a typed name means, most certain first: the exact name,
 * a known nickname ("qbit"), a unique name that starts with what was typed
 * ("sonar"), or a near-miss spelling ("qbitorent"). Returns every item at
 * the first level that matched anything, so the caller can ask when there
 * is more than one.
 */
export function matchByName(items, typed, nameOf) {
  const wanted = looseName(typed);
  if (!wanted) return [];
  const named = items.map((item) => ({ item, raw: nameOf(item), name: looseName(nameOf(item)) })).filter(({ name }) => name);
  const alias = NAME_ALIASES[wanted] !== undefined ? looseName(NAME_ALIASES[wanted]) : "";
  const levels = [
    ({ name }) => name === wanted,
    ({ name }) => Boolean(alias) && name === alias,
    ({ name }) => Boolean(alias) && name.startsWith(alias),
    ({ name }) => alias.length >= 4 && name.includes(alias),
    ({ name }) => (PREFIX_ALIASES[wanted] || []).some((prefix) => name.startsWith(prefix)),
    ({ name }) => wanted.length >= 3 && name.startsWith(wanted),
    ({ raw }) => wanted.length >= 4 && startsWord(raw, wanted),
    ({ name }) => wanted.length >= 5 && editDistance(wanted, name, wanted.length >= 8 ? 2 : 1) <= (wanted.length >= 8 ? 2 : 1)
  ];
  for (const level of levels) {
    const found = named.filter(level).map(({ item }) => item);
    if (found.length) return found;
  }
  return [];
}

/**
 * Reads a chat message that is only an action command. Returns null when the
 * message is anything else, { target, operation } when it names exactly one
 * container or guest, or { error } when it is a command Helmsman can't match.
 */
export function parseActionCommand(text, snapshot) {
  const match = COMMAND.exec(String(text || "").trim());
  if (!match) return null;
  const verb = match[1].toLowerCase().replace(/\s+/gu, " ").replace("shut down", "shutdown");
  // "reboot the media vm" names the kind after the name.
  const trailingType = /\b(container|vm|lxc|guest)(?:\s+(?:please|pls|for me|now|again))*\s*[.!?]*$/iu.exec(text)?.[1];
  const typeWord = (match[2] || trailingType || "").toLowerCase();
  const rawName = match[3].trim().replace(/^["'`]|["'`]$/gu, "");
  const wanted = looseName(rawName);
  if (!wanted) return null;
  const operations = VERB_OPERATIONS[verb];

  const allContainers = typeWord === "" || typeWord === "container"
    ? (snapshot?.infrastructure?.portainer || []).flatMap((server) => (server.inventory?.containers || []).map((container) => ({ server, container, name: container.name })))
    : [];
  const allGuests = typeWord !== "container"
    ? (snapshot?.infrastructure?.environments || []).flatMap((environment) => (environment.workloads || []).filter((workload) => !workload.template).map((workload) => ({ environment, workload, name: workload.name })))
    : [];
  const vmid = /^\d+$/u.test(rawName) ? Number(rawName) : null;
  // Containers and guests are matched together so the most certain match
  // wins: "qbit" finds the qbittorrent container through its nickname.
  const matches = vmid !== null
    ? allGuests.filter(({ workload }) => workload.vmid === vmid)
    : matchByName([...allContainers, ...allGuests], rawName, (entry) => entry.name);
  // A nickname for an app ("jelly" for Jellyfin) that only loosely matches
  // something else ("Jelly-Arr", a whole VM) is not taken as that: rebooting
  // a VM is not what "restart jelly" asked for. Ask for the exact name.
  const aliasTarget = NAME_ALIASES[wanted] !== undefined ? looseName(NAME_ALIASES[wanted]) : "";
  if (aliasTarget && matches.length && !matches.some((entry) => looseName(entry.name).includes(aliasTarget))) {
    const options = matches.slice(0, 3).map((entry) => (entry.workload ? `${entry.workload.type === "lxc" ? "LXC" : "VM"} ${entry.workload.vmid} (${untrusted(entry.name, 40)})` : untrusted(entry.name, 40)));
    return { error: `There's no container, VM or LXC called ${NAME_ALIASES[wanted]}. Did you mean ${options.join(" or ")}? Say it by its exact name, such as "${verb} ${untrusted(matches[0].name, 40)}", and I'll set it up for you to approve.` };
  }
  const containers = matches.filter((entry) => entry.container);
  const guests = matches.filter((entry) => entry.workload);
  const found = containers.length + guests.length;
  // "Can you restart services?" asks what the agent can do; leave a
  // question, or a general word, for the model unless it names something.
  if (found === 0 && (/\?\s*$/u.test(text) || GENERAL_TARGETS.has(rawName.toLowerCase()))) return null;
  if (found === 0) {
    // VMs and LXCs first: there are fewer of them, and a list cut off after
    // twenty containers would leave them out.
    const guestNames = typeWord === "container" ? [] : (snapshot?.infrastructure?.environments || []).flatMap((environment) => (environment.workloads || []).filter((workload) => !workload.template).map((workload) => `${workload.name} (${workload.type === "lxc" ? "LXC" : "VM"} ${workload.vmid})`));
    const containerNames = ["vm", "lxc", "guest"].includes(typeWord) ? [] : (snapshot?.infrastructure?.portainer || []).flatMap((server) => (server.inventory?.containers || []).map((container) => container.name));
    const names = [...new Set([...guestNames, ...containerNames])];
    const kind = { vm: "VM", lxc: "LXC", guest: "VM or LXC", container: "container" }[typeWord] || "container, VM or LXC";
    return { error: `I couldn't find a ${kind} called "${untrusted(rawName, 60)}".${names.length ? ` I can see: ${names.slice(0, 30).join(", ")}${names.length > 30 ? ` and ${names.length - 30} more` : ""}.` : " No Portainer or Proxmox connection is set up."}` };
  }
  if (found > 1) {
    const options = [
      ...containers.map(({ container }) => `container ${untrusted(container.name, 40)}`),
      ...guests.map(({ workload }) => `${workload.type === "lxc" ? "lxc" : "vm"} ${untrusted(workload.name, 40)} (${workload.vmid})`)
    ];
    return { error: `"${untrusted(rawName, 60)}" could mean more than one thing: ${[...new Set(options)].slice(0, 8).join(", ")}. Say which one, such as "${verb} ${options[0]}".` };
  }
  try {
    const target = containers.length
      ? resolveTarget(snapshot, { kind: "container", name: containers[0].container.name, serviceId: containers[0].server.id })
      : resolveTarget(snapshot, { kind: "guest", name: String(guests[0].workload.vmid), environmentId: guests[0].environment.id });
    const operation = operations[target.kind];
    actionRequestFor(target, operation);
    return { target, operation };
  } catch (error) {
    return { error: error instanceof AgentTargetError ? error.message : "That target could not be resolved." };
  }
}
