import assert from "node:assert/strict";
import { test } from "node:test";
import { EDGE_GAPS_TEXT, banTimeLeft, commandBlock, copyCommand, edgeOf, edgeRowWord, renderEdgeCard, renderEdgeIncidentsSection } from "../src/ui/security-edge.js";
import { securityClock } from "../src/ui/security.js";
import { edgeFixture, machine, statusResponse, wazuhCommand, T, MIN } from "./fixtures/security-edge.mjs";

const card = (edge, options) => renderEdgeCard({ status: statusResponse(edge, options), now: T });
const alertsDown = [{ name: "alerts", state: "unknown", reason: "no recent read", lastOkAt: T - 90 * MIN }];
const FORBIDDEN = /\bprotected\b|\bapplied\b/i;
const blockedOutsideTier = (html) => html.replace(/blocked everywhere/g, "").match(/\bblocked\b/i);

// ------------------------------------------------------------ row words --

test("row words follow the spec table", () => {
  const w = (part, value) => edgeRowWord(part, value);
  assert.deepEqual(w("crowdsec", { state: "ok" }), { word: "Reporting", tone: "success" });
  assert.deepEqual(w("crowdsec", { state: "unknown" }), { word: "Can't see", tone: "warning" });
  assert.deepEqual(w("crowdsec", { state: "not_applicable" }), { word: "Not set up", tone: "neutral" });
  assert.deepEqual(w("crowdsec", null), { word: "Can't see", tone: "warning" });
  assert.deepEqual(w("allowlist", { state: "ok" }), { word: "Matches", tone: "success" });
  assert.deepEqual(w("allowlist", { state: "issue" }), { word: "Differs", tone: "danger" });
  assert.deepEqual(w("allowlist", { state: "unknown" }), { word: "Can't see", tone: "warning" });
  const r = (...states) => ({ rows: states.map((state) => ({ state })), checkedAt: T });
  assert.deepEqual(w("readiness", r("ok", "issue", "unknown")), { word: "Problem", tone: "danger" });
  assert.deepEqual(w("readiness", r("ok", "unknown", "excluded")), { word: "Can't see", tone: "warning" });
  assert.deepEqual(w("readiness", r("ok", "excluded")), { word: "Ready", tone: "success" });
  assert.deepEqual(w("readiness", { rows: [], checkedAt: null }), { word: "Not checked yet", tone: "neutral" });
  assert.deepEqual(w("readiness", { rows: [], checkedAt: T }), { word: "No agents listed", tone: "neutral" });
});

// ----------------------------------------------------------------- card --

test("CrowdSec ok shows counts", () => {
  const html = card(edgeFixture());
  assert.match(html, /10 bans decided/);
  assert.match(html, /community list 15,040/);
  assert.match(html, /41 decided today and yesterday/);
  assert.doesNotMatch(html, /stored before/);
});

test("CrowdSec unknown shows history wording and no active count", () => {
  const edge = edgeFixture();
  edge.crowdsec = { ...edge.crowdsec, state: "unknown", reason: "no recent CrowdSec read", activeBans: [], activeCount: null, communityCount: null };
  const html = card(edge);
  assert.match(html, /41 decided today and yesterday, stored before the engine lost contact/);
  assert.match(html, /no recent CrowdSec read/);
  assert.doesNotMatch(html, /bans decided/);
  assert.doesNotMatch(html, /community list/);
});

test("allowlist issue shows missing and extra counts", () => {
  const edge = edgeFixture({ allowlist: { state: "issue", reason: "differs", missing: ["10.20.0.4", "10.20.0.5"], extra: ["10.20.0.0/24"], checkedAt: T } });
  const html = card(edge);
  assert.match(html, /Differs/);
  assert.match(html, /2 missing, 1 extra/);
  assert.doesNotMatch(html, /10\.20\.0\.4/);
});

