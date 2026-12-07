import assert from "node:assert/strict";
import { test } from "node:test";
import { securityEdgeLine, toolDefinitions } from "../server/agent-tools.mjs";
import { edgeFixture, statusResponse, wazuhCommand, machine } from "./fixtures/security-edge.mjs";

test("ok edge gives the spec line", () => {
  assert.equal(securityEdgeLine(statusResponse(edgeFixture())),
    "Edge: CrowdSec reporting, 10 bans decided (41 today and yesterday); Wazuh allowlist matches; 9 machines can apply blocks, 1 can't, 3 excluded; 2 blocks requested.");
});

test("CrowdSec unknown reads as history", () => {
  const edge = edgeFixture();
  edge.crowdsec = { ...edge.crowdsec, state: "unknown", activeCount: null, communityCount: null, activeBans: [] };
  assert.match(securityEdgeLine(statusResponse(edge)), /CrowdSec can't see \(41 decided today and yesterday, stored earlier\)/);
});

test("not set up, unknown and a failed read", () => {
  assert.equal(securityEdgeLine(statusResponse({ state: "not_applicable" })), "Edge: not set up.");
  assert.equal(securityEdgeLine(statusResponse({ state: "unknown", reason: "x" })), "Edge: unknown.");
  assert.equal(securityEdgeLine(statusResponse(null)), "Edge: unknown.");
  assert.equal(securityEdgeLine({ available: false, reason: "UNREACHABLE", lastGoodAt: null, engine: null }), "Edge: unknown.");
  assert.equal(securityEdgeLine(null), "Edge: unknown.");
});

test("allowlist differs and readiness never checked", () => {
  const edge = edgeFixture({ allowlist: { state: "issue", reason: "d", missing: ["10.20.0.4"], extra: [], checkedAt: 1 }, readinessCheckedAt: null });
  const line = securityEdgeLine(statusResponse(edge));
  assert.match(line, /Wazuh allowlist differs \(1 missing, 0 extra\)/);
  assert.match(line, /readiness not checked yet/);
});

test("no addresses, names, scenarios or commands leak", () => {
  const edge = edgeFixture({ allowlist: { state: "issue", reason: "ha.example.com 10.20.0.4", missing: ["10.20.0.4"], extra: ["10.20.0.0/24"], checkedAt: 1 } });
  edge.crowdsec.reason = "lapi at ha.example.com";
  edge.activeBlocks.push({ source: "10.20.0.99", tier: "everywhere", machines: [machine("ha.example.com")], requestedAt: 1, expiresAt: null, unblockCommand: wazuhCommand("10.20.0.99") });
  const line = securityEdgeLine(statusResponse(edge));
  for (const needle of ["203.0.113.7", "10.20.0.77", "web", "app1", "proxy", "http-probing", "crowdsecurity", "ha.example.com"]) {
    assert.equal(line.includes(needle), false, needle);
  }
  assert.doesNotMatch(line, /\d+\.\d+\.\d+\.\d+/);
  assert.doesNotMatch(line, /cscli|firewall-drop/);
});

test("the tool description mentions edge protection states", () => {
  const tool = toolDefinitions({ allowProposals: false, security: true }).find((d) => d.function.name === "security_status");
  assert.match(tool.function.description, /edge protection states/);
});

test("Review: Helmy says when the readiness list was cut", () => {
  const line = securityEdgeLine(statusResponse(edgeFixture({ readinessTruncated: true })));
  assert.match(line, /9 machines can apply blocks, 1 can't, 3 excluded, more not listed;/);
});
