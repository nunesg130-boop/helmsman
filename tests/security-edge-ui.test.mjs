import assert from "node:assert/strict";
import { test } from "node:test";
import { EDGE_GAPS_TEXT, edgeOf, edgeRowWord, renderEdgeCard } from "../src/ui/security-edge.js";
import { securityClock } from "../src/ui/security.js";
import { edgeFixture, statusResponse, T, MIN } from "./fixtures/security-edge.mjs";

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
  edge.crowdsec.assetName = "<i>caddy</i>";
  const html = card(edge);
  assert.match(html, /&lt;b&gt;x&lt;\/b&gt;/);
  assert.doesNotMatch(html, /<b>x|<i>caddy/);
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
