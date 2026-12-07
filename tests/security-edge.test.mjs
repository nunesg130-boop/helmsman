import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeSecurityResponse } from "../server/security.mjs";
import { edgeFixture, statusBody, wazuhCommand, machine, T } from "./fixtures/security-edge.mjs";

const norm = (edge, sources) => normalizeSecurityResponse("detectionStatus", statusBody(edge, sources));

test("edge and every documented field are kept", () => {
  const edge = edgeFixture();
  const out = norm(edge).edge;
  assert.deepEqual(out, edge);
});

test("undocumented edge fields are dropped at every level", () => {
  const edge = edgeFixture();
  edge.secret = "x";
  edge.crowdsec.secret = "x";
  edge.crowdsec.activeBans[0].undocumented = "crowdsec";
  edge.allowlist.secret = "x";
  edge.readiness[0].secret = "x";
  edge.activeBlocks[0].secret = "x";
  edge.activeBlocks[0].machines[0].secret = "x";
  const out = JSON.stringify(norm(edge).edge);
  assert.doesNotMatch(out, /secret|undocumented/);
});

test("Review Focus 4: wrong-typed edge parts become null, the rest stays", () => {
  const edge = edgeFixture({ crowdsec: "x", readiness: 5 });
  delete edge.allowlist;
  const out = norm(edge).edge;
  assert.equal(out.crowdsec, null);
  assert.equal(out.readiness, null);
  assert.equal("allowlist" in out, false);
  assert.equal(out.activeBlocks.length, 2);
});

test("not_applicable and unknown edge states are kept", () => {
  assert.deepEqual(norm({ state: "not_applicable" }).edge, { state: "not_applicable" });
  assert.deepEqual(norm({ state: "unknown", reason: "edge status couldn't be read" }).edge, { state: "unknown", reason: "edge status couldn't be read" });
});

test("edge reasons are redacted", () => {
  const edge = edgeFixture();
  edge.crowdsec.state = "unknown";
  edge.crowdsec.reason = "fetch " + "https://" + "user:hunter2secret@lapi.example.com/v1/decisions failed";
  const out = norm(edge).edge;
  assert.doesNotMatch(out.crowdsec.reason, /hunter2secret/);
});

test("a lift command is kept whole or dropped, never cut", () => {
  const longest = wazuhCommand("ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff");
  const edge = edgeFixture();
  edge.activeBlocks[0].unblockCommand = longest;
  edge.activeBlocks[1].unblockCommand = "x".repeat(513);
  edge.crowdsec.activeBans[0].unblockCommand = `cscli decisions delete --ip ${"9".repeat(500)}`;
  const out = norm(edge).edge;
  assert.equal(out.activeBlocks[0].unblockCommand, longest);
  assert.equal(out.activeBlocks[1].unblockCommand, null);
  assert.equal(out.crowdsec.activeBans[0].unblockCommand, null);
});

test("a command at exactly 512 characters is kept", () => {
  const edge = edgeFixture();
  edge.activeBlocks[0].unblockCommand = "y".repeat(512);
  assert.equal(norm(edge).edge.activeBlocks[0].unblockCommand.length, 512);
});

test("truncation flags appear at 501 entries, not at 500", () => {
  const block = (i) => ({ source: `10.20.0.${i % 250}`, tier: "everywhere", machines: [machine("db")], requestedAt: T, expiresAt: null, unblockCommand: null });
  const row = (i) => ({ assetKey: `k${i}`, assetName: `m${i}`, state: "ok", reason: "iptables installed" });
  const ban = (i) => ({ value: `203.0.113.${i % 250}`, scenario: "s", duration: "1h", unblockCommand: null });
  const at = (n) => {
    const edge = edgeFixture();
    edge.activeBlocks = Array.from({ length: n }, (_, i) => block(i));
    edge.readiness = Array.from({ length: n }, (_, i) => row(i));
    edge.crowdsec.activeBans = Array.from({ length: n }, (_, i) => ban(i));
    return norm(edge).edge;
  };
  const cut = at(501);
  assert.equal(cut.activeBlocksTruncated, true);
  assert.equal(cut.readinessTruncated, true);
  assert.equal(cut.crowdsec.activeBansTruncated, true);
  assert.equal(cut.activeBlocks.length, 500);
  const whole = at(500);
  assert.equal("activeBlocksTruncated" in whole, false);
  assert.equal("readinessTruncated" in whole, false);
  assert.equal("activeBansTruncated" in whole.crowdsec, false);
});

test("an engine without edge normalises without edge", () => {
  const out = normalizeSecurityResponse("detectionStatus", statusBody(null));
  assert.equal("edge" in out, false);
});
