import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createControlPlane, ControlPlaneError } from "../server/control-plane.mjs";
import { StateStore } from "../server/state.mjs";
import { DEFAULT_LIMITS } from "../server/limits.mjs";

const ACCESS_TOKEN = "ptr_access-token-that-must-remain-encrypted";
const FINGERPRINT = Array.from({ length: 32 }, () => "cd").join(":");
const SECURITY_TOKEN = "hs_read-only-engine-token-that-must-remain-encrypted";
const SECURITY_PIN = "ef".repeat(32);

function request(port, pathname, options = {}) {
  const body = options.body === undefined ? null : Buffer.from(JSON.stringify(options.body), "utf8");
  return new Promise((resolve, reject) => {
    const outgoing = http.request({
      hostname: "127.0.0.1",
      port,
      path: pathname,
      method: options.method || "GET",
      headers: {
        Host: `127.0.0.1:${port}`,
        ...(options.origin ? { Origin: options.origin } : {}),
        ...(options.cookie ? { Cookie: options.cookie } : {}),
        ...(options.csrf ? { "X-Helmsman-Csrf": options.csrf } : {}),
        ...(body ? { "Content-Type": "application/json", "Content-Length": String(body.length) } : {})
      }
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => {
        const bytes = Buffer.concat(chunks);
        resolve({
          status: response.statusCode,
          headers: response.headers,
          json: bytes.length ? JSON.parse(bytes.toString("utf8")) : null
        });
      });
    });
    outgoing.on("error", reject);
    outgoing.end(body || undefined);
  });
}

