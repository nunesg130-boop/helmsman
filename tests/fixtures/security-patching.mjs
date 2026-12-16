// Engine patching shapes for tests, as helmsman-security (PR #44) sends them:
// helmsmanOverview (src/remediate/overview.mjs), previewView and jobSummary
// (src/remediate/view.mjs). Machine names are placeholders.

const NOW = 1_765_800_000_000;
export const FIXTURE_NOW = NOW;

export function overviewFixture(overrides = {}) {
  return {
    needsYou: [
      { kind: "stop", text: "Emergency stop is on", detail: "Set on the engine. Only the admin page can turn it off." },
      { kind: "running", text: "Patching caddy" },
      { kind: "failed", vmid: 120, text: "Patch failed on haos, rolled back", at: NOW - 7_200_000 },
      { kind: "waiting", text: "3 machines have updates waiting (1 Fix now)", count: 3, fixNow: 1 },
      { kind: "wazuh", text: "Wazuh is missing vulnerability results" },
      { kind: "apt_problem", text: "apt couldn't be asked on 1 machine" }
    ],
    enabled: true,
    stop: { any: true, engine: true, norco: false },
    running: { id: "aaaaaaaaaaaa", vmid: 105, machine: "caddy", state: "upgrading" },
    waiting: [
      { vmid: 110, machine: "jellyfin", source: "wazuh", tier: "Fix now", apt: { count: 14, security: 4, checkedAt: NOW - 3_600_000, listsAt: NOW - 3_600_000, listsOld: false }, justPatchedAt: null, nothingToPatch: false, nothingReason: null },
      { vmid: 152, machine: "opencloud", source: "wazuh", tier: "Fix this week", apt: null, justPatchedAt: null, nothingToPatch: false, nothingReason: null },
      { vmid: 102, machine: "pihole", source: "apt", tier: "From apt", apt: { count: 3, security: 0, checkedAt: NOW - 3_600_000, listsAt: NOW - 3_600_000, listsOld: false }, justPatchedAt: null, nothingToPatch: true, nothingReason: "Only held packages have updates." }
    ],
    noResults: [{ vmid: 130, machine: "kasm" }],
    wazuhTrouble: { title: "Wazuh is missing vulnerability results", lines: ["The indexer has no data for 2 agents."], steps: ["Restart wazuh-manager on VM 116."] },
    aptCheck: { enabled: true, running: false, lastAt: NOW - 3_600_000, failing: 1, runnerTooOld: false },
    recent: [
      { id: "bbbbbbbbbbbb", vmid: 120, machine: "haos", outcome: "rolled_back", state: "verifying", createdAt: NOW - 9_000_000, confirmedAt: NOW - 8_900_000, endedAt: NOW - 7_200_000, packageCount: 6, origin: "helmsman" },
      { id: "cccccccccccc", vmid: 101, machine: "sonarr", outcome: "done", state: "done", createdAt: NOW - 90_000_000, confirmedAt: NOW - 89_000_000, endedAt: NOW - 88_000_000, packageCount: 3, origin: "admin" }
    ],
    patchFromHelmsman: true,
    adminUrl: "https://security.example.test",
    ...overrides
  };
}

export function quietOverviewFixture(overrides = {}) {
  return overviewFixture({
    needsYou: [],
    stop: { any: false, engine: false, norco: false },
    running: null,
    waiting: [],
    noResults: [],
    wazuhTrouble: null,
    aptCheck: { enabled: true, running: false, lastAt: NOW - 3_600_000, failing: 0, runnerTooOld: false },
    ...overrides
  });
}

export function jobFixture(overrides = {}) {
  return {
    id: "dddddddddddd", vmid: 110, machine: "jellyfin", state: "previewed", outcome: null,
    reason: null, createdAt: NOW, confirmedAt: null, endedAt: null, interrupted: false,
    packageCount: 14, mayReboot: true, origin: "helmsman",
    ...overrides
  };
}

export function previewFixture(overrides = {}) {
  return {
    machine: "jellyfin", vmid: 110, type: "lxc", tier: "Fix now", address: "10.0.0.10",
    ok: true,
    preflight: [
      { step: 1, label: "Emergency stop is off", state: "ok", reason: null },
      { step: 7, label: "A clean snapshot can be taken", state: "ok", reason: null }
    ],
    offerRemovePrevious: false,
    snapshotOk: true,
    jobId: "dddddddddddd",
    hash: "a".repeat(64),
    createdAt: NOW,
    expiresAt: NOW + 15 * 60_000,
    count: 14,
    packages: {
      update: [
        { pkg: "openssl", from: "3.0.15-1", to: "3.0.17-1", origin: "Debian-Security" },
        { pkg: "libc6", from: "2.36-9", to: "2.36-9+deb12u10", origin: "Debian" }
      ],
      newInstall: [{ pkg: "linux-image-6.1.0-30", to: "6.1.124-1" }],
      remove: [],
      keptBack: ["wazuh-agent"],
      foreign: []
    },
    mayReboot: true,
    dependsOn: null,
    unreachableWarning: null,
    unreachableBecause: [],
    noRestartContainers: [],
    noRestartContainersKnown: true,
    rollbackWarning: "If this is rolled back, anything this machine saved since the patch started is lost.",
    ...overrides
  };
}
