import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { StateStore } from "../server/state.mjs";
import { STORED_LIMIT_CEILINGS } from "../server/limits.mjs";
import { diskConnection, withLegacyConnections } from "./helpers/state-file.mjs";

function target(id = randomUUID()) {
  const now = new Date().toISOString();
  const targetRevision = randomUUID();
  const saved = {
    id,
    type: "proxmox",
    displayName: "Example Proxmox",
    url: "https://10.20.30.40:8006",
    targetRevision,
    enabled: true,
    monitoringEnabled: true,
    monitoringIntervalSeconds: 60,
    tlsMode: "pinned",
    certificateFingerprint: "a".repeat(64),
    approvedHostCidrs: ["10.20.30.40/32"],
    createdAt: now,
    updatedAt: now
  };
  saved.primaryEndpointId = id;
  saved.endpoints = [{
    id,
    label: "Primary endpoint",
    url: saved.url,
    targetRevision,
    enabled: true,
    tlsMode: saved.tlsMode,
    certificateFingerprint: saved.certificateFingerprint,
    approvedHostCidrs: [...saved.approvedHostCidrs],
    createdAt: now,
    updatedAt: now
  }];
  return saved;
}

function infrastructureService(id = randomUUID()) {
  const now = new Date().toISOString();
  return {
    id,
    type: "portainer",
    displayName: "Example Portainer",
    url: "https://10.20.30.50:9443",
    targetRevision: randomUUID(),
    enabled: true,
    monitoringEnabled: true,
    tlsMode: "pinned",
    certificateFingerprint: "b".repeat(64),
    approvedHostCidrs: ["10.20.30.50/32"],
    createdAt: now,
    updatedAt: now
  };
}

function lokiInfrastructureService(overrides = {}, id = randomUUID()) {
  const now = new Date().toISOString();
  return {
    id,
    type: "loki",
    displayName: "Example Loki",
    url: "http://10.20.30.60:3100",
    targetRevision: randomUUID(),
    enabled: true,
    monitoringEnabled: true,
    authMode: "none",
    tenantId: null,
    tlsMode: "none",
    certificateFingerprint: null,
    approvedHostCidrs: ["10.20.30.60/32"],
    createdAt: now,
    updatedAt: now,
    ...overrides
  };
}

