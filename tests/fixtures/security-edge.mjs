// Edge protection status shaped like the engine's GET /api/v1/detection/status
// `edge` part (helmsman-security src/edge/cycle.mjs status()). Placeholder
// addresses and names only: documentation ranges, 10.20.0.0/24, *.example.com.
export const T = Date.parse("2026-12-07T15:00:00Z");
export const MIN = 60_000;

export function wazuhCommand(address) {
  return `cd /var/ossec && echo '{"version":1,"origin":{"name":"helmsec","module":"manual"},"command":"delete","parameters":{"extra_args":[],"alert":{"data":{"srcip":"${address}"}},"program":"active-response/bin/firewall-drop"}}' | active-response/bin/firewall-drop`;
}

export const machine = (name) => ({ assetKey: `pve:guest:${name}`, assetName: name, agentName: name });

export function edgeFixture(overrides = {}) {
  return {
    crowdsec: {
      state: "ok", reason: "read ok", lastOkAt: T - 2 * MIN, assetName: "caddy",
      activeBans: [
        { value: "203.0.113.7", scenario: "crowdsecurity/http-probing", duration: "3h52m10.5s", unblockCommand: "cscli decisions delete --ip 203.0.113.7" },
        { value: "198.51.100.23", scenario: "crowdsecurity/http-bad-user-agent", duration: "45m3s", unblockCommand: "cscli decisions delete --ip 198.51.100.23" },
        { value: "198.51.100.0/24", scenario: "crowdsecurity/http-probing", duration: "2h", unblockCommand: null }
      ],
      activeCount: 10, lastTwoDays: 41,
      byScenario: [{ scenario: "crowdsecurity/http-probing", count: 30 }, { scenario: "crowdsecurity/http-bad-user-agent", count: 11 }],
      communityCount: 15040
    },
    allowlist: { state: "ok", reason: "matches", missing: [], extra: [], checkedAt: T - 5 * MIN },
    readiness: [
      ...["db", "media", "web", "files", "apps", "dns2", "git", "mail", "kasm"].map((n) => ({ assetKey: `pve:guest:${n}`, assetName: n, state: "ok", reason: "iptables installed" })),
      { assetKey: "pve:guest:old", assetName: "old", state: "issue", reason: "can't apply blocks (iptables not installed)" },
      ...["pihole", "proxy", "nodea"].map((n) => ({ assetKey: `pve:guest:${n}`, assetName: n, state: "excluded", reason: "doesn't apply blocks (by choice)" }))
    ],
    readinessCheckedAt: T - 5 * MIN,
    activeBlocks: [
      { source: "10.20.0.77", tier: "everywhere", machines: [machine("db"), machine("media"), machine("web")], requestedAt: T - 58 * MIN, expiresAt: T + 2 * MIN, unblockCommand: wazuhCommand("10.20.0.77") },
      { source: "10.20.0.31", tier: "local", machines: [machine("kasm")], requestedAt: T - 80 * MIN, expiresAt: null, unblockCommand: wazuhCommand("10.20.0.31") }
    ],
    ...overrides
  };
}

// A detection/status engine body carrying the edge fixture; edge null leaves
// `edge` out (an engine from before edge protection).
export function statusBody(edge = edgeFixture(), sources = [{ name: "alerts", state: "ok", reason: "reading", lastOkAt: T }]) {
  return { sources, probes: [], wireguard: null, router: null, routerVpn: null, notify: null, ...(edge === null ? {} : { edge }) };
}

// The cache wrapper the browser sees from /api/v2/security/detection/status.
export function statusResponse(edge = edgeFixture(), { available = true, lastGoodAt = T, sources } = {}) {
  return { available, reason: available ? null : "UNREACHABLE", lastGoodAt, engine: statusBody(edge, sources) };
}