test("readiness counts line", () => {
  assert.match(card(edgeFixture()), /9 can apply blocks · 1 can’t · 3 excluded by choice|9 can apply blocks · 1 can&#039;t · 3 excluded by choice|9 can apply blocks · 1 can't · 3 excluded by choice/);
  const edge = edgeFixture();
  edge.readiness = [...edge.readiness, { assetKey: "k", assetName: "x", state: "unknown", reason: "no package inventory" }, { assetKey: "k2", assetName: "y", state: "unknown", reason: "no package inventory" }];
  assert.match(card(edge), /2 can(?:'|&#039;|’)t see/);
});

test("readiness never checked reads Not checked yet", () => {
  assert.match(card(edgeFixture({ readiness: [], readinessCheckedAt: null })), /Not checked yet/);
});

test("active blocks: count, link, and the alert-reader caveat", () => {
  const html = card(edgeFixture());
  assert.match(html, /2 requested/);
  assert.match(html, /data-security-action="go-incidents"/);
  assert.doesNotMatch(html, /may be out of date/);
  assert.match(card(edgeFixture(), { sources: alertsDown }), /may be out of date: the alert reader isn(?:'|&#039;|’)t reporting/);
  assert.match(card(edgeFixture({ activeBlocks: [] })), /None requested/);
  const many = Array.from({ length: 500 }, () => edgeFixture().activeBlocks[0]);
  assert.match(card(edgeFixture({ activeBlocks: many, activeBlocksTruncated: true })), /More than 500 requested/);
});

test("whole-card states", () => {
  assert.match(card({ state: "not_applicable" }), /Edge protection isn(?:'|&#039;|’)t set up in the engine\./);
  assert.match(card({ state: "unknown", reason: "edge status couldn't be read" }), /Edge status: unknown\. edge status couldn(?:'|&#039;|’)t be read/);
  assert.match(card(null), /Edge status: unknown\. The engine didn(?:'|&#039;|’)t send it\./);
  const none = renderEdgeCard({ status: { available: false, reason: "UNREACHABLE", lastGoodAt: null, engine: null }, now: T });
  assert.match(none, /Edge status: unknown/);
  assert.doesNotMatch(none, /\b0\b/);
});

test("nothing renders before the status has loaded or when no engine is connected", () => {
  assert.equal(renderEdgeCard({ status: null, now: T }), "");
  assert.equal(renderEdgeCard({ status: { available: false, reason: "NOT_CONFIGURED", engine: null }, now: T }), "");
});

test("Review Focus 5: last-good data reads as of", () => {
  const html = card(edgeFixture(), { available: false, lastGoodAt: T - 30 * MIN });
  assert.match(html, new RegExp(`as of ${securityClock(T - 30 * MIN, T).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.match(html, /10 bans decided/);
});

test("Review Focus 4: a partly broken edge renders what it can", () => {
  const html = card(edgeFixture({ crowdsec: null, readiness: null }));
  assert.match(html, /CrowdSec[\s\S]*Can(?:'|&#039;|’)t see/);
  assert.match(html, /Matches/);
  assert.match(html, /2 requested/);
});

test("no forbidden words in any card", () => {
  const unknownCs = edgeFixture();
  unknownCs.crowdsec = { ...unknownCs.crowdsec, state: "unknown", activeCount: null };
  for (const html of [card(edgeFixture()), card(unknownCs), card(edgeFixture(), { sources: alertsDown }), card({ state: "not_applicable" }), card(null)]) {
    assert.doesNotMatch(html, FORBIDDEN);
    assert.equal(blockedOutsideTier(html), null);
  }
});

test("engine strings are escaped", () => {
  const edge = edgeFixture();
  edge.crowdsec = { ...edge.crowdsec, state: "unknown", reason: "<b>x</b>" };
  edge.crowdsec.assetName = "<i>proxy</i>";
  const html = card(edge);
  assert.match(html, /&lt;b&gt;x&lt;\/b&gt;/);
  assert.doesNotMatch(html, /<b>x|<i>proxy/);
});

test("the gaps line is present on a rendered card", () => {
  assert.ok(card(edgeFixture()).includes(EDGE_GAPS_TEXT.replace(/'/g, "&#039;")) || card(edgeFixture()).includes(EDGE_GAPS_TEXT));
  assert.match(EDGE_GAPS_TEXT, /decided/);
  assert.match(EDGE_GAPS_TEXT, /requested/);
  assert.match(EDGE_GAPS_TEXT, /reboots/);
});

test("edgeOf reads the cache wrapper", () => {
  const ok = edgeOf(statusResponse(edgeFixture()));
  assert.equal(ok.known, true);
  assert.equal(ok.alertsOk, true);
  assert.equal(ok.asOf, null);
  const stale = edgeOf(statusResponse(edgeFixture(), { available: false, lastGoodAt: T - MIN, sources: alertsDown }));
  assert.equal(stale.asOf, T - MIN);
  assert.equal(stale.alertsOk, false);
  assert.equal(edgeOf(statusResponse(null)).known, false);
  assert.equal(edgeOf(null).known, false);
});

// ------------------------------------------------- Incidents: blocks and bans --

const section = (edge, options = {}, extra = {}) => renderEdgeIncidentsSection(statusResponse(edge, options), T, extra);
const RUN_WHERE = "Run as root on each machine listed. On a VM without SSH, run it from the node; see Unblocking by hand in the engine docs.";
const esc = (value) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#039;");

test("a block lists every machine, its tier word, times and command", () => {
  const names = Array.from({ length: 12 }, (_, i) => `m${i + 1}`);
  const edge = edgeFixture();
  edge.activeBlocks[0].machines = names.map(machine);
  const html = section(edge);
  for (const name of names) assert.match(html, new RegExp(`\\b${name}\\b`));
  assert.doesNotMatch(html, /and \d+ more machines/);
  assert.match(html, /blocked everywhere/);
  assert.match(html, /this machine only/);
  assert.match(html, new RegExp(`until ${securityClock(T + 2 * MIN, T).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.match(html, /at least 1 h, end unknown/);
  assert.ok(html.includes(esc(RUN_WHERE)));
  assert.match(html, /After a reboot the block is gone, but run it anyway: it clears the entry here\./);
  assert.ok(html.includes(esc(wazuhCommand("10.20.0.77"))));
});

test("Review Focus 2: an expiry in the past stays listed", () => {
  const edge = edgeFixture();
  edge.activeBlocks[0].expiresAt = T - MIN;
  const html = section(edge);
  assert.match(html, /10\.20\.0\.77/);
  assert.match(html, /end time passed, no lift reported/);
});

test("Review Focus 3: machines empty or null still show the command", () => {
  for (const machines of [[], null]) {
    const edge = edgeFixture();
    edge.activeBlocks[0].machines = machines;
    const html = section(edge);
    assert.match(html, /on: unknown machines/);
    assert.ok(html.includes(esc(wazuhCommand("10.20.0.77"))));
  }
});

test("a null command explains itself and has no Copy button", () => {
  const edge = edgeFixture();
  edge.activeBlocks = [{ ...edge.activeBlocks[0], unblockCommand: null }];
  const html = section(edge);
  assert.match(html, /No command: the address isn(?:&#039;)t a single IP\. See Unblocking by hand in the engine docs\./);
  const blocksPart = html.slice(0, html.indexOf("CrowdSec bans"));
  assert.doesNotMatch(blocksPart, /copy-command/);
});

test("commandBlock renders the command then its Copy button, or the empty text", () => {
  const html = commandBlock("cscli decisions delete --ip 203.0.113.7", "none");
  assert.match(html, /^<pre class="sec-command"><code>cscli decisions delete --ip 203\.0\.113\.7<\/code><\/pre><button type="button" class="button button--small" data-security-action="copy-command">Copy<\/button>/);
  assert.doesNotMatch(commandBlock(null, "No command."), /button/);
});

test("bans are collapsed by default and open when expanded has incidents-bans", () => {
  const closed = section(edgeFixture());
  assert.match(closed, /<details class="[^"]*" data-security-section="incidents-bans">/);
  const open = section(edgeFixture(), {}, { expanded: new Set(["incidents-bans"]) });
  assert.match(open, /data-security-section="incidents-bans" open>/);
});

test("a ban row shows the scenario without crowdsecurity/, time left, its command and where to run it", () => {
  const html = section(edgeFixture());
  assert.match(html, /http-probing/);
  assert.doesNotMatch(html, /crowdsecurity\//);
  assert.match(html, /about 3 h 52 min left at the last read/);
  assert.ok(html.includes("cscli decisions delete --ip 203.0.113.7"));
  assert.match(html, /Run as root on proxy\. Every ban command runs on this machine, whichever agent raised the ban\./);
  assert.match(html, /198\.51\.100\.0\/24[\s\S]*No command: not a single address/);
  const edge = edgeFixture();
  edge.crowdsec.assetName = null;
  assert.match(section(edge), /Run as root on the CrowdSec machine\./);
});

test("ban list: and N more, and the community-list note", () => {
  const html = section(edgeFixture());
  assert.match(html, /and 7 more not sent by the engine/);
  assert.match(html, /Community-list bans \(15,040\) aren(?:&#039;)t listed here/);
  assert.match(html, /cscli decisions list --ip &lt;address&gt; on proxy/);
  const all = edgeFixture();
  all.crowdsec.activeCount = 3;
  assert.doesNotMatch(section(all), /more not sent/);
});

test("truncation flags show the cut note", () => {
  assert.match(section(edgeFixture({ activeBlocksTruncated: true })), /The list is cut short/);
  const edge = edgeFixture();
  edge.crowdsec.activeBansTruncated = true;
  assert.match(section(edge), /The list is cut short/);
});

test("allowlist and readiness detail only when not ok", () => {
  const quiet = section(edgeFixture());
  assert.doesNotMatch(quiet, /Wazuh allowlist differs/);
  assert.match(quiet, /old[\s\S]*iptables not installed/);
  assert.doesNotMatch(quiet, /app2/);
  const edge = edgeFixture({ allowlist: { state: "issue", reason: "differs", missing: ["10.20.0.4"], extra: ["10.20.0.0/24"], checkedAt: T } });
  edge.readiness = edge.readiness.filter((r) => r.state !== "issue");
  const html = section(edge);
  assert.match(html, /Wazuh allowlist differs: missing 10\.20\.0\.4 · extra 10\.20\.0\.0\/24/);
  assert.doesNotMatch(html, /Readiness:/);
});

test("empty and unknown wordings", () => {
  const empty = edgeFixture({ activeBlocks: [] });
  empty.crowdsec = { ...empty.crowdsec, activeBans: [], activeCount: 0 };
  const quiet = section(empty);
  assert.match(quiet, /No Wazuh blocks requested\./);
  assert.match(quiet, /No CrowdSec bans decided\./);
  assert.match(section(empty, { sources: alertsDown }), /None that the engine can see: the alert reader isn(?:&#039;)t reporting\./);
  const blind = edgeFixture();
  blind.crowdsec = { ...blind.crowdsec, state: "unknown", activeBans: [], activeCount: null };
  assert.match(section(blind), /Can(?:&#039;)t see CrowdSec(?:&#039;)s bans right now\./);
});

test("not set up and unknown edge give one line, no lists", () => {
  assert.match(section({ state: "not_applicable" }), /Edge protection isn(?:&#039;)t set up in the engine\./);
  assert.match(section(null), /Edge status: unknown/);
  assert.equal(renderEdgeIncidentsSection(null, T), "");
});

test("Review Focus 5: last-good data keeps the section with a dated note", () => {
  const html = section(edgeFixture(), { available: false, lastGoodAt: T - 30 * MIN });
  assert.match(html, new RegExp(`Commands below come from engine data as of ${securityClock(T - 30 * MIN, T).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.`));
  assert.match(html, /copy-command/);
});

test("Review Focus 1: hostile text is escaped", () => {
  const edge = edgeFixture();
  edge.activeBlocks[0].unblockCommand = "x <img src=x onerror=alert(1)>";
  edge.crowdsec.activeBans[0].scenario = "<b>bad</b>";
  edge.activeBlocks[0].machines = [machine("<script>")];
  const html = section(edge);
  assert.doesNotMatch(html, /<img|<b>bad|<script>/i);
  assert.match(html, /&lt;img/);
  assert.match(html, /&lt;b&gt;bad/);
});

test("no forbidden words in the section", () => {
  const html = section(edgeFixture());
  assert.doesNotMatch(html, FORBIDDEN);
  assert.equal(blockedOutsideTier(html), null);
});

test("banTimeLeft parses CrowdSec durations", () => {
  assert.equal(banTimeLeft("3h52m10.5s"), "about 3 h 52 min");
  assert.equal(banTimeLeft("45m3s"), "about 45 min");
  assert.equal(banTimeLeft("30s"), "less than a minute");
  assert.equal(banTimeLeft("weird"), "weird");
  assert.equal(banTimeLeft(null), "unknown");
});

// ------------------------------------------------------------------ Copy --

function fakeCopy({ clipboard } = {}) {
  const pre = { textContent: "cscli decisions delete --ip 203.0.113.7" };
  const button = { textContent: "Copy", previousElementSibling: pre };
  const selected = [];
  const document = {
    createRange: () => ({ selectNodeContents(node) { this.node = node; } }),
    getSelection: () => ({ removeAllRanges() {}, addRange(range) { selected.push(range.node); } })
  };
  const timers = [];
  const setTimeout = (callback, ms) => { timers.push({ callback, ms }); return timers.length; };
  return { pre, button, selected, timers, run: () => copyCommand(button, { clipboard, document, setTimeout }) };
}

test("copies exactly the shown command", async () => {
  const written = [];
  const env = fakeCopy({ clipboard: { writeText: async (text) => { written.push(text); } } });
  assert.equal(await env.run(), "copied");
  assert.deepEqual(written, ["cscli decisions delete --ip 203.0.113.7"]);
  assert.equal(env.button.textContent, "Copied");
  assert.equal(env.timers[0].ms, 2000);
  env.timers[0].callback();
  assert.equal(env.button.textContent, "Copy");
});

test("falls back to selecting when the clipboard is missing or rejects", async () => {
  for (const clipboard of [undefined, { writeText: async () => { throw new Error("denied"); } }]) {
    const env = fakeCopy({ clipboard });
    assert.equal(await env.run(), "selected");
    assert.deepEqual(env.selected, [env.pre]);
    assert.equal(env.button.textContent, "Selected: copy it");
  }
});

test("never touches the network", async () => {
  const original = globalThis.fetch;
  let fetched = false;
  globalThis.fetch = () => { fetched = true; throw new Error("no network"); };
  try {
    await fakeCopy({ clipboard: { writeText: async () => {} } }).run();
    await fakeCopy({}).run();
  } finally {
    globalThis.fetch = original;
  }
  assert.equal(fetched, false);
});

test("Final: a dropped command says so, not that the address isn't a single IP", () => {
  const edge = edgeFixture();
  edge.activeBlocks = [{ ...edge.activeBlocks[0], unblockCommand: null, unblockCommandDropped: true }];
  edge.crowdsec.activeBans = [{ ...edge.crowdsec.activeBans[0], unblockCommand: null, unblockCommandDropped: true }];
  const html = section(edge, {}, { expanded: new Set(["incidents-bans"]) });
  assert.equal((html.match(/Command too long to show safely; see Unblocking by hand in the engine docs\./g) || []).length, 2);
  assert.doesNotMatch(html, /isn&#039;t a single IP|not a single address/);
});

test("Final: stale data never blames the alert reader", () => {
  const stale = { available: false, lastGoodAt: T - 30 * MIN };
  assert.doesNotMatch(card(edgeFixture(), stale), /alert reader/);
  assert.doesNotMatch(section(edgeFixture({ activeBlocks: [] }), stale), /alert reader/);
  assert.match(card(edgeFixture(), { ...stale, sources: alertsDown }), /alert reader/, "a down reader in the cached data is still shown");
});

test("Review: a cut readiness list is never Ready", () => {
  const r = (...states) => ({ rows: states.map((state) => ({ state })), checkedAt: T, truncated: true });
  assert.deepEqual(edgeRowWord("readiness", r("ok", "excluded")), { word: "Can't see", tone: "warning" });
  assert.deepEqual(edgeRowWord("readiness", r("ok", "issue")), { word: "Problem", tone: "danger" });
  const edge = edgeFixture({ readinessTruncated: true });
  edge.readiness = edge.readiness.filter((row) => row.state !== "issue");
  const html = card(edge);
  assert.doesNotMatch(html, />Ready</);
  assert.match(html, /list cut short/);
});