async function start(extra = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "helmsman-infrastructure-service-control-"));
  const store = new StateStore(root);
  await store.initialize();
  const setupToken = await store.rotateUnclaimedSetupToken();
  const calls = [];
  const controlPlane = await createControlPlane({
    stateStore: store,
    dataDir: root,
    version: "test",
    ...extra,
    lookup: async (hostname) => {
      assert.match(hostname, /^(?:portainer|security)-[12]\.test$/u);
      const addresses = {
        "portainer-1.test": "10.20.30.50",
        "portainer-2.test": "10.20.30.51",
        "security-1.test": "10.20.30.70",
        "security-2.test": "10.20.30.71"
      };
      return [{ address: addresses[hostname], family: 4 }];
    },
    testInfrastructureServiceConnection: async (input) => {
      assert.equal(input.type, "portainer");
      assert.equal(Buffer.isBuffer(input.credentials.accessToken), true);
      calls.push({
        url: input.target.url,
        address: input.targetResolution.pinned.address,
        tlsMode: input.tlsMode,
        certificateFingerprint: input.certificateFingerprint,
        accessToken: input.credentials.accessToken.toString("utf8")
      });
      return { type: "portainer", state: "healthy", connectionState: "connected", version: "2.27.0" };
    }
  });
  const server = http.createServer(async (incoming, response) => {
    try {
      const url = new URL(incoming.url, `http://${incoming.headers.host}`);
      if (!await controlPlane.handle(incoming, response, url)) {
        response.statusCode = 404;
        response.end();
      }
    } catch (error) {
      const payload = Buffer.from(JSON.stringify({
        code: error?.code || "INTERNAL_ERROR",
        message: error instanceof ControlPlaneError ? error.message : "Request failed."
      }), "utf8");
      response.statusCode = error instanceof ControlPlaneError ? error.status : error?.status || 500;
      response.setHeader("Content-Type", "application/json");
      response.end(payload);
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    root,
    store,
    setupToken,
    calls,
    controlPlane,
    server,
    port: server.address().port,
    origin: `http://127.0.0.1:${server.address().port}`
  };
}

async function stop(context) {
  await new Promise((resolve) => context.server.close(resolve));
  await context.controlPlane.close();
  await rm(context.root, { recursive: true, force: true });
}

async function claim(context) {
  const response = await request(context.port, "/api/v2/setup/claim", {
    method: "POST",
    origin: context.origin,
    body: {
      setupToken: context.setupToken,
      deviceName: "Infrastructure service test browser",
      origin: context.origin,
      allowedCidrs: ["10.0.0.0/8"],
      allowPublicHttps: false
    }
  });
  assert.equal(response.status, 201, JSON.stringify(response.json));
  return {
    origin: context.origin,
    cookie: response.headers["set-cookie"][0].split(";", 1)[0],
    csrf: response.json.csrfToken
  };
}

async function assertPlaintextAbsent(directory, value) {
  for (const name of await readdir(directory)) {
    let bytes;
    try {
      bytes = await readFile(path.join(directory, name));
    } catch (error) {
      if (error?.code === "EISDIR") continue;
      throw error;
    }
    assert.equal(bytes.includes(Buffer.from(value, "utf8")), false, name);
  }
}

test("Portainer infrastructure service CRUD and tests keep access tokens write-only", async () => {
  const context = await start();
  try {
    const authentication = await claim(context);
    const anonymous = await request(context.port, "/api/v2/infrastructure/services");
    assert.equal(anonymous.status, 401);

    const noCsrf = await request(context.port, "/api/v2/infrastructure/services/test", {
      method: "POST",
      origin: context.origin,
      cookie: authentication.cookie,
      body: {
        type: "portainer",
        url: "https://portainer-1.test:9443",
        tlsMode: "system",
        credentials: { accessToken: ACCESS_TOKEN }
      }
    });
    assert.equal(noCsrf.status, 403);
    assert.equal(noCsrf.json.code, "CSRF_TOKEN_REQUIRED");

    const draft = await request(context.port, "/api/v2/infrastructure/services/test", {
      method: "POST",
      ...authentication,
      body: {
        type: "portainer",
        displayName: "Draft Portainer",
        url: "https://portainer-1.test:9443/",
        enabled: true,
        monitoringEnabled: true,
        tlsMode: "pinned",
        certificateFingerprint: `SHA256:${FINGERPRINT}`,
        credentials: { accessToken: ACCESS_TOKEN }
      }
    });
    assert.equal(draft.status, 200, JSON.stringify(draft.json));
    assert.equal(context.calls.length, 1);
    assert.equal(context.calls[0].certificateFingerprint, "cd".repeat(32));
    assert.deepEqual(context.store.snapshot().infrastructureServices, {});

    const created = await request(context.port, "/api/v2/infrastructure/services", {
      method: "POST",
      ...authentication,
      body: {
        type: "portainer",
        displayName: " Example Portainer ",
        url: "https://portainer-1.test:9443/",
        enabled: true,
        monitoringEnabled: true,
        tlsMode: "system",
        certificateFingerprint: "",
        credentials: { accessToken: ACCESS_TOKEN }
      }
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    assert.equal(created.json.displayName, "Example Portainer");
    assert.equal(created.json.url, "https://portainer-1.test:9443");
    assert.equal(created.json.credentialConfigured, true);
    assert.equal(created.json.certificateFingerprint, null);
    assert.equal(JSON.stringify(created.json).includes(ACCESS_TOKEN), false);
    assert.equal(Object.hasOwn(created.json, "credentials"), false);

    const second = await request(context.port, "/api/v2/infrastructure/services", {
      method: "POST",
      ...authentication,
      body: {
        type: "portainer",
        displayName: "Backup Portainer",
        url: "https://portainer-2.test:9443",
        enabled: true,
        monitoringEnabled: false,
        tlsMode: "pinned",
        certificateFingerprint: FINGERPRINT,
        credentials: { accessToken: "second-access-token" }
      }
    });
    assert.equal(second.status, 201, JSON.stringify(second.json));

    const listed = await request(context.port, "/api/v2/infrastructure/services", authentication);
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.json.definitions.map(({ id }) => id), ["portainer", "loki", "security"]);
    assert.deepEqual(listed.json.services.map(({ displayName }) => displayName), ["Backup Portainer", "Example Portainer"]);
    const config = await request(context.port, "/api/v2/config", authentication);
    assert.equal(config.status, 200);
    assert.equal(config.json.infrastructureServices.length, 2);
    assert.deepEqual(config.json.infrastructureServiceDefinitions.map(({ id }) => id), ["portainer", "loki", "security"]);
    assert.equal(JSON.stringify(config.json).includes(ACCESS_TOKEN), false);

    const savedTest = await request(
      context.port,
      `/api/v2/infrastructure/services/${created.json.id}/test`,
      { method: "POST", ...authentication, body: {} }
    );
    assert.equal(savedTest.status, 200, JSON.stringify(savedTest.json));
    assert.equal(context.calls.at(-1).accessToken, ACCESS_TOKEN);

    const updated = await request(context.port, `/api/v2/infrastructure/services/${created.json.id}`, {
      method: "PUT",
      ...authentication,
      body: { displayName: "Primary Portainer" }
    });
    assert.equal(updated.status, 200, JSON.stringify(updated.json));
    assert.equal(updated.json.displayName, "Primary Portainer");
    assert.equal(updated.json.targetRevision, created.json.targetRevision);
    assert.equal(updated.json.credentialConfigured, true);

    const policyUpdated = await request(context.port, "/api/v2/config", {
      method: "PUT",
      ...authentication,
      body: { allowedCidrs: ["10.20.0.0/16"], allowPublicHttps: false }
    });
    assert.equal(policyUpdated.status, 200, JSON.stringify(policyUpdated.json));
    const rebound = policyUpdated.json.infrastructureServices.find(({ id }) => id === created.json.id);
    assert.equal(rebound.credentialConfigured, true);
    assert.notEqual(rebound.targetRevision, updated.json.targetRevision);
    const reboundTest = await request(
      context.port,
      `/api/v2/infrastructure/services/${created.json.id}/test`,
      { method: "POST", ...authentication, body: {} }
    );
    assert.equal(reboundTest.status, 200, JSON.stringify(reboundTest.json));
    assert.equal(context.calls.at(-1).accessToken, ACCESS_TOKEN);

    assert.equal(context.controlPlane.listMonitorInfrastructureServices().length, 1);
    await assertPlaintextAbsent(context.root, ACCESS_TOKEN);

    const removed = await request(context.port, `/api/v2/infrastructure/services/${created.json.id}`, {
      method: "DELETE",
      ...authentication
    });
    assert.equal(removed.status, 204);
    assert.equal(Object.hasOwn(context.store.snapshot().infrastructureServices, created.json.id), false);
    assert.equal(
      Object.keys(context.controlPlane.credentialStore.publicSnapshot().credentials)
        .some((namespace) => namespace.startsWith(`infra-svc-${created.json.id}-`)),
      false
    );
  } finally {
    await stop(context);
  }
});

test("Portainer infrastructure services require HTTPS, coherent TLS trust, and an access token", async () => {
  const context = await start();
  try {
    const authentication = await claim(context);
    const base = {
      type: "portainer",
      displayName: "Unsafe Portainer",
      enabled: true,
      monitoringEnabled: true,
      credentials: { accessToken: ACCESS_TOKEN }
    };
    const insecure = await request(context.port, "/api/v2/infrastructure/services", {
      method: "POST",
      ...authentication,
      body: { ...base, url: "http://portainer-1.test:9000", tlsMode: "system" }
    });
    assert.equal(insecure.status, 400);
    assert.equal(insecure.json.code, "HTTPS_REQUIRED");

    const missingPin = await request(context.port, "/api/v2/infrastructure/services", {
      method: "POST",
      ...authentication,
      body: { ...base, url: "https://portainer-1.test:9443", tlsMode: "pinned" }
    });
    assert.equal(missingPin.status, 400);
    assert.equal(missingPin.json.code, "CERTIFICATE_FINGERPRINT_REQUIRED");

    const missingCredential = await request(context.port, "/api/v2/infrastructure/services", {
      method: "POST",
      ...authentication,
      body: {
        type: "portainer",
        displayName: "No token",
        url: "https://portainer-1.test:9443",
        tlsMode: "system"
      }
    });
    assert.equal(missingCredential.status, 400);
    assert.equal(missingCredential.json.code, "CREDENTIAL_REQUIRED");
  } finally {
    await stop(context);
  }
});

test("a configured infrastructure service limit is enforced when adding", async () => {
  const context = await start({ limits: { ...DEFAULT_LIMITS, infrastructureServices: 1 } });
  try {
    const authentication = await claim(context);
    const body = (index) => ({
      type: "portainer",
      displayName: `Portainer ${index}`,
      url: `https://portainer-${index}.test:9443`,
      enabled: true,
      monitoringEnabled: false,
      tlsMode: "system",
      certificateFingerprint: "",
      credentials: { accessToken: `token-${index}` }
    });
    const first = await request(context.port, "/api/v2/infrastructure/services", { method: "POST", ...authentication, body: body(1) });
    assert.equal(first.status, 201, JSON.stringify(first.json));
    const second = await request(context.port, "/api/v2/infrastructure/services", { method: "POST", ...authentication, body: body(2) });
    assert.equal(second.status, 409, JSON.stringify(second.json));
    assert.match(second.json.message, /No more than 1 infrastructure services/u);
    assert.equal(Object.keys(context.store.snapshot().infrastructureServices).length, 1);
  } finally {
    await stop(context);
  }
});

function securityBody(overrides = {}) {
  return {
    type: "security",
    displayName: "Security engine",
    url: "https://security-1.test:8443/",
    enabled: true,
    monitoringEnabled: true,
    authMode: "bearer",
    tlsMode: "pinned",
    certificateFingerprint: SECURITY_PIN,
    credentials: { token: SECURITY_TOKEN },
    ...overrides
  };
}

test("a security connection needs HTTPS, a pinned fingerprint and a token", async () => {
  const context = await start();
  try {
    const authentication = await claim(context);
    const listed = await request(context.port, "/api/v2/infrastructure/services", authentication);
    assert.equal(listed.status, 200, JSON.stringify(listed.json));
    const definition = listed.json.definitions.find(({ id }) => id === "security");
    assert.equal(definition.name, "Helmsman Security engine");
    assert.equal(definition.role, "Security posture and fix plan");
    assert.equal(definition.category, "observability");
    assert.equal(definition.authMode, "bearer");
    assert.deepEqual(definition.credentialFields.map(({ id }) => id), ["token"]);
    assert.equal(
      definition.credentialFields[0].hint,
      "The engine's read-only API token. Stored encrypted and sent only to the engine."
    );
    assert.deepEqual(definition.authOptions.map(({ id }) => id), ["bearer"]);

    const rejected = async (body, status, code) => {
      const response = await request(context.port, "/api/v2/infrastructure/services", {
        method: "POST",
        ...authentication,
        body
      });
      assert.equal(response.status, status, JSON.stringify(response.json));
      assert.equal(response.json.code, code);
    };
    await rejected(securityBody({ url: "http://security-1.test:8080", tlsMode: "none", certificateFingerprint: null }), 400, "HTTPS_REQUIRED");
    await rejected(securityBody({ tlsMode: "system", certificateFingerprint: null }), 400, "INVALID_TLS_MODE");
    await rejected(securityBody({ tlsMode: undefined, certificateFingerprint: undefined }), 400, "CERTIFICATE_FINGERPRINT_REQUIRED");
    await rejected(securityBody({ certificateFingerprint: "" }), 400, "INVALID_CERTIFICATE_FINGERPRINT");
    await rejected(securityBody({ credentials: undefined }), 400, "CREDENTIAL_REQUIRED");
    await rejected(securityBody({ credentials: { token: "has spaces in it" } }), 400, "INVALID_CREDENTIAL");
    await rejected(securityBody({ authMode: "basic" }), 400, "AUTH_MODE_NOT_SUPPORTED");
    await rejected(securityBody({ authMode: "none", credentials: undefined }), 400, "AUTH_MODE_NOT_SUPPORTED");
    await rejected(securityBody({ tenantId: "home" }), 400, "TENANT_NOT_SUPPORTED");
    assert.deepEqual(context.store.snapshot().infrastructureServices, {});

    const created = await request(context.port, "/api/v2/infrastructure/services", {
      method: "POST",
      ...authentication,
      body: securityBody({ authMode: undefined, certificateFingerprint: `SHA256:${SECURITY_PIN.toUpperCase()}` })
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    assert.equal(created.json.type, "security");
    assert.equal(created.json.typeName, "Helmsman Security engine");
    assert.equal(created.json.category, "observability");
    assert.equal(created.json.url, "https://security-1.test:8443");
    assert.equal(created.json.authMode, "bearer");
    assert.equal(created.json.tlsMode, "pinned");
    assert.equal(created.json.certificateFingerprint, SECURITY_PIN);
    assert.equal(created.json.tenantId, null);
    assert.equal(created.json.credentialConfigured, true);
    assert.equal(Object.hasOwn(created.json, "credentials"), false);
    assert.equal(JSON.stringify(created.json).includes(SECURITY_TOKEN), false);
    const saved = context.store.snapshot().infrastructureServices[created.json.id];
    assert.equal(saved.authMode, "bearer");
    assert.equal(Object.hasOwn(saved, "tenantId"), false);
    await assertPlaintextAbsent(context.root, SECURITY_TOKEN);

    // Changing the pin is a security change: the token must be entered again.
    const repinnedWithoutToken = await request(context.port, `/api/v2/infrastructure/services/${created.json.id}`, {
      method: "PUT",
      ...authentication,
      body: { certificateFingerprint: "ab".repeat(32) }
    });
    assert.equal(repinnedWithoutToken.status, 400, JSON.stringify(repinnedWithoutToken.json));
    assert.equal(repinnedWithoutToken.json.code, "CREDENTIAL_REQUIRED");
    const downgraded = await request(context.port, `/api/v2/infrastructure/services/${created.json.id}`, {
      method: "PUT",
      ...authentication,
      body: { tlsMode: "system", certificateFingerprint: null }
    });
    assert.equal(downgraded.status, 400, JSON.stringify(downgraded.json));
    assert.equal(downgraded.json.code, "INVALID_TLS_MODE");
    const renamed = await request(context.port, `/api/v2/infrastructure/services/${created.json.id}`, {
      method: "PUT",
      ...authentication,
      body: { displayName: "Engine" }
    });
    assert.equal(renamed.status, 200, JSON.stringify(renamed.json));
    assert.equal(renamed.json.displayName, "Engine");
    assert.equal(renamed.json.credentialConfigured, true);
  } finally {
    await stop(context);
  }
});

test("only one security connection can exist", async () => {
  const context = await start();
  try {
    const authentication = await claim(context);
    const first = await request(context.port, "/api/v2/infrastructure/services", {
      method: "POST",
      ...authentication,
      body: securityBody()
    });
    assert.equal(first.status, 201, JSON.stringify(first.json));

    const second = await request(context.port, "/api/v2/infrastructure/services", {
      method: "POST",
      ...authentication,
      body: securityBody({ displayName: "Second engine", url: "https://security-2.test:8443" })
    });
    assert.equal(second.status, 409, JSON.stringify(second.json));
    assert.equal(second.json.code, "SECURITY_CONNECTION_EXISTS");
    assert.match(second.json.message, /only one security engine/iu);

    // Another service cannot be turned into a second security connection either.
    const portainer = await request(context.port, "/api/v2/infrastructure/services", {
      method: "POST",
      ...authentication,
      body: {
        type: "portainer",
        displayName: "Portainer",
        url: "https://portainer-1.test:9443",
        tlsMode: "system",
        credentials: { accessToken: ACCESS_TOKEN }
      }
    });
    assert.equal(portainer.status, 201, JSON.stringify(portainer.json));
    const converted = await request(context.port, `/api/v2/infrastructure/services/${portainer.json.id}`, {
      method: "PUT",
      ...authentication,
      body: securityBody({ url: "https://security-2.test:8443" })
    });
    assert.equal(converted.status, 409, JSON.stringify(converted.json));
    assert.equal(converted.json.code, "SECURITY_CONNECTION_EXISTS");

    const services = Object.values(context.store.snapshot().infrastructureServices);
    assert.equal(services.filter(({ type }) => type === "security").length, 1);

    // The existing connection can still be edited, and removed and re-added.
    const moved = await request(context.port, `/api/v2/infrastructure/services/${first.json.id}`, {
      method: "PUT",
      ...authentication,
      body: securityBody({ url: "https://security-2.test:8443" })
    });
    assert.equal(moved.status, 200, JSON.stringify(moved.json));
    const removed = await request(context.port, `/api/v2/infrastructure/services/${first.json.id}`, {
      method: "DELETE",
      ...authentication
    });
    assert.equal(removed.status, 204, JSON.stringify(removed.json));
    const again = await request(context.port, "/api/v2/infrastructure/services", {
      method: "POST",
      ...authentication,
      body: securityBody()
    });
    assert.equal(again.status, 201, JSON.stringify(again.json));
  } finally {
    await stop(context);
  }
});