test("state v1 migrates atomically without losing media connections", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helmsman-state-v1-"));
  try {
    const first = new StateStore(root);
    await first.initialize();
    await first.mutate((state) => {
      state.connections.radarr = {
        url: "http://10.20.30.40:7878",
        targetRevision: randomUUID(),
        updatedAt: new Date().toISOString()
      };
    });
    const legacy = withLegacyConnections(JSON.parse(await readFile(path.join(root, "state.json"), "utf8")));
    legacy.version = 1;
    delete legacy.infrastructureTargets;
    await writeFile(path.join(root, "state.json"), `${JSON.stringify(legacy)}\n`, { mode: 0o600 });

    const migrated = new StateStore(root);
    const snapshot = await migrated.initialize();
    assert.equal(snapshot.version, 6);
    assert.deepEqual(snapshot.infrastructureTargets, {});
    assert.deepEqual(snapshot.infrastructureServices, {});
    assert.equal(snapshot.connections.radarr.url, "http://10.20.30.40:7878");

    const durable = JSON.parse(await readFile(path.join(root, "state.json"), "utf8"));
    assert.equal(durable.version, 6);
    assert.deepEqual(durable.infrastructureTargets, {});
    assert.deepEqual(durable.infrastructureServices, {});
    assert.equal(diskConnection(durable, "radarr").url, "http://10.20.30.40:7878");
    assert.equal(Object.hasOwn(durable, "connections"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("state v2 keeps existing Proxmox targets separate while wrapping their primary endpoints", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helmsman-state-v2-infrastructure-"));
  try {
    const first = new StateStore(root);
    await first.initialize();
    const firstTarget = target();
    const secondTarget = target();
    secondTarget.displayName = "Second Proxmox";
    secondTarget.url = "https://10.20.30.41:8006";
    secondTarget.approvedHostCidrs = ["10.20.30.41/32"];
    secondTarget.endpoints[0].url = secondTarget.url;
    secondTarget.endpoints[0].approvedHostCidrs = [...secondTarget.approvedHostCidrs];
    await first.mutate((state) => {
      state.infrastructureTargets[firstTarget.id] = firstTarget;
      state.infrastructureTargets[secondTarget.id] = secondTarget;
    });

    const legacy = withLegacyConnections(JSON.parse(await readFile(path.join(root, "state.json"), "utf8")));
    legacy.version = 2;
    for (const entry of Object.values(legacy.infrastructureTargets)) {
      delete entry.primaryEndpointId;
      delete entry.endpoints;
      delete entry.environmentIdentity;
    }
    await writeFile(path.join(root, "state.json"), `${JSON.stringify(legacy)}\n`, { mode: 0o600 });

    const migratedStore = new StateStore(root);
    const migrated = await migratedStore.initialize();
    assert.equal(migrated.version, 6);
    assert.deepEqual(migrated.infrastructureServices, {});
    assert.deepEqual(Object.keys(migrated.infrastructureTargets).sort(), [firstTarget.id, secondTarget.id].sort());
    assert.equal(migrated.infrastructureTargets[firstTarget.id].environmentIdentity, null);
    assert.equal(migrated.infrastructureTargets[secondTarget.id].environmentIdentity, null);
    assert.deepEqual(
      migrated.infrastructureTargets[firstTarget.id].endpoints,
      [{
        id: firstTarget.id,
        label: "Primary endpoint",
        url: firstTarget.url,
        targetRevision: firstTarget.targetRevision,
        enabled: true,
        tlsMode: firstTarget.tlsMode,
        certificateFingerprint: firstTarget.certificateFingerprint,
        approvedHostCidrs: firstTarget.approvedHostCidrs,
        createdAt: firstTarget.createdAt,
        updatedAt: firstTarget.updatedAt
      }]
    );
    assert.equal(migrated.infrastructureTargets[secondTarget.id].endpoints[0].url, secondTarget.url);

    const durable = JSON.parse(await readFile(path.join(root, "state.json"), "utf8"));
    assert.equal(durable.version, 6);
    assert.deepEqual(durable.infrastructureServices, {});
    assert.equal(Object.keys(durable.infrastructureTargets).length, 2);
    assert.equal(durable.infrastructureTargets[firstTarget.id].primaryEndpointId, firstTarget.id);
    assert.equal(durable.infrastructureTargets[secondTarget.id].primaryEndpointId, secondTarget.id);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("state v3 migration adds an independent infrastructure service collection", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helmsman-state-v3-infrastructure-services-"));
  try {
    const first = new StateStore(root);
    await first.initialize();
    const legacy = withLegacyConnections(JSON.parse(await readFile(path.join(root, "state.json"), "utf8")));
    legacy.version = 3;
    delete legacy.infrastructureServices;
    await writeFile(path.join(root, "state.json"), `${JSON.stringify(legacy)}\n`, { mode: 0o600 });

    const migratedStore = new StateStore(root);
    const migrated = await migratedStore.initialize();
    assert.equal(migrated.version, 6);
    assert.deepEqual(migrated.infrastructureServices, {});
    const durable = JSON.parse(await readFile(path.join(root, "state.json"), "utf8"));
    assert.equal(durable.version, 6);
    assert.deepEqual(durable.infrastructureServices, {});
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("state v4 migration preserves existing Portainer records exactly", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helmsman-state-v4-loki-"));
  try {
    const first = new StateStore(root);
    await first.initialize();
    const saved = infrastructureService();
    await first.mutate((state) => { state.infrastructureServices[saved.id] = saved; });
    const legacy = withLegacyConnections(JSON.parse(await readFile(path.join(root, "state.json"), "utf8")));
    legacy.version = 4;
    const before = structuredClone(legacy.infrastructureServices[saved.id]);
    await writeFile(path.join(root, "state.json"), `${JSON.stringify(legacy)}\n`, { mode: 0o600 });

    const migratedStore = new StateStore(root);
    const migrated = await migratedStore.initialize();
    assert.equal(migrated.version, 6);
    assert.deepEqual(migrated.infrastructureServices[saved.id], before);
    const durable = JSON.parse(await readFile(path.join(root, "state.json"), "utf8"));
    assert.equal(durable.version, 6);
    assert.deepEqual(durable.infrastructureServices[saved.id], before);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("state accepts canonical Portainer services up to the stored ceiling and rejects unsafe shapes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helmsman-state-infrastructure-services-"));
  try {
    const store = new StateStore(root);
    await store.initialize();
    const saved = infrastructureService();
    await store.mutate((state) => { state.infrastructureServices[saved.id] = saved; });
    assert.deepEqual(store.snapshot().infrastructureServices[saved.id], saved);

    await assert.rejects(
      store.mutate((state) => {
        const invalid = infrastructureService();
        invalid.url = "http://10.20.30.50:9000";
        state.infrastructureServices[invalid.id] = invalid;
      }),
      /Malformed broker infrastructure service state/u
    );
    await assert.rejects(
      store.mutate((state) => {
        const invalid = infrastructureService();
        invalid.certificateFingerprint = null;
        state.infrastructureServices[invalid.id] = invalid;
      }),
      /Malformed broker infrastructure service state/u
    );

    await store.mutate((state) => {
      while (Object.keys(state.infrastructureServices).length < STORED_LIMIT_CEILINGS.infrastructureServices) {
        const entry = infrastructureService();
        state.infrastructureServices[entry.id] = entry;
      }
    });
    await assert.rejects(
      store.mutate((state) => {
        const overflow = infrastructureService();
        state.infrastructureServices[overflow.id] = overflow;
      }),
      /Malformed broker infrastructure service state/u
    );
    assert.equal(Object.keys(store.snapshot().infrastructureServices).length, STORED_LIMIT_CEILINGS.infrastructureServices);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("state accepts canonical Loki services and rejects unsafe auth and TLS combinations", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helmsman-state-loki-services-"));
  try {
    const store = new StateStore(root);
    await store.initialize();
    const privateHttp = lokiInfrastructureService();
    const basicHttps = lokiInfrastructureService({
      displayName: "Authenticated Loki",
      url: "https://10.20.30.61:3100",
      authMode: "basic",
      tenantId: "home_lab-1",
      tlsMode: "pinned",
      certificateFingerprint: "c".repeat(64),
      approvedHostCidrs: ["10.20.30.61/32"]
    });
    await store.mutate((state) => {
      state.infrastructureServices[privateHttp.id] = privateHttp;
      state.infrastructureServices[basicHttps.id] = basicHttps;
    });
    assert.deepEqual(store.snapshot().infrastructureServices[privateHttp.id], privateHttp);
    assert.deepEqual(store.snapshot().infrastructureServices[basicHttps.id], basicHttps);

    const invalidRecords = [
      lokiInfrastructureService({ authMode: "basic" }),
      lokiInfrastructureService({ tlsMode: "system" }),
      lokiInfrastructureService({ tenantId: "invalid tenant" }),
      lokiInfrastructureService({
        url: "https://10.20.30.62:3100",
        tlsMode: "none",
        approvedHostCidrs: ["10.20.30.62/32"]
      }),
      lokiInfrastructureService({
        url: "https://10.20.30.63:3100",
        authMode: "bearer",
        tlsMode: "pinned",
        certificateFingerprint: null,
        approvedHostCidrs: ["10.20.30.63/32"]
      })
    ];
    for (const invalid of invalidRecords) {
      await assert.rejects(
        store.mutate((state) => { state.infrastructureServices[invalid.id] = invalid; }),
        /Malformed broker infrastructure service state/u
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function securityInfrastructureService(overrides = {}, id = randomUUID()) {
  const now = new Date().toISOString();
  return {
    id,
    type: "security",
    displayName: "Security engine",
    url: "https://10.20.30.70:8443",
    targetRevision: randomUUID(),
    enabled: true,
    monitoringEnabled: true,
    authMode: "bearer",
    tlsMode: "pinned",
    certificateFingerprint: "e".repeat(64),
    approvedHostCidrs: ["10.20.30.70/32"],
    createdAt: now,
    updatedAt: now,
    ...overrides
  };
}

test("state keeps at most one pinned HTTPS bearer security connection", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helmsman-state-security-services-"));
  try {
    const store = new StateStore(root);
    await store.initialize();
    const engine = securityInfrastructureService();
    await store.mutate((state) => {
      state.infrastructureServices[engine.id] = engine;
    });
    assert.deepEqual(store.snapshot().infrastructureServices[engine.id], engine);

    const second = securityInfrastructureService({ url: "https://10.20.30.71:8443", approvedHostCidrs: ["10.20.30.71/32"] });
    await assert.rejects(
      store.mutate((state) => { state.infrastructureServices[second.id] = second; }),
      /Malformed broker infrastructure service state/u
    );
    await store.mutate((state) => { delete state.infrastructureServices[engine.id]; });

    const invalidRecords = [
      securityInfrastructureService({ url: "http://10.20.30.70:8080", tlsMode: "none", certificateFingerprint: null }),
      securityInfrastructureService({ tlsMode: "system", certificateFingerprint: null }),
      securityInfrastructureService({ certificateFingerprint: null }),
      securityInfrastructureService({ authMode: "none" }),
      securityInfrastructureService({ authMode: "basic" }),
      securityInfrastructureService({ tenantId: "home" })
    ];
    for (const invalid of invalidRecords) {
      await assert.rejects(
        store.mutate((state) => { state.infrastructureServices[invalid.id] = invalid; }),
        /Malformed broker infrastructure service state/u
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("state accepts bounded canonical Proxmox targets and rejects unsafe shapes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helmsman-state-infrastructure-"));
  try {
    const store = new StateStore(root);
    await store.initialize();
    const saved = target();
    await store.mutate((state) => { state.infrastructureTargets[saved.id] = saved; });
    assert.deepEqual(store.snapshot().infrastructureTargets[saved.id], saved);

    await assert.rejects(
      store.mutate((state) => {
        const invalid = target();
        invalid.url = "https://10.20.30.40:8006/";
        state.infrastructureTargets[invalid.id] = invalid;
      }),
      /Malformed broker infrastructure target state/u
    );
    await assert.rejects(
      store.mutate((state) => {
        const invalid = target();
        invalid.tlsMode = "pinned";
        invalid.certificateFingerprint = null;
        state.infrastructureTargets[invalid.id] = invalid;
      }),
      /Malformed broker infrastructure target state/u
    );
    assert.equal(Object.keys(store.snapshot().infrastructureTargets).length, 1);

    await store.mutate((state) => {
      while (Object.keys(state.infrastructureTargets).length < STORED_LIMIT_CEILINGS.proxmoxEnvironments) {
        const entry = target();
        state.infrastructureTargets[entry.id] = entry;
      }
    });
    await assert.rejects(
      store.mutate((state) => {
        const overflow = target();
        state.infrastructureTargets[overflow.id] = overflow;
      }),
      /Malformed broker infrastructure target state/u
    );
    assert.equal(Object.keys(store.snapshot().infrastructureTargets).length, STORED_LIMIT_CEILINGS.proxmoxEnvironments);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
