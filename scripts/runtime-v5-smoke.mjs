import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

class FakeClassList {
  constructor() {
    this.values = new Set();
  }

  add(...values) {
    values.forEach((value) => this.values.add(value));
  }

  remove(...values) {
    values.forEach((value) => this.values.delete(value));
  }

  contains(value) {
    return this.values.has(value);
  }

  toggle(value, force) {
    if (force === true) this.values.add(value);
    else if (force === false) this.values.delete(value);
    else if (this.values.has(value)) this.values.delete(value);
    else this.values.add(value);
    return this.values.has(value);
  }
}

class FakeElement {
  constructor({ id = "", childSpan = false } = {}) {
    this.id = id;
    this.className = "";
    this.classList = new FakeClassList();
    this.dataset = {};
    this.attributes = new Map();
    this.hidden = false;
    this.inert = false;
    this.isConnected = true;
    this.scrollTop = 0;
    this.textContent = "";
    this.value = "";
    this.checked = false;
    this.customValidity = "";
    this.markup = "";
    this.markupWrites = 0;
    this.listeners = new Map();
    this.children = [];
    this.childSpan = childSpan ? new FakeElement() : null;
    this.selectorResults = new Map();
  }

  set innerHTML(value) {
    this.markup = String(value);
    this.markupWrites += 1;
  }

  get innerHTML() {
    return this.markup;
  }

  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }

  append(child) {
    this.children.push(child);
  }

  focus() {
    if (globalThis.document) globalThis.document.activeElement = this;
  }

  remove() {
    this.isConnected = false;
  }

  reportValidity() {
    return true;
  }

  setCustomValidity(value) {
    this.customValidity = String(value || "");
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  removeAttribute(name) {
    this.attributes.delete(name);
  }

  querySelector(selector) {
    if (selector === "span" && this.childSpan) return this.childSpan;
    return this.selectorResults.get(selector)?.[0] || null;
  }

  querySelectorAll(selector) {
    return this.selectorResults.get(selector) || [];
  }

  registerSelector(selector, ...elements) {
    this.selectorResults.set(selector, elements);
  }
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

const nativeSetTimeout = globalThis.setTimeout.bind(globalThis);

async function waitFor(predicate, label, timeoutMs = 1_000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${label}.`);
    await new Promise((resolve) => nativeSetTimeout(resolve, 5));
  }
}

function installFakeBrowser(fetchHandler, suffix) {
  const selectors = [
    "#app",
    "#main-content",
    "#modal-layer",
    "#control-confirm-layer",
    "#drawer-layer",
    "#toast-region",
    "#filter-announcer",
    "#page-eyebrow",
    "#page-title",
    "#mode-badge",
    "#incident-count",
    "#monitor-summary"
  ];
  const elements = new Map(selectors.map((selector) => [selector, new FakeElement({ id: selector.slice(1) })]));
  elements.set("#session-button", new FakeElement({ id: "session-button", childSpan: true }));
  const monitorSummary = elements.get("#monitor-summary");
  const monitorNodes = {
    mediaSummary: new FakeElement(),
    infrastructureSummary: new FakeElement(),
    systemSummary: new FakeElement(),
    connectionDot: new FakeElement(),
    connectionState: new FakeElement(),
    serviceDot: new FakeElement(),
    serviceState: new FakeElement(),
    infrastructureDot: new FakeElement(),
    infrastructureText: new FakeElement(),
    systemDot: new FakeElement(),
    systemText: new FakeElement(),
    checkedText: new FakeElement(),
    mobileDot: new FakeElement()
  };
  monitorNodes.infrastructureSummary.hidden = true;
  monitorNodes.systemSummary.hidden = true;
  monitorSummary.registerSelector("[data-monitor-media-summary]", monitorNodes.mediaSummary);
  monitorSummary.registerSelector("[data-monitor-infrastructure-summary]", monitorNodes.infrastructureSummary);
  monitorSummary.registerSelector("[data-monitor-system-summary]", monitorNodes.systemSummary);
  monitorSummary.registerSelector("[data-monitor-connection-dot]", monitorNodes.connectionDot);
  monitorSummary.registerSelector("[data-monitor-connection-state]", monitorNodes.connectionState);
  monitorSummary.registerSelector("[data-monitor-service-dot]", monitorNodes.serviceDot);
  monitorSummary.registerSelector("[data-monitor-service-state]", monitorNodes.serviceState);
  monitorSummary.registerSelector("[data-monitor-infrastructure-dot]", monitorNodes.infrastructureDot);
  monitorSummary.registerSelector("[data-monitor-infrastructure-text]", monitorNodes.infrastructureText);
  monitorSummary.registerSelector("[data-monitor-system-dot]", monitorNodes.systemDot);
  monitorSummary.registerSelector("[data-monitor-system-text]", monitorNodes.systemText);
  monitorSummary.registerSelector("[data-monitor-checked]", monitorNodes.checkedText);
  monitorSummary.registerSelector("[data-monitor-mobile-dot]", monitorNodes.mobileDot);
  const confirmationLayer = elements.get("#control-confirm-layer");
  const confirmationCancel = new FakeElement({ id: "control-confirm-cancel" });
  confirmationCancel.dataset.action = "cancel-control-confirm";
  confirmationCancel.closest = (selector) => selector === "[data-action]" ? confirmationCancel : null;
  const confirmationApprove = new FakeElement({ id: "control-confirm-approve" });
  confirmationApprove.dataset.action = "approve-control-confirm";
  confirmationApprove.closest = (selector) => selector === "[data-action]" ? confirmationApprove : null;
  const confirmationFocusableSelector = "button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex='-1'])";
  confirmationLayer.registerSelector("#control-confirm-cancel", confirmationCancel);
  confirmationLayer.registerSelector(confirmationFocusableSelector, confirmationCancel, confirmationApprove);
  const sidebarToggle = new FakeElement({ id: "sidebar-toggle" });
  sidebarToggle.dataset.action = "toggle-sidebar";
  elements.set("[data-action='toggle-sidebar']", sidebarToggle);

  const routeElements = (route, { workspace = "", service = "" } = {}) => Array.from({ length: 2 }, () => {
    const element = new FakeElement();
    element.dataset.route = route;
    if (workspace) element.dataset.workspaceNav = workspace;
    if (service) element.dataset.serviceNav = service;
    return element;
  });
  const mediaOnly = ["overview", "discover", "library", "requests", "activity", "calendar", "health", "connections"]
    .flatMap((route) => routeElements(route, { workspace: "media" }));
  const infrastructureGlobalNav = ["overview", "connectors", "incidents"]
    .flatMap((route) => routeElements(route, { workspace: "infrastructure" }));
  const proxmoxNav = ["proxmox", "workloads"]
    .flatMap((route) => routeElements(route, { workspace: "infrastructure", service: "proxmox" }));
  const portainerNav = routeElements("portainer", { workspace: "infrastructure", service: "portainer" });
  const infrastructureOnly = [...infrastructureGlobalNav, ...proxmoxNav, ...portainerNav];
  const systemOnly = routeElements("system", { workspace: "system" });
  const securityOnly = ["overview", "security-incidents", "in-depth"].flatMap((route) => routeElements(route, { workspace: "security" }));
  const sharedRoutes = ["logs", "settings"].flatMap((route) => routeElements(route));
  const routes = [...systemOnly, ...mediaOnly, ...infrastructureOnly, ...securityOnly, ...sharedRoutes];
  const workspaceButtons = ["system", "media", "infrastructure", "security"].flatMap((workspace) => Array.from({ length: 2 }, () => {
    const element = new FakeElement();
    element.dataset.action = "switch-workspace";
    element.dataset.workspace = workspace;
    return element;
  }));
  const infrastructureIncidentCounts = [new FakeElement()];
  const documentListeners = new Map();
  const windowListeners = new Map();
  const intervalCallbacks = [];
  const requestLog = [];
  const scrollCalls = [];
  const browserConfirmCalls = [];
  const body = new FakeElement();
  const location = {
    hash: "#/overview",
    origin: "http://127.0.0.1:4180",
    replace(value) {
      this.hash = String(value);
    }
  };

  const document = {
    activeElement: new FakeElement(),
    body,
    documentElement: new FakeElement(),
    visibilityState: "visible",
    addEventListener(type, listener) {
      if (!documentListeners.has(type)) documentListeners.set(type, []);
      documentListeners.get(type).push(listener);
    },
    createElement: () => new FakeElement(),
    getElementById(id) {
      return elements.get(`#${id}`) || null;
    },
    querySelector: (selector) => elements.get(selector) || null,
    querySelectorAll(selector) {
      if (selector === "[data-route]") return routes;
      if (selector === "[data-action='switch-workspace']") return workspaceButtons;
      if (selector === ".workspace-media-only") return mediaOnly;
      if (selector === ".workspace-infrastructure-only") return infrastructureOnly;
      if (selector === ".workspace-system-only") return systemOnly;
      if (selector === ".workspace-security-only") return securityOnly;
      if (selector === "[data-infrastructure-incident-count]") return infrastructureIncidentCounts;
      return [];
    }
  };
  const localStorageValues = new Map();
  const sessionStorageValues = new Map();
  const storageFor = (values) => ({
    getItem(key) {
      return values.has(String(key)) ? values.get(String(key)) : null;
    },
    setItem(key, value) {
      values.set(String(key), String(value));
    },
    removeItem(key) {
      values.delete(String(key));
    },
    clear() {
      values.clear();
    }
  });
  const localStorage = storageFor(localStorageValues);
  const sessionStorage = storageFor(sessionStorageValues);
  const clipboardWrites = [];

  const fetch = async (path, options = {}) => {
    const call = { path: String(path), options };
    requestLog.push(call);
    return fetchHandler(call, requestLog);
  };

  Object.defineProperties(globalThis, {
    document: { value: document, configurable: true },
    fetch: { value: fetch, configurable: true },
    location: { value: location, configurable: true },
    navigator: {
      value: {
        platform: "Runtime test",
        clipboard: {
          async writeText(value) {
            clipboardWrites.push(String(value));
          }
        }
      },
      configurable: true
    },
    requestAnimationFrame: { value: (callback) => callback(), configurable: true },
    FormData: {
      value: class FakeFormData {
        constructor(form) {
          this.values = form?.formDataValues instanceof Map ? form.formDataValues : new Map();
        }

        get(name) {
          return this.values.get(name) ?? null;
        }
      },
      configurable: true
    },
    trustedTypes: {
      value: { createPolicy: (_name, rules) => ({ createHTML: (value) => rules.createHTML(value) }) },
      configurable: true
    },
    scrollY: { value: 0, writable: true, configurable: true },
    scrollTo: {
      value: (options = {}) => {
        const top = Number(options.top || 0);
        scrollCalls.push({ ...options, top });
        globalThis.scrollY = top;
        document.documentElement.scrollTop = top;
        document.body.scrollTop = top;
      },
      configurable: true
    },
    window: { value: globalThis, configurable: true },
    localStorage: { value: localStorage, configurable: true },
    sessionStorage: { value: sessionStorage, configurable: true }
  });
  Object.defineProperty(globalThis, "confirm", {
    value: (message) => {
      browserConfirmCalls.push(String(message));
      return true;
    },
    configurable: true
  });

  globalThis.addEventListener = (type, listener) => {
    if (!windowListeners.has(type)) windowListeners.set(type, []);
    windowListeners.get(type).push(listener);
  };
  globalThis.setInterval = (callback) => {
    intervalCallbacks.push(callback);
    return intervalCallbacks.length;
  };
  globalThis.clearInterval = () => {};
  // Toast lifetimes should not hold the smoke-test process open.
  globalThis.setTimeout = (callback) => {
    queueMicrotask(callback);
    return 1;
  };
  globalThis.clearTimeout = () => {};

  async function dispatchDocument(type, event) {
    for (const listener of documentListeners.get(type) || []) await listener(event);
  }

  async function dispatchWindow(type, event = {}) {
    for (const listener of windowListeners.get(type) || []) await listener(event);
  }

  return {
    suffix,
    document,
    elements,
    monitorNodes,
    intervalCallbacks,
    location,
    requestLog,
    scrollCalls,
    workspaceButtons,
    sidebarToggle,
    mediaOnly,
    systemOnly,
    securityOnly,
    infrastructureOnly,
    infrastructureGlobalNav,
    proxmoxNav,
    portainerNav,
    infrastructureIncidentCounts,
    localStorageValues,
    sessionStorageValues,
    clipboardWrites,
    browserConfirmCalls,
    confirmationLayer,
    confirmationCancel,
    confirmationApprove,
    dispatchDocument,
    dispatchWindow,
    main: elements.get("#main-content")
  };
}

async function importShell(environment) {
  await import(`../src/app-v5.js?runtime-v5-smoke=${environment.suffix}-${Date.now()}`);
}

function assertSecretAbsentFromBrowserStorage(environment, secret) {
  const persisted = [
    ...environment.localStorageValues.entries(),
    ...environment.sessionStorageValues.entries()
  ];
  assert.ok(
    persisted.every(([key, value]) => !String(key).includes(secret) && !String(value).includes(secret)),
    "authentication secrets must never be written to localStorage or sessionStorage"
  );
  assert.doesNotMatch(`${environment.location.origin}${environment.location.hash}`, new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"), "authentication secrets must never enter the URL");
}

function minimalOperationsSnapshot() {
  return {
    version: 1,
    generatedAt: "2026-09-14T12:00:00.000Z",
    overall: { state: "healthy", headline: "Ready", summary: "Ready." },
    services: [],
    pipeline: { state: "healthy", stages: [] },
    incidents: { open: [], recent: [] },
    workload: {},
    events: []
  };
}

async function setupGateContract() {
  const environment = installFakeBrowser(({ path }) => {
    if (path === "/api/v2/status") {
      return jsonResponse({
        setupRequired: true,
        authenticated: false,
        authentication: { provider: null, configured: false, ownerName: null, legacyAccessKeyAvailable: false },
        csrfToken: null,
        storage: { credentialsEncrypted: true, externalKey: false }
      });
    }
    return jsonResponse({ code: "NOT_FOUND", message: "Unexpected test route." }, 404);
  }, "setup");

  await importShell(environment);
  await waitFor(() => environment.main.innerHTML.includes("Claim this container"), "first-time setup gate");
  const markup = environment.main.innerHTML;
  assert.match(markup, /id="setup-form"/u);
  assert.match(markup, /aria-labelledby="setup-title"/u);
  assert.match(markup, /<h2 id="setup-title">Claim this container<\/h2>/u, "the setup heading reference must resolve");
  assert.match(markup, /<fieldset class="network-policy-fieldset" aria-describedby="setup-network-mode-help">[\s\S]*<legend>Private service access<\/legend>/u);
  assert.match(markup, /name="networkMode" type="radio" value="exact"[^>]*checked/u, "exact-service pins must be the setup default");
  assert.match(markup, /name="allowedCidrs"[^>]*disabled/u, "the setup CIDR textarea must start disabled in exact mode");
  assert.doesNotMatch(markup, /name="allowedCidrs"[^>]*required[^>]*disabled/u, "a disabled exact-mode CIDR textarea must not be required");
  assert.match(markup, /no broad LAN allowlist is created/u);
  assert.match(markup, /Public HTTPS access is a separate opt-in/u);
  assert.match(markup, /name="setupToken" type="password"/u, "the one-time claim token must remain masked");
  assert.doesNotMatch(markup, /name="deviceName"/u, "the setup session name must be generated automatically");
  assert.doesNotMatch(markup, /generated Helmsman access key|reusable access key/iu);
  assert.doesNotMatch(markup, /vault/iu, "first-time setup must not retain browser-vault language");
  assert.doesNotMatch(markup, /passphrase/iu, "first-time setup must not ask for or mention a passphrase");
  assert.equal(environment.requestLog.filter(({ path }) => path === "/api/v2/status").length, 1);
}

async function jellyfinGateContract() {
  const environment = installFakeBrowser(({ path }) => {
    if (path === "/api/v2/status") {
      return jsonResponse({
        setupRequired: false,
        authenticated: false,
        authentication: { provider: "jellyfin", configured: true, ownerName: null, legacyAccessKeyAvailable: false },
        csrfToken: null,
        storage: { credentialsEncrypted: true, externalKey: false }
      });
    }
    return jsonResponse({ code: "NOT_FOUND", message: "Unexpected test route." }, 404);
  }, "jellyfin-login-heading");

  await importShell(environment);
  await waitFor(() => environment.main.innerHTML.includes("Sign in with Jellyfin"), "Jellyfin login gate");
  assert.match(environment.main.innerHTML, /aria-labelledby="jellyfin-login-title"/u);
  assert.match(
    environment.main.innerHTML,
    /<h2 id="jellyfin-login-title">Sign in with Jellyfin<\/h2>/u,
    "the Jellyfin login heading reference must resolve"
  );
  assert.match(environment.main.innerHTML, /id="jellyfin-login-form"/u);
  assert.match(environment.main.innerHTML, /class="setup-v5 setup-v5--login"/u, "the Jellyfin gate must use the centered login layout");
  assert.match(environment.main.innerHTML, /class="glass-form glass-form--compact glass-form--login"/u);
  assert.match(environment.main.innerHTML, /class="form-grid form-grid--stacked"/u, "username and password must be stacked");
  assert.doesNotMatch(environment.main.innerHTML, /jellyfin-login-form[\s\S]*?form-grid--two/u, "the login must not place credentials side by side");
  assert.match(environment.main.innerHTML, /name="username" type="text" autocomplete="username"/u);
  assert.match(environment.main.innerHTML, /name="password" type="password" autocomplete="current-password"/u);
  assert.match(environment.main.innerHTML, /HTTP does not encrypt this password between Helmsman and Jellyfin/u);
  assert.doesNotMatch(environment.main.innerHTML, /Avery/u);
  assert.doesNotMatch(environment.main.innerHTML, /name="(?:deviceName|accessKey|serverId|userId)"/iu);
  assert.doesNotMatch(environment.main.innerHTML, /rotate-access-key|Server ID|User ID/iu);
}

async function legacyAccessKeyGateContract() {
  const environment = installFakeBrowser(({ path }) => {
    if (path === "/api/v2/status") {
      return jsonResponse({
        setupRequired: false,
        authenticated: false,
        authentication: { provider: null, configured: false, ownerName: null, legacyAccessKeyAvailable: true },
        csrfToken: null,
        storage: { credentialsEncrypted: true, externalKey: false }
      });
    }
    return jsonResponse({ code: "NOT_FOUND", message: "Unexpected test route." }, 404);
  }, "legacy-access-key-migration");

  await importShell(environment);
  await waitFor(() => environment.main.innerHTML.includes("Sign in with the legacy key"), "legacy migration gate");
  assert.match(environment.main.innerHTML, /aria-labelledby="legacy-access-title"/u);
  assert.match(environment.main.innerHTML, /id="legacy-access-login-form"/u);
  assert.match(environment.main.innerHTML, /name="accessKey" type="password"/u);
  assert.doesNotMatch(environment.main.innerHTML, /id="jellyfin-login-form"/u);
  assert.doesNotMatch(environment.main.innerHTML, /rotate-access-key --confirm/u, "the browser UI must not advertise key rotation");
}

async function authenticationRecoveryGateContract() {
  const environment = installFakeBrowser(({ path }) => path === "/api/v2/status"
    ? jsonResponse({
      setupRequired: false,
      authenticated: false,
      authentication: { provider: null, configured: false, ownerName: null, legacyAccessKeyAvailable: false },
      csrfToken: null,
      storage: { credentialsEncrypted: true, externalKey: false }
    })
    : jsonResponse({ code: "NOT_FOUND", message: "Unexpected test route." }, 404), "authentication-recovery");

  await importShell(environment);
  await waitFor(() => environment.main.innerHTML.includes("Jellyfin enrollment required"), "authentication recovery gate");
  assert.match(environment.main.innerHTML, /Use an existing setup session/u);
  assert.match(environment.main.innerHTML, /reset-access --confirm/u);
  assert.doesNotMatch(environment.main.innerHTML, /legacy-access-login-form|jellyfin-login-form|rotate-access-key/u);
}

async function setupClaimJellyfinFlowContract() {
  const setupToken = "one-time-setup-token";
  const csrfToken = "claim-csrf-token";
  const config = { policy: { allowedCidrs: [], allowPublicHttps: false }, services: [] };
  const snapshot = minimalOperationsSnapshot();
  const environment = installFakeBrowser(({ path, options }) => {
    if (path === "/api/v2/status") {
      return jsonResponse({
        setupRequired: true,
        authenticated: false,
        authentication: { provider: null, configured: false, ownerName: null, legacyAccessKeyAvailable: false },
        csrfToken: null,
        storage: { credentialsEncrypted: true, externalKey: false }
      });
    }
    if (path === "/api/v2/setup/claim" && options.method === "POST") {
      return jsonResponse({
        csrfToken,
        session: { id: "161f1a48-b46d-43cd-bdd0-e921438f61be", name: "Runtime test" },
        authentication: { provider: null, configured: false, ownerName: null, legacyAccessKeyAvailable: false },
        config: clone(config)
      }, 201);
    }
    if (path === "/api/v2/operations/snapshot") return jsonResponse(clone(snapshot));
    if (path === "/api/v2/sessions") {
      return jsonResponse({
        currentSessionId: "161f1a48-b46d-43cd-bdd0-e921438f61be",
        sessions: []
      });
    }
    return jsonResponse({ code: "NOT_FOUND", message: "Unexpected test route." }, 404);
  }, "setup-claim-jellyfin-flow");

  await importShell(environment);
  await waitFor(() => environment.main.innerHTML.includes("Claim this container"), "claim form");
  const form = new FakeElement({ id: "setup-form" });
  form.dataset.networkMode = "exact";
  form.formDataValues = new Map([
    ["setupToken", setupToken],
    ["networkMode", "exact"],
    ["allowPublicHttps", null]
  ]);
  form.registerSelector("#setup-error", new FakeElement());
  await environment.dispatchDocument("submit", { target: form, preventDefault() {} });
  await waitFor(() => environment.main.innerHTML.includes("<h2>Connections</h2>"), "post-claim Jellyfin connection route");

  const claim = environment.requestLog.find(({ path }) => path === "/api/v2/setup/claim");
  assert.ok(claim, "first-time setup must use the claim route");
  assert.equal(claim.options.credentials, "same-origin");
  assert.equal(claim.options.headers.has("X-Helmsman-CSRF"), false, "claim must not require an existing CSRF token");
  assert.deepEqual(JSON.parse(claim.options.body), {
    setupToken,
    deviceName: "Runtime test",
    origin: "http://127.0.0.1:4180",
    allowedCidrs: [],
    allowPublicHttps: false
  });
  assert.equal(environment.location.hash, "#/connections", "a fresh claim must lead directly to Jellyfin connection setup");
  assert.equal(claim.options.body.includes("accessKey"), false, "claim must not submit or receive a reusable browser key");
  assert.doesNotMatch(environment.main.innerHTML, /New Helmsman access key|copy-access-key|rotate-access-key/iu);
}

async function jellyfinEnrollmentContract() {
  const csrfToken = "enrollment-csrf";
  const currentSessionId = "56565656-5656-4565-8565-565656565656";
  const config = {
    policy: { allowedCidrs: [], allowPublicHttps: false },
    services: [{ id: "jellyfin", configured: true, enabled: true, monitoringEnabled: true }]
  };
  const snapshot = minimalOperationsSnapshot();
  const ownerName = "Captain <script>owner-xss</script>";
  const password = "enrollment-password-<img>";
  const environment = installFakeBrowser(({ path, options }) => {
    if (path === "/api/v2/status") {
      return jsonResponse({
        setupRequired: false,
        authenticated: true,
        authentication: { provider: null, configured: false, ownerName: null, legacyAccessKeyAvailable: true },
        csrfToken,
        session: { id: currentSessionId, name: "Migrated Browser" },
        storage: { credentialsEncrypted: true, externalKey: false }
      });
    }
    if (path === "/api/v2/config") return jsonResponse(clone(config));
    if (path === "/api/v2/operations/snapshot") return jsonResponse(clone(snapshot));
    if (path === "/api/v2/sessions") {
      return jsonResponse({
        currentSessionId,
        sessions: [{
          id: currentSessionId,
          name: "Migrated Browser",
          origin: "http://127.0.0.1:4180",
          createdAt: "2026-09-14T12:00:00.000Z",
          expiresAt: "2027-09-14T12:00:00.000Z"
        }]
      });
    }
    if (path === "/api/v2/auth/jellyfin/enroll" && options.method === "POST") {
      return jsonResponse({
        csrfToken: "enrolled-csrf",
        session: { id: currentSessionId, name: "Runtime test" },
        authentication: { provider: "jellyfin", configured: true, ownerName, legacyAccessKeyAvailable: false }
      });
    }
    return jsonResponse({ code: "NOT_FOUND", message: "Unexpected test route." }, 404);
  }, "jellyfin-owner-enrollment");

  environment.location.hash = "#/settings";
  await importShell(environment);
  await waitFor(() => environment.main.innerHTML.includes("Jellyfin owner not enrolled"), "Jellyfin enrollment Settings state");
  const enrollmentMarkup = environment.main.innerHTML.match(/<form[^>]*id="jellyfin-enroll-form"[\s\S]*?<\/form>/u)?.[0] || "";
  assert.match(enrollmentMarkup, /name="username" type="text" autocomplete="username"/u);
  assert.match(enrollmentMarkup, /name="password" type="password" autocomplete="current-password"/u);
  assert.match(enrollmentMarkup, /HTTP does not encrypt this password between Helmsman and Jellyfin/u);
  assert.doesNotMatch(enrollmentMarkup, /deviceName|accessKey|serverId|userId/iu);
  const form = new FakeElement({ id: "jellyfin-enroll-form" });
  const error = new FakeElement();
  const passwordInput = new FakeElement();
  passwordInput.value = password;
  form.registerSelector("#jellyfin-enroll-error", error);
  form.registerSelector("input[name='password']", passwordInput);
  form.formDataValues = new Map([["username", ownerName], ["password", password]]);
  await environment.dispatchDocument("submit", { target: form, preventDefault() {} });
  await waitFor(() => environment.requestLog.some(({ path }) => path === "/api/v2/auth/jellyfin/enroll"), "Jellyfin owner enrollment");
  await waitFor(() => passwordInput.value === "", "enrollment password clearing");

  const request = environment.requestLog.find(({ path }) => path === "/api/v2/auth/jellyfin/enroll");
  assert.equal(request.options.headers.get("X-Helmsman-CSRF"), csrfToken);
  assert.deepEqual(JSON.parse(request.options.body), {
    username: ownerName,
    password,
    deviceName: "Runtime test",
    origin: "http://127.0.0.1:4180"
  });
  assert.equal(passwordInput.value, "", "the enrollment password must be cleared after submission");
  assert.match(environment.main.innerHTML, /Captain &lt;script&gt;owner-xss&lt;\/script&gt; enrolled/u);
  assert.doesNotMatch(environment.main.innerHTML, /<script>owner-xss<\/script>|enrollment-password/u);
  assertSecretAbsentFromBrowserStorage(environment, password);
}

async function jellyfinLoginContract() {
  const rejectedPassword = "rejected-jellyfin-password";
  const acceptedPassword = "accepted-jellyfin-password";
  const username = "Avery";
  const csrfToken = "login-csrf-token";
  const config = { policy: { allowedCidrs: [], allowPublicHttps: false }, services: [] };
  const snapshot = minimalOperationsSnapshot();
  let attempts = 0;
  const environment = installFakeBrowser(({ path, options }) => {
    if (path === "/api/v2/status") {
      return jsonResponse({
        setupRequired: false,
        authenticated: false,
        authentication: { provider: "jellyfin", configured: true, ownerName: username, legacyAccessKeyAvailable: false },
        csrfToken: null,
        storage: { credentialsEncrypted: true, externalKey: false }
      });
    }
    if (path === "/api/v2/auth/jellyfin/login" && options.method === "POST") {
      attempts += 1;
      if (attempts === 1) {
        return jsonResponse({ code: "ACCESS_DENIED", message: `Rejected ${rejectedPassword}` }, 401);
      }
      return jsonResponse({
        csrfToken,
        session: { id: "467f10c9-7f8c-4164-aa34-a1c87f69670c", name: "Runtime test" },
        authentication: { provider: "jellyfin", configured: true, ownerName: username, legacyAccessKeyAvailable: false },
        config: clone(config)
      });
    }
    if (path === "/api/v2/config") return jsonResponse(clone(config));
    if (path === "/api/v2/operations/snapshot") return jsonResponse(clone(snapshot));
    if (path === "/api/v2/sessions") {
      return jsonResponse({ currentSessionId: "467f10c9-7f8c-4164-aa34-a1c87f69670c", sessions: [] });
    }
    return jsonResponse({ code: "NOT_FOUND", message: "Unexpected test route." }, 404);
  }, "jellyfin-login");

  await importShell(environment);
  await waitFor(() => environment.main.innerHTML.includes("Sign in with Jellyfin"), "Jellyfin login form");
  const form = new FakeElement({ id: "jellyfin-login-form" });
  const error = new FakeElement();
  const passwordInput = new FakeElement();
  form.registerSelector("#jellyfin-login-error", error);
  form.registerSelector("input[name='password']", passwordInput);
  form.formDataValues = new Map([["username", username], ["password", rejectedPassword]]);
  passwordInput.value = rejectedPassword;
  await environment.dispatchDocument("submit", { target: form, preventDefault() {} });
  await waitFor(() => attempts === 1, "rejected Jellyfin login");
  await waitFor(() => error.textContent.length > 0, "redacted login error");
  assert.equal(error.textContent, "The Jellyfin username or password was not accepted.");
  assert.doesNotMatch(error.textContent, new RegExp(rejectedPassword, "u"), "a backend error must not echo a rejected password");
  assert.equal(passwordInput.value, "", "the Jellyfin password must be cleared after an attempt");
  assertSecretAbsentFromBrowserStorage(environment, rejectedPassword);

  form.formDataValues = new Map([["username", username], ["password", acceptedPassword]]);
  passwordInput.value = acceptedPassword;
  await environment.dispatchDocument("submit", { target: form, preventDefault() {} });
  await waitFor(() => environment.main.innerHTML.includes("operations-page"), "successful Jellyfin login");
  const login = environment.requestLog.filter(({ path }) => path === "/api/v2/auth/jellyfin/login").at(-1);
  assert.equal(login.options.credentials, "same-origin");
  assert.equal(login.options.headers.has("X-Helmsman-CSRF"), false, "login must not require an existing CSRF token");
  assert.deepEqual(JSON.parse(login.options.body), {
    username,
    password: acceptedPassword,
    deviceName: "Runtime test",
    origin: "http://127.0.0.1:4180"
  });
  assert.equal(passwordInput.value, "", "the accepted password must be cleared from the detached form");
  assert.doesNotMatch(environment.main.innerHTML, new RegExp(acceptedPassword, "u"), "the submitted password must not enter authenticated markup");
  assertSecretAbsentFromBrowserStorage(environment, acceptedPassword);
}

async function networkPolicyInteractionContract() {
  const csrfToken = "network-policy-csrf-token";
  const config = {
    policy: { allowedCidrs: [], allowPublicHttps: false, revision: 1 },
    services: []
  };
  const snapshot = {
    version: 1,
    generatedAt: "2026-09-12T21:09:14.000Z",
    overall: { state: "healthy", headline: "Ready", summary: "Ready." },
    services: [],
    pipeline: { state: "healthy", stages: [] },
    incidents: { open: [], recent: [] },
    workload: {},
    events: []
  };

  const environment = installFakeBrowser(({ path, options }) => {
    if (path === "/api/v2/status") {
      return jsonResponse({
        setupRequired: false,
        authenticated: true,
        csrfToken,
        session: { name: "Network Browser" },
        storage: { credentialsEncrypted: true, externalKey: false }
      });
    }
    if (path === "/api/v2/config" && String(options.method || "GET") === "GET") return jsonResponse(clone(config));
    if (path === "/api/v2/config" && options.method === "PUT") {
      const body = JSON.parse(options.body);
      config.policy = { ...body, revision: config.policy.revision + 1 };
      return jsonResponse(clone(config));
    }
    if (path === "/api/v2/operations/snapshot") return jsonResponse(clone(snapshot));
    if (path === "/api/v2/sessions") return jsonResponse({ currentSessionId: "", sessions: [] });
    return jsonResponse({ code: "NOT_FOUND", message: "Unexpected test route." }, 404);
  }, "network-policy");

  environment.location.hash = "#/settings";
  await importShell(environment);
  await waitFor(() => environment.main.innerHTML.includes("settings-page-v5"), "network settings");
  assert.match(environment.main.innerHTML, /name="networkMode" type="radio" value="exact"[^>]*checked/u);
  assert.match(environment.main.innerHTML, /name="allowedCidrs"[^>]*disabled/u);
  assert.match(environment.main.innerHTML, /Independent of the private-address mode/u);

  const form = new FakeElement({ id: "network-form" });
  form.dataset.networkMode = "exact";
  const exact = new FakeElement();
  exact.name = "networkMode";
  exact.value = "exact";
  exact.checked = true;
  const manual = new FakeElement();
  manual.name = "networkMode";
  manual.value = "manual";
  const fields = new FakeElement();
  fields.hidden = true;
  const textarea = new FakeElement({ id: "settings-allowed-cidrs" });
  textarea.name = "allowedCidrs";
  textarea.value = "10.0.0.0/8";
  textarea.disabled = true;
  textarea.required = false;
  form.registerSelector("input[name='networkMode']:checked", exact);
  form.registerSelector("input[name='networkMode'][value='manual']", manual);
  form.registerSelector("[data-network-cidr-fields]", fields);
  form.registerSelector("textarea[name='allowedCidrs']", textarea);
  manual.closest = (selector) => selector === "#setup-form, #network-form" ? form : null;
  exact.closest = manual.closest;

  const writesBeforeToggle = environment.main.markupWrites;
  exact.checked = false;
  manual.checked = true;
  manual.focus();
  form.registerSelector("input[name='networkMode']:checked", manual);
  await environment.dispatchDocument("change", { target: manual });
  assert.equal(form.dataset.networkMode, "manual");
  assert.equal(fields.hidden, false);
  assert.equal(textarea.disabled, false);
  assert.equal(textarea.required, true);
  assert.equal(manual.attributes.get("aria-expanded"), "true");
  assert.equal(environment.document.activeElement, manual, "opening manual CIDRs must retain radio focus");
  assert.equal(environment.main.markupWrites, writesBeforeToggle, "switching network modes must not rebuild the page");

  manual.checked = false;
  exact.checked = true;
  form.registerSelector("input[name='networkMode']:checked", exact);
  await environment.dispatchDocument("change", { target: exact });
  assert.equal(fields.hidden, true);
  assert.equal(textarea.disabled, true);
  assert.equal(textarea.required, false);
  assert.equal(manual.attributes.get("aria-expanded"), "false");
  assert.equal(textarea.value, "10.0.0.0/8", "an in-place toggle may hide but must not erase the operator's draft");

  form.formDataValues = new Map([
    ["networkMode", "exact"],
    ["allowedCidrs", "10.0.0.0/8"],
    ["allowPublicHttps", "on"]
  ]);
  await environment.dispatchDocument("submit", { target: form, preventDefault() {} });
  await waitFor(
    () => environment.requestLog.filter(({ path, options }) => path === "/api/v2/config" && options.method === "PUT").length === 1,
    "exact-service policy save"
  );
  const exactSave = environment.requestLog.find(({ path, options }) => path === "/api/v2/config" && options.method === "PUT");
  assert.equal(exactSave.options.credentials, "same-origin");
  assert.equal(exactSave.options.headers.get("X-Helmsman-CSRF"), csrfToken);
  assert.deepEqual(JSON.parse(exactSave.options.body), { allowedCidrs: [], allowPublicHttps: true });
  await waitFor(() => environment.main.innerHTML.includes('name="allowPublicHttps" checked'), "saved public HTTPS opt-in");

  form.dataset.networkMode = "manual";
  form.formDataValues = new Map([
    ["networkMode", "manual"],
    ["allowedCidrs", " 192.168.10.4/32\n\n192.168.10.0/24,  fd00::/64 "],
    ["allowPublicHttps", null]
  ]);
  await environment.dispatchDocument("submit", { target: form, preventDefault() {} });
  await waitFor(
    () => environment.requestLog.filter(({ path, options }) => path === "/api/v2/config" && options.method === "PUT").length === 2,
    "manual CIDR policy save"
  );
  const manualSave = environment.requestLog.filter(
    ({ path, options }) => path === "/api/v2/config" && options.method === "PUT"
  ).at(-1);
  assert.deepEqual(JSON.parse(manualSave.options.body), {
    allowedCidrs: ["192.168.10.4/32", "192.168.10.0/24", "fd00::/64"],
    allowPublicHttps: false
  });
}

async function networkBoundaryAuthenticationResetContract() {
  const csrfToken = "network-boundary-reset-csrf";
  const ownerName = "Network Boundary Owner";
  const config = {
    policy: { allowedCidrs: ["10.44.1.20/32"], allowPublicHttps: false, revision: 1 },
    services: [{ id: "jellyfin", configured: true, enabled: true, monitoringEnabled: true }]
  };
  const snapshot = minimalOperationsSnapshot();
  let statusCalls = 0;
  const environment = installFakeBrowser(({ path, options }) => {
    if (path === "/api/v2/status") {
      statusCalls += 1;
      if (statusCalls === 1) {
        return jsonResponse({
          setupRequired: false,
          authenticated: true,
          authentication: { provider: "jellyfin", configured: true, ownerName, legacyAccessKeyAvailable: false },
          csrfToken,
          session: { id: "31313131-3131-4131-8131-313131313131", name: "Network reset browser" },
          storage: { credentialsEncrypted: true, externalKey: false }
        });
      }
      return jsonResponse({
        setupRequired: false,
        authenticated: false,
        authentication: { provider: "jellyfin", configured: true, ownerName: null, legacyAccessKeyAvailable: false },
        csrfToken: null,
        storage: { credentialsEncrypted: true, externalKey: false }
      });
    }
    if (path === "/api/v2/config" && String(options.method || "GET") === "GET") return jsonResponse(clone(config));
    if (path === "/api/v2/config" && options.method === "PUT") {
      return jsonResponse({
        ...clone(config),
        policy: { allowedCidrs: [], allowPublicHttps: true, revision: 2 },
        browserAuthenticationReset: true
      });
    }
    if (path === "/api/v2/operations/snapshot") return jsonResponse(clone(snapshot));
    if (path === "/api/v2/sessions") return jsonResponse({ currentSessionId: "", sessions: [] });
    return jsonResponse({ code: "NOT_FOUND", message: "Unexpected test route." }, 404);
  }, "network-boundary-authentication-reset");

  environment.location.hash = "#/settings";
  await importShell(environment);
  await waitFor(() => environment.main.innerHTML.includes("settings-page-v5"), "authenticated network settings before reset");
  const authenticatedLoadsBeforeSave = {
    config: environment.requestLog.filter(({ path, options }) => path === "/api/v2/config" && String(options.method || "GET") === "GET").length,
    operations: environment.requestLog.filter(({ path }) => path === "/api/v2/operations/snapshot").length,
    sessions: environment.requestLog.filter(({ path }) => path === "/api/v2/sessions").length
  };

  const form = new FakeElement({ id: "network-form" });
  form.dataset.networkMode = "exact";
  form.formDataValues = new Map([
    ["networkMode", "exact"],
    ["allowPublicHttps", "on"]
  ]);
  await environment.dispatchDocument("submit", { target: form, preventDefault() {} });
  await waitFor(() => statusCalls === 2, "network-boundary status reinitialization");
  await waitFor(() => environment.main.innerHTML.includes("Sign in with Jellyfin"), "network-boundary login transition");
  await waitFor(
    () => environment.elements.get("#toast-region").children.some(({ textContent }) => textContent.includes("All browsers were signed out")),
    "network-boundary all-browser sign-out notice"
  );

  const putIndex = environment.requestLog.findIndex(
    ({ path, options }) => path === "/api/v2/config" && options.method === "PUT"
  );
  assert.ok(putIndex >= 0, "the network policy mutation must be dispatched");
  assert.equal(environment.requestLog[putIndex + 1]?.path, "/api/v2/status", "a boundary reset must reinitialize status immediately after the mutation response");
  assert.equal(
    environment.requestLog.filter(({ path, options }) => path === "/api/v2/config" && String(options.method || "GET") === "GET").length,
    authenticatedLoadsBeforeSave.config,
    "a boundary reset must not continue by loading authenticated configuration"
  );
  assert.equal(
    environment.requestLog.filter(({ path }) => path === "/api/v2/operations/snapshot").length,
    authenticatedLoadsBeforeSave.operations,
    "a boundary reset must not continue by loading authenticated operations"
  );
  assert.equal(
    environment.requestLog.filter(({ path }) => path === "/api/v2/sessions").length,
    authenticatedLoadsBeforeSave.sessions,
    "a boundary reset must not continue by loading authenticated browser sessions"
  );
  assert.doesNotMatch(environment.main.innerHTML, new RegExp(ownerName, "u"), "the signed-out gate must not retain the former owner name");
  assert.ok(
    environment.elements.get("#toast-region").children.some(
      ({ textContent }) => textContent === "The Jellyfin network boundary changed. All browsers were signed out; sign in again."
    ),
    "the network reset notice must clearly say that all browsers were signed out"
  );
}

async function jellyfinServiceAuthenticationResetContract() {
  const csrfToken = "service-boundary-reset-csrf";
  const ownerName = "Service Boundary Owner";
  const jellyfin = {
    id: "jellyfin",
    name: "Jellyfin",
    role: "Library and playback",
    url: "http://10.44.1.20:8096",
    configured: true,
    authMode: "token",
    credentialConfigured: true,
    monitoringEnabled: true
  };
  const config = {
    policy: { allowedCidrs: ["10.44.1.20/32"], allowPublicHttps: false, revision: 1 },
    services: [jellyfin]
  };
  const snapshot = minimalOperationsSnapshot();
  let statusCalls = 0;
  const environment = installFakeBrowser(({ path, options }) => {
    if (path === "/api/v2/status") {
      statusCalls += 1;
      if (statusCalls === 1) {
        return jsonResponse({
          setupRequired: false,
          authenticated: true,
          authentication: { provider: "jellyfin", configured: true, ownerName, legacyAccessKeyAvailable: false },
          csrfToken,
          session: { id: "41414141-4141-4141-8141-414141414141", name: "Service reset browser" },
          storage: { credentialsEncrypted: true, externalKey: false }
        });
      }
      return jsonResponse({
        setupRequired: false,
        authenticated: false,
        authentication: { provider: "jellyfin", configured: true, ownerName: null, legacyAccessKeyAvailable: false },
        csrfToken: null,
        storage: { credentialsEncrypted: true, externalKey: false }
      });
    }
    if (path === "/api/v2/config" && String(options.method || "GET") === "GET") return jsonResponse(clone(config));
    if (path === "/api/v2/services/jellyfin" && options.method === "PUT") {
      return jsonResponse({ ...clone(jellyfin), authMode: "login", browserAuthenticationReset: true });
    }
    if (path === "/api/v2/operations/snapshot") return jsonResponse(clone(snapshot));
    if (path === "/api/v2/sessions") return jsonResponse({ currentSessionId: "", sessions: [] });
    return jsonResponse({ code: "NOT_FOUND", message: "Unexpected test route." }, 404);
  }, "jellyfin-service-authentication-reset");

  environment.location.hash = "#/services";
  await importShell(environment);
  await waitFor(() => environment.main.innerHTML.includes("service-grid-v5"), "authenticated service list before reset");
  const authenticatedLoadsBeforeSave = {
    config: environment.requestLog.filter(({ path, options }) => path === "/api/v2/config" && String(options.method || "GET") === "GET").length,
    operations: environment.requestLog.filter(({ path }) => path === "/api/v2/operations/snapshot").length,
    sessions: environment.requestLog.filter(({ path }) => path === "/api/v2/sessions").length
  };

  const form = new FakeElement({ id: "service-form" });
  form.dataset.serviceId = "jellyfin";
  form.dataset.originalUrl = jellyfin.url;
  form.dataset.originalAuthMode = "token";
  form.dataset.authMode = "login";
  form.dataset.credentialConfigured = "true";
  form.registerSelector("#service-error", new FakeElement({ id: "service-error" }));
  form.formDataValues = new Map([
    ["url", jellyfin.url],
    ["authMode", "login"],
    ["username", "monitor-user"],
    ["password", "one-time-monitor-password"],
    ["monitoringEnabled", "on"]
  ]);
  await environment.dispatchDocument("submit", { target: form, preventDefault() {} });
  await waitFor(() => statusCalls === 2, "Jellyfin-service status reinitialization");
  await waitFor(() => environment.main.innerHTML.includes("Sign in with Jellyfin"), "Jellyfin-service login transition");
  await waitFor(
    () => environment.elements.get("#toast-region").children.some(({ textContent }) => textContent.includes("All browsers were signed out")),
    "Jellyfin-service all-browser sign-out notice"
  );

  const putIndex = environment.requestLog.findIndex(
    ({ path, options }) => path === "/api/v2/services/jellyfin" && options.method === "PUT"
  );
  assert.ok(putIndex >= 0, "the Jellyfin service mutation must be dispatched");
  assert.equal(environment.requestLog[putIndex + 1]?.path, "/api/v2/status", "a Jellyfin authorization reset must reinitialize status immediately after the mutation response");
  assert.equal(
    environment.requestLog.filter(({ path, options }) => path === "/api/v2/config" && String(options.method || "GET") === "GET").length,
    authenticatedLoadsBeforeSave.config,
    "a Jellyfin authorization reset must not continue by loading authenticated configuration"
  );
  assert.equal(
    environment.requestLog.filter(({ path }) => path === "/api/v2/operations/snapshot").length,
    authenticatedLoadsBeforeSave.operations,
    "a Jellyfin authorization reset must not continue by loading authenticated operations"
  );
  assert.equal(
    environment.requestLog.filter(({ path }) => path === "/api/v2/sessions").length,
    authenticatedLoadsBeforeSave.sessions,
    "a Jellyfin authorization reset must not continue by loading authenticated browser sessions"
  );
  assert.doesNotMatch(environment.main.innerHTML, new RegExp(ownerName, "u"), "the signed-out gate must not retain the former owner name");
  assert.ok(
    environment.elements.get("#toast-region").children.some(
      ({ textContent }) => textContent === "Jellyfin authorization changed. All browsers were signed out; sign in again."
    ),
    "the service reset notice must clearly say that all browsers were signed out"
  );
}

async function emptyStateLayoutContract() {
  const [styles, shellStyles, documentMarkup, application, operationsStyles] = await Promise.all([
    readFile(new URL("../src/ui/control.css", import.meta.url), "utf8"),
    readFile(new URL("../styles.css", import.meta.url), "utf8"),
    readFile(new URL("../index.html", import.meta.url), "utf8"),
    readFile(new URL("../src/app-v5.js", import.meta.url), "utf8"),
    readFile(new URL("../src/ui/operations.css", import.meta.url), "utf8")
  ]);
  const textSpanRule = styles.match(
    /(\.detail-page \.empty-state > span,\s*\.settings-page-v5 \.empty-state > span(?:,\s*[^{]+)?)\{([^}]*)\}/u
  );
  const textSpanOverride = textSpanRule?.[2] || "";
  assert.match(textSpanRule?.[1] || "", /\.arr-indexers \.empty-state > span/u, "Radarr and Sonarr indexer errors must not collapse into the legacy icon tile");
  assert.match(textSpanRule?.[1] || "", /\.prowlarr-panel \.empty-state > span/u, "Prowlarr indexer errors must not collapse into the legacy icon tile");
  assert.match(textSpanOverride, /width:\s*min\(100%,\s*520px\)/u, "empty-state copy must not inherit the legacy 48px icon width");
  assert.match(textSpanOverride, /height:\s*auto/u, "empty-state copy must grow to its text height");
  assert.match(textSpanOverride, /background:\s*transparent/u, "empty-state copy must not look like an icon tile");
  assert.match(textSpanOverride, /line-height:\s*1\.55/u, "empty-state copy must remain readable");
  assert.match(documentMarkup, /<body\s+av-disable="true">/u, "the app shell must opt out of AliasVault's page-wide autofill injection");
  assert.match(documentMarkup, /content="A private, local-first operations center for your media and infrastructure stack\."/u);
  assert.doesNotMatch(documentMarkup, /id="monitor-summary"\s+role="status"/u, "background polling must not repeatedly announce a global status region");
  assert.match(documentMarkup, /<div[^>]+id="monitor-summary"[^>]+aria-label="Current health summary"/u, "the monitor summary must group independent health links");
  assert.match(documentMarkup, /class="monitor-summary__metric" href="#\/connections"/u, "connection health must be independently navigable");
  assert.match(documentMarkup, /class="monitor-summary__metric" href="#\/health"/u, "service health must be independently navigable");
  assert.match(documentMarkup, /data-action="toggle-sidebar"[^>]+aria-controls="sidebar-navigation"[^>]+aria-expanded="true"/u, "the desktop sidebar needs an accessible collapse toggle");
  assert.match(documentMarkup, /<div class="sidebar-scroll-region">[\s\S]*?<nav class="nav-list" id="sidebar-navigation">[\s\S]*?<div class="sidebar-footer">/u, "navigation must scroll independently while Settings remains in the sidebar footer");
  assert.match(documentMarkup, /<div class="control-confirm-layer" id="control-confirm-layer" aria-hidden="true"><\/div>/u, "consequential actions need a dedicated in-app confirmation layer");
  assert.match(documentMarkup, /<div class="sr-only" id="filter-announcer" role="status" aria-live="polite" aria-atomic="true"><\/div>/u, "dynamic filter counts need a persistent live region outside replaceable page markup");
  assert.match(shellStyles, /\.world-option\s*\{[\s\S]*?min-height:\s*44px/u, "sidebar workspace controls need a 44px touch target");
  assert.match(shellStyles, /\.topbar-workspace-switch button\s*\{[\s\S]*?min-height:\s*44px/u, "mobile workspace controls need a 44px touch target");
  assert.match(shellStyles, /\.sidebar-scroll-region\s*\{[\s\S]*?min-height:\s*0;[\s\S]*?overflow-y:\s*auto;/u, "the sidebar navigation region must remain scrollable at browser zoom and short viewport heights");
  assert.match(shellStyles, /\.app-shell\.is-sidebar-collapsed\s*\{\s*--sidebar-width:\s*102px;/u, "the collapsed sidebar must use the compact shell width");
  assert.match(shellStyles, /\.poster-rail\s*\{[\s\S]*?grid-auto-columns:\s*clamp\(140px,\s*11vw,\s*176px\)/u, "upcoming poster cards must use a bounded standard width");
  assert.doesNotMatch(shellStyles, /\.poster-rail\s*\{[^}]*grid-auto-columns:\s*minmax\([^}]*1fr/u, "a poster rail must not stretch cards to fill the viewport");
  assert.match(shellStyles, /\[hidden\]\s*\{\s*display:\s*none\s*!important;\s*\}/u, "semantic hidden state must override flex navigation display rules");
  assert.match(shellStyles, /\.media-art-image:not\(\[hidden\]\)\s*\+\s*\.art-fallback-letter/u, "a hidden retrying artwork image must reveal its text fallback");
  assert.match(shellStyles, /:has\(\.hero-art-image:not\(\[hidden\]\)\)/u, "a hidden retrying hero image must reveal its visual fallback");
  for (const route of ["overview", "discover", "library", "requests", "activity", "calendar", "health", "connections"]) {
    assert.equal((documentMarkup.match(new RegExp(`class="[^"]*workspace-media-only[^"]*"[^>]+data-route="${route}"`, "gu")) || []).length, 2, `${route} must appear only in the desktop and mobile Media navigation`);
  }
  assert.equal((documentMarkup.match(/data-route="home"/gu) || []).length, 0, "legacy Media Home must remain a route alias rather than a duplicate navigation entry");
  assert.equal((documentMarkup.match(/data-route="overview"/gu) || []).length, 6, "Media, Infrastructure and Security must expose Overview in desktop and mobile navigation");
  assert.equal((documentMarkup.match(/data-route="overview"[^>]*>[\s\S]*?<span>Overview<\/span>/gu) || []).length, 6, "Overview must use the same visible label in every workspace");
  for (const route of ["overview", "security-incidents", "in-depth"]) {
    assert.equal((documentMarkup.match(new RegExp(`class="[^"]*workspace-security-only[^"]*"[^>]+data-route="${route}"`, "gu")) || []).length, 2, `${route} must appear in the desktop and mobile Security navigation`);
  }
  assert.equal(
    (documentMarkup.match(/workspace-security-only[^>]+data-route="overview"[\s\S]*?workspace-security-only[^>]+data-route="security-incidents"[^>]*>[\s\S]*?<span>Incidents<\/span>[\s\S]*?workspace-security-only[^>]+data-route="in-depth"/gu) || []).length,
    2,
    "Security navigation must list Incidents between Overview and In Depth on desktop and mobile"
  );
  assert.match(
    application,
    /\{ workspace: "security", route: "security-incidents", title: "Security incidents", area: "Security", terms: "detection alerts logins" \}/u,
    "the search index must name the Security Incidents page so it can't be confused with Infrastructure's"
  );
  for (const route of ["overview", "connectors", "proxmox", "workloads", "portainer", "incidents"]) {
    assert.equal((documentMarkup.match(new RegExp(`class="[^"]*workspace-infrastructure-only[^"]*"[^>]+data-route="${route}"`, "gu")) || []).length, 2, `${route} must appear only in the desktop and mobile Infrastructure navigation`);
  }
  for (const retiredRoute of ["environments", "nodes"]) {
    assert.equal((documentMarkup.match(new RegExp(`data-route="${retiredRoute}"`, "gu")) || []).length, 0, `${retiredRoute} must remain a route alias rather than a duplicate navigation entry`);
  }
  assert.equal((documentMarkup.match(/data-route="proxmox"[^>]+data-service-nav="proxmox"/gu) || []).length, 2, "Proxmox navigation must be gated in both desktop and mobile shells");
  assert.equal((documentMarkup.match(/data-route="workloads"[^>]+data-service-nav="proxmox"/gu) || []).length, 2, "Workloads navigation must follow the Proxmox connection gate");
  assert.equal((documentMarkup.match(/data-route="portainer"[^>]+data-service-nav="portainer"/gu) || []).length, 2, "Portainer navigation must use its own connection gate");
  assert.equal((documentMarkup.match(/data-route="connectors"/gu) || []).length, 2, "Connectors must remain available in both Infrastructure navigation surfaces");
  assert.equal((documentMarkup.match(/data-route="system"/gu) || []).length, 2, "the combined Overview must appear in desktop and mobile navigation");
  assert.doesNotMatch(documentMarkup, /data-route="connectors"[^>]+data-service-nav=/u, "Connectors must not require an existing provider connection");
  assert.match(application, /const MEDIA_ROUTE_ALIASES\s*=\s*Object\.freeze\(\{[\s\S]*?home:\s*"overview"/u, "legacy #/home URLs must canonicalize to Media Overview");
  assert.match(application, /function workspaceLandingRoute\(workspace\)\s*\{\s*return workspace === "system" \? "system" : "overview";\s*\}/u, "each workspace must use its canonical Overview route");
  assert.match(application, /const INFRASTRUCTURE_ROUTE_ALIASES\s*=\s*Object\.freeze\(\{[\s\S]*?environments:\s*"proxmox"[\s\S]*?nodes:\s*"proxmox"/u, "legacy Infrastructure URLs must canonicalize to the merged Proxmox route");
  for (const [code, copy] of [
    ["FORBIDDEN", "Authenticated user lacks permission for this capability or environment"],
    ["TLS_PIN_MISMATCH", "Certificate fingerprint does not match"],
    ["TLS_CERTIFICATE_UNTRUSTED", "Certificate is not trusted by the container"],
    ["TLS_CERTIFICATE_INVALID", "Certificate is invalid or expired"],
    ["UPSTREAM_REDIRECT_REJECTED", "API request redirected; configure the final HTTPS URL"],
    ["UPSTREAM_CONTENT_REJECTED", "Service returned HTML or unsupported API content"],
    ["UPSTREAM_RESPONSE_FAILED", "Upstream response ended unexpectedly"],
    ["BROKER_BUSY", "Helmsman request capacity reached"],
    ["TARGET_ADDRESS_CHANGED", "Saved hostname now resolves to an unapproved address"],
    ["PORTAINER_INVENTORY_PARTIAL", "Portainer inventory coverage is partial"]
  ]) {
    assert.match(application, new RegExp(`${code}: "${copy.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}"`, "u"), `${code} needs specific operator-facing evidence`);
  }
  assert.match(application, /function safeMediaFocusKey[\s\S]*?\^m-\[a-z0-9\]/u, "media focus restoration must validate its stable DOM key");
  assert.match(application, /function resolveFocusReference[\s\S]*?element\.dataset\?\.mediaKey === reference\.mediaKey[\s\S]*?element\.dataset\?\.action === reference\.mediaAction/u, "structural media refreshes must restore a focused card by safe key and action");
  assert.match(application, /function confirmControl\(\{ title, message, confirmLabel = "Continue", tone = "default" \}\)[\s\S]*?state\.confirmationResolver[\s\S]*?role="alertdialog"[\s\S]*?aria-modal="true"/u, "control actions must use the dedicated accessible Helmsman confirmation boundary");
  assert.doesNotMatch(application, /globalThis\.confirm/u, "Helmsman must not invoke browser-native confirmation dialogs");
  assert.match(application, /const confirmed = await confirmControl\([\s\S]*?if \(!confirmed \|\| state\.actionMutation\) return [^;]+;[\s\S]*?stillValid = validate\(\) === true/u, "actions must be approved and revalidated before dispatch");
  assert.match(application, /async function runSeasonRequest[\s\S]*?operation: "requestSeasons"[\s\S]*?seasonNumbers: captured\.seasonNumbers[\s\S]*?detailRevision: captured\.detailRevision/u, "season selections must use one fixed, revision-bound media action");
  assert.match(application, /async function loadSeasonDetailsForMedia[\s\S]*?\/api\/v2\/media\/series\/\$\{context\.target\.mediaId\}\/seasons\?targetRevision=/u, "season catalogs must load through the typed same-origin detail endpoint");
  assert.match(shellStyles, /\.drawer-season-option:has\(input:focus-visible\)[\s\S]*?outline:\s*2px solid var\(--accent\)/u, "season choices need an explicit keyboard focus indicator");
  assert.match(application, /async function deleteService\([\s\S]*?runConfirmedDeletion/u, "media connection removal must use the shared in-app confirmation and mutation lock");
  assert.match(application, /async function runConfirmedDeletion[\s\S]*?state\.actionMutation = key;[\s\S]*?await api\(path, \{ method: "DELETE" \}\)/u, "confirmed removals must lock duplicate mutations before dispatch");
  assert.match(application, /async function loadOperations[\s\S]*?error\.status === 401[\s\S]*?await initialize\(\)/u, "background session expiry must close stale authenticated UI through initialization");
  const clearAuthenticatedStateStart = application.indexOf("function clearAuthenticatedState()");
  const clearAuthenticatedStateEnd = application.indexOf("\n}\n\nasync function revokeBrowserSession", clearAuthenticatedStateStart);
  assert.ok(clearAuthenticatedStateStart >= 0 && clearAuthenticatedStateEnd > clearAuthenticatedStateStart, "the authenticated-state reset function must remain inspectable");
  const clearAuthenticatedStateSource = application.slice(clearAuthenticatedStateStart, clearAuthenticatedStateEnd);
  assert.match(clearAuthenticatedStateSource, /state\.status\s*=\s*\{[\s\S]*?csrfToken:\s*null/u, "clearing authenticated state must remove the status CSRF token");
  assert.match(clearAuthenticatedStateSource, /authentication:[\s\S]*?ownerName:\s*null/u, "clearing authenticated state must remove the private owner name");
  assert.match(clearAuthenticatedStateSource, /state\.csrfToken\s*=\s*""/u, "clearing authenticated state must also remove the request CSRF token");
  assert.match(operationsStyles, /@media \(max-width: 1450px\) \{[\s\S]*?\.portainer-container-row \{[^}]*grid-template-areas:/u, "Portainer controls must switch to the compact row layout before a laptop-width sidebar can clip them");
  assert.match(application, /await refreshOperations\(\{ afterCurrent: true \}\)/u, "every dispatched control attempt must wait for a post-action inventory refresh");
  assert.match(application, /\["ACTION_OUTCOME_UNKNOWN", "NETWORK_ERROR", "INVALID_RESPONSE"\]\.includes\(error\?\.code\)[\s\S]*?error\?\.status === 0/u, "lost or malformed action responses must retain the refresh lock until fresh evidence arrives");
  assert.match(application, /if \(state\.operationsRefreshPromise\) return state\.operationsRefreshPromise;/u, "background snapshot polling must not race an action refresh");
  assert.match(application, /const requestGeneration = \+\+state\.operationsRequestGeneration;[\s\S]*?if \(requestGeneration !== state\.operationsRequestGeneration\) return false;/u, "late snapshot responses must not overwrite newer post-action evidence");
  assert.match(application, /api\("\/api\/v2\/auth\/jellyfin\/login"/u, "the unauthenticated gate must use the Jellyfin login route");
  assert.match(application, /api\("\/api\/v2\/auth\/jellyfin\/enroll"/u, "Settings must use the authenticated Jellyfin enrollment route");
  assert.match(application, /legacyAccessKeyAvailable[\s\S]*?api\("\/api\/v2\/access\/login"/u, "legacy key login must remain a migration-only path");
  assert.doesNotMatch(application, /api\("\/api\/v2\/access\/rotate"|accessKeyReveal/u, "the browser UI must not reveal or rotate universal access keys");
  assert.doesNotMatch(application, /\/api\/v2\/session\/(?:invite|pair)/u, "the retired browser-invite routes must not remain reachable from the runtime");
  assert.doesNotMatch(application, /(?:localStorage|sessionStorage)\?\.setItem\([^\n]*(?:accessKey|password)/iu, "browser authentication secrets must not be persisted in web storage");
  assert.match(application, /contains\("media-art-image"\)[\s\S]*?contains\("hero-art-image"\)/u, "failed poster and hero artwork must both reveal their CSS fallback");
}

async function sidebarPersistenceContract() {
  const snapshot = minimalOperationsSnapshot();
  const environment = installFakeBrowser(({ path }) => {
    if (path === "/api/v2/status") return jsonResponse({
      setupRequired: false,
      authenticated: true,
      csrfToken: "sidebar-csrf",
      session: { name: "Sidebar Browser" }
    });
    if (path === "/api/v2/config") return jsonResponse({
      policy: { allowedCidrs: [], allowPublicHttps: false },
      services: [],
      infrastructureEnvironments: [],
      infrastructureTargets: [],
      infrastructureServices: []
    });
    if (path === "/api/v2/operations/snapshot") return jsonResponse(snapshot);
    if (path === "/api/v2/sessions") return jsonResponse({ currentSessionId: "", sessions: [] });
    return jsonResponse({ code: "NOT_FOUND", message: "Unexpected test route." }, 404);
  }, "sidebar-persistence");
  environment.localStorageValues.set("helmsman.sidebarCollapsed", "true");

  await importShell(environment);
  await waitFor(() => environment.main.innerHTML.includes("operations-page"), "persisted collapsed sidebar startup");
  assert.equal(environment.elements.get("#app").classList.contains("is-sidebar-collapsed"), true, "a saved collapsed preference must survive application startup");
  assert.equal(environment.sidebarToggle.attributes.get("aria-expanded"), "false");
  assert.equal(environment.sidebarToggle.attributes.get("aria-label"), "Expand sidebar");
  assert.equal(environment.sidebarToggle.attributes.get("title"), "Expand sidebar");
}

async function mediaArtworkLoadingContract() {
  const artworkUrl = (index) => `/api/v2/media/artwork/${index.toString(16).padStart(32, "0")}`;
  const mediaItem = (index, title = `Media title ${index}`) => ({
    id: `movie:tmdb:${index}`,
    title,
    mediaType: "movie",
    year: "2026",
    artworkUrl: artworkUrl(index),
    progress: 12,
    available: true
  });
  const cards = Array.from({ length: 6 }, (_value, index) => mediaItem(index + 2));
  const snapshot = {
    version: 1,
    generatedAt: "2026-09-13T12:00:00.000Z",
    overall: { state: "healthy", headline: "Ready", summary: "Ready." },
    services: [],
    pipeline: { state: "healthy", stages: [] },
    incidents: { open: [], recent: [] },
    workload: {},
    events: [],
    media: {
      schema: 1,
      generatedAt: "2026-09-13T12:00:00.000Z",
      records: cards,
      home: {
        nowPlaying: [mediaItem(1, "Featured title")],
        continueWatching: cards,
        recentlyAdded: [],
        pendingRequests: [],
        activeDownloads: [],
        blockedImports: [],
        upcoming: [],
        missing: [],
        subtitleBacklog: []
      },
      library: cards,
      discover: cards,
      requests: [],
      activity: [],
      calendar: [],
      subtitleBacklog: [],
      metrics: { libraryTotal: cards.length }
    }
  };
  const environment = installFakeBrowser(({ path }) => {
    if (path === "/api/v2/status") {
      return jsonResponse({
        setupRequired: false,
        authenticated: true,
        csrfToken: "media-artwork-csrf",
        session: { name: "Artwork Browser" },
        storage: { credentialsEncrypted: true, externalKey: false }
      });
    }
    if (path === "/api/v2/config") return jsonResponse({ policy: { allowedCidrs: [] }, services: [] });
    if (path === "/api/v2/operations/snapshot") return jsonResponse(clone(snapshot));
    if (path === "/api/v2/sessions") return jsonResponse({ currentSessionId: "", sessions: [] });
    return jsonResponse({ code: "NOT_FOUND", message: "Unexpected test route." }, 404);
  }, "media-artwork-loading");

  environment.location.hash = "#/home";
  await importShell(environment);
  await waitFor(() => environment.main.innerHTML.includes("media-home-page"), "media artwork overview");
  assert.equal(environment.location.hash, "#/overview", "legacy #/home must redirect to the canonical Media Overview route");

  const hero = environment.main.innerHTML.match(/<img class="hero-art-image"[^>]+>/u)?.[0] || "";
  assert.match(hero, /width="342" height="513"/u, "hero artwork must publish its intrinsic poster dimensions");
  assert.match(hero, /loading="eager" fetchpriority="high"/u, "the visible hero artwork must load eagerly at high priority");
  assert.match(hero, new RegExp(`data-artwork-src="${artworkUrl(2)}"`, "u"), "the Overview lead must come from the first Continue Watching item");
  const continueWatchingLead = environment.main.innerHTML.match(/<section class="cinema-hero[^>]+data-home-slot="continue-watching"[\s\S]*?<\/section>/u)?.[0] || "";
  assert.match(continueWatchingLead, /<h2>Continue watching<\/h2>[\s\S]*?<h3>Media title 2<\/h3>/u, "Continue Watching must own the lead card when resume data exists");
  assert.match(continueWatchingLead, /href="#icon-eye"[\s\S]*?View details/u, "the non-playback Continue Watching action must use a details icon");
  assert.doesNotMatch(continueWatchingLead, /href="#icon-play"/u, "View details must not imply that Helmsman can resume playback");
  assert.doesNotMatch(continueWatchingLead, /Featured title/u, "Now Playing must not replace the Continue Watching lead");
  assert.doesNotMatch(environment.main.innerHTML, /Now playing|Featured title/u, "Overview must omit the former Now Playing rail");
  assert.doesNotMatch(environment.main.innerHTML, /media-home-search|media-home-metrics/u, "Overview must not restore the former search and KPI strips");
  assert.match(environment.main.innerHTML, /<h2[^>]*>More to continue<\/h2>/u, "additional resume items must remain available below the lead card");
  assert.equal((environment.main.innerHTML.match(/data-home-slot="downloads"/gu) || []).length, 1, "Downloads and imports must render exactly once beside Continue Watching");
  assert.doesNotMatch(environment.main.innerHTML, /data-home-promoted="true"/u, "Downloads must not be promoted while Continue Watching has data");

  const homePosters = [...environment.main.innerHTML.matchAll(/<img class="media-art-image"[^>]+>/gu)].map(([markup]) => markup);
  assert.equal(homePosters.length, cards.length - 1, "the remaining resume items must render without duplicating the lead poster");
  const homePosterBySource = new Map(homePosters.map((markup) => [markup.match(/data-artwork-src="([^"]+)"/u)?.[1] || "", markup]));
  assert.equal(homePosterBySource.has(artworkUrl(2)), false, "the Continue Watching lead must not be duplicated in the poster rails");
  for (const index of [3, 4, 5, 6, 7]) {
    const poster = homePosterBySource.get(artworkUrl(index)) || "";
    assert.match(poster, /width="342" height="513"/u);
    assert.match(poster, /loading="eager" fetchpriority="high"/u, "the bounded continuation rail should promote its visible artwork");
  }

  environment.location.hash = "#/library";
  globalThis.scrollY = 812;
  environment.document.documentElement.scrollTop = 812;
  environment.document.body.scrollTop = 812;
  await environment.dispatchWindow("hashchange", { type: "hashchange" });
  assert.equal(globalThis.scrollY, 0, "route navigation must reset the document to the top");
  assert.equal(environment.document.documentElement.scrollTop, 0);
  assert.equal(environment.document.body.scrollTop, 0);
  assert.deepEqual(environment.scrollCalls.at(-1), { top: 0, left: 0, behavior: "instant" });
  const libraryPosters = [...environment.main.innerHTML.matchAll(/<img class="media-art-image"[^>]+>/gu)].map(([markup]) => markup);
  assert.equal(libraryPosters.length, cards.length);
  assert.ok(libraryPosters.slice(0, 4).every((markup) => /loading="eager" fetchpriority="high"/u.test(markup)));
  assert.ok(libraryPosters.slice(4).every((markup) => /loading="lazy" fetchpriority="low"/u.test(markup)));

  const writesBeforePoll = environment.main.markupWrites;
  const markupBeforePoll = environment.main.innerHTML;
  const snapshotsBeforePoll = environment.requestLog.filter(({ path }) => path === "/api/v2/operations/snapshot").length;
  snapshot.media.library[0].progress = 48;
  await environment.intervalCallbacks.at(-1)();
  await waitFor(
    () => environment.requestLog.filter(({ path }) => path === "/api/v2/operations/snapshot").length === snapshotsBeforePoll + 1,
    "media artwork stability poll"
  );
  assert.equal(environment.main.markupWrites, writesBeforePoll, "volatile media progress must not reconstruct artwork elements");
  assert.equal(environment.main.innerHTML, markupBeforePoll, "stable artwork URLs must survive polling without being reset");

  const failedImage = new FakeElement({ id: "transient-artwork" });
  failedImage.classList.add("media-art-image");
  failedImage.dataset.artworkSrc = artworkUrl(2);
  failedImage.setAttribute("src", artworkUrl(2));
  await environment.dispatchDocument("error", { target: failedImage });
  assert.equal(failedImage.isConnected, true, "a first image failure must keep the element available for a bounded retry");
  assert.equal(failedImage.dataset.artworkRetryCount, "1");
  assert.equal(failedImage.attributes.get("src"), artworkUrl(2), "the retry must reuse the stable URL without a query cache-buster");
  assert.equal(failedImage.hidden, false);

  await environment.dispatchDocument("error", { target: failedImage });
  assert.equal(failedImage.isConnected, true, "a second transient failure receives the final bounded retry");
  assert.equal(failedImage.dataset.artworkRetryCount, "2");
  assert.equal(failedImage.attributes.get("src"), artworkUrl(2));

  await environment.dispatchDocument("error", { target: failedImage });
  assert.equal(failedImage.isConnected, false, "a third failure must reveal the fallback without entering a retry loop");
}

async function mediaSemanticsContract() {
  const today = new Date().toISOString();
  const seerrRevision = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const radarrRevision = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const snapshot = {
    version: 1,
    generatedAt: today,
    overall: { state: "healthy", headline: "Ready", summary: "Ready." },
    services: [
      {
        id: "seerr",
        targetRevision: seerrRevision,
        state: "healthy",
        connectionState: "connected",
        checkedAt: today,
        capabilities: [{ id: "requests", label: "Requests", state: "healthy", ok: true }]
      },
      {
        id: "radarr",
        targetRevision: radarrRevision,
        state: "limited",
        connectionState: "connected",
        checkedAt: today,
        capabilities: [{ id: "health", label: "Application health", state: "limited", ok: false }]
      }
    ],
    pipeline: { state: "healthy", stages: [] },
    incidents: { open: [], recent: [] },
    workload: {},
    events: [],
    media: {
      schema: 1,
      generatedAt: today,
      records: [
        {
          id: "movie:tmdb:1108427",
          title: "Moana",
          mediaType: "movie",
          year: "2026",
          providerIds: { tmdb: "1108427" },
          requested: true,
          monitored: true,
          available: false,
          actionTargets: [{ service: "radarr", resourceId: 42 }],
          lifecycle: { stage: "monitored" }
        },
        {
          id: "movie:tmdb:999",
          title: "The Runner",
          mediaType: "movie",
          year: "2026",
          providerIds: { tmdb: "999" },
          requested: false,
          monitored: false,
          available: false,
          lifecycle: { stage: "unknown" }
        },
        {
          id: "series:tvdb:500",
          title: "VisionQuest",
          mediaType: "series",
          year: "2026",
          providerIds: { tvdb: "500" },
          monitored: true,
          imported: true,
          available: true,
          lifecycle: { stage: "available" }
        }
      ],
      home: {
        nowPlaying: [{
          id: "jellyfin-session:now-playing-only",
          title: "Now Playing Only",
          mediaType: "movie",
          year: "2026",
          progress: 22,
          available: true,
          lifecycle: { stage: "available" }
        }],
        continueWatching: [],
        recentlyAdded: [],
        pendingRequests: [],
        activeDownloads: [],
        blockedImports: [{
          id: "radarr:501",
          service: "radarr",
          title: "Blocked Import",
          mediaType: "movie",
          state: "blocked",
          error: "Invalid video file, unsupported extension.",
          queueActionTarget: { service: "radarr", queueId: 501 },
          lifecycle: { stage: "downloading" }
        }],
        upcoming: [{
          id: "radarr:movie:future",
          title: "Future Signal",
          mediaType: "movie",
          year: "2027",
          monitored: true,
          available: false,
          state: "upcoming",
          releaseAt: today,
          lifecycle: { stage: "monitored" },
          artworkUrl: "/api/v2/media/artwork/0123456789abcdef0123456789abcdef"
        }],
        missing: [],
        subtitleBacklog: []
      },
      library: [],
      discover: [
        {
          id: "seerr-discover:1108427",
          mediaId: "movie:tmdb:1108427",
          title: "Movie 1108427",
          mediaType: "movie",
          year: "2026",
          providerIds: { tmdb: "1108427" },
          state: "processing",
          mediaStatus: "processing"
        },
        {
          id: "seerr-discover:999",
          mediaId: "movie:tmdb:999",
          title: "The Runner",
          mediaType: "movie",
          year: "2026",
          providerIds: { tmdb: "999" },
          state: "not_requested",
          mediaStatus: "unknown"
        }
      ],
      requests: [
        {
          id: "seerr-request:100",
          requestId: 100,
          mediaId: "movie:tmdb:1108427",
          title: "Moana",
          mediaType: "movie",
          requested: true,
          requestedSeasons: [],
          requestStatus: "completed",
          mediaStatus: "available",
          requestCompleted: true,
          requestFulfilled: true,
          available: false,
          lifecycle: { stage: "requested" },
          requestedAt: today
        },
        {
          id: "seerr-request:101",
          requestId: 101,
          mediaId: "series:tvdb:500",
          title: "VisionQuest",
          mediaType: "series",
          requested: true,
          requestedSeasons: [2],
          requestScope: "seasons",
          requestStatus: "approved",
          mediaStatus: "processing",
          requestFulfilled: false,
          available: false,
          requestedAt: today
        },
        {
          id: "seerr-request:102",
          requestId: 102,
          mediaId: "series:tvdb:500",
          title: "VisionQuest",
          mediaType: "series",
          requested: true,
          requestedSeasons: [3],
          requestScope: "seasons",
          requestStatus: "pending",
          mediaStatus: "partially_available",
          requestFulfilled: false,
          available: false,
          requestedAt: today
        },
        {
          id: "seerr-request:103",
          requestId: 103,
          title: "Processing Signal",
          mediaType: "movie",
          requested: true,
          requestedSeasons: [],
          requestStatus: "approved",
          mediaStatus: "processing",
          requestFulfilled: false,
          available: false,
          requestedAt: today
        },
        {
          id: "seerr-request:104",
          requestId: 104,
          title: "Partial Signal",
          mediaType: "series",
          requested: true,
          requestedSeasons: [1, 2],
          requestScope: "seasons",
          seasonStatuses: [
            { seasonNumber: 1, status: "available" },
            { seasonNumber: 2, status: "partially_available" }
          ],
          requestStatus: "approved",
          mediaStatus: "partially_available",
          requestFulfilled: false,
          partiallyAvailable: true,
          available: false,
          requestedAt: today
        },
        {
          id: "seerr-request:105",
          requestId: 105,
          title: "Removed Signal",
          mediaType: "movie",
          requested: true,
          requestedSeasons: [],
          requestStatus: "completed",
          mediaStatus: "deleted",
          requestCompleted: true,
          requestFulfilled: false,
          available: false,
          requestedAt: today
        },
        {
          id: "seerr-request:106",
          requestId: 106,
          title: "Failed Signal",
          mediaType: "movie",
          requested: true,
          requestedSeasons: [],
          requestStatus: "failed",
          mediaStatus: "unknown",
          requestFulfilled: false,
          available: false,
          requestedAt: today
        },
        {
          id: "seerr-request:107",
          requestId: 107,
          title: "Blocked Signal",
          mediaType: "movie",
          requested: true,
          requestedSeasons: [],
          requestStatus: "completed",
          mediaStatus: "blocklisted",
          requestCompleted: true,
          requestFulfilled: false,
          available: false,
          requestedAt: today
        },
        {
          id: "seerr-request:108",
          requestId: 108,
          title: "Recovered Signal",
          mediaType: "movie",
          requested: true,
          requestedSeasons: [],
          requestStatus: "failed",
          mediaStatus: "unknown",
          requestFulfilled: false,
          available: true,
          requestedAt: today
        },
        {
          id: "seerr-request:109",
          requestId: 109,
          title: "Available With Error",
          mediaType: "movie",
          requested: true,
          requestedSeasons: [],
          requestStatus: "completed",
          mediaStatus: "available",
          requestFulfilled: true,
          available: true,
          error: "Current import verification failed.",
          requestedAt: today
        }
      ],
      activity: [{
        id: "radarr:501",
        service: "radarr",
        title: "Blocked Import",
        mediaType: "movie",
        state: "blocked",
        error: "Invalid video file, unsupported extension.",
        queueActionTarget: { service: "radarr", queueId: 501 },
        lifecycle: { stage: "downloading" }
      }, {
        id: "sonarr:active-visionquest",
        mediaId: "series:tvdb:500",
        service: "sonarr",
        title: "VisionQuest",
        mediaType: "series",
        state: "downloading",
        progress: 61,
        lifecycle: { stage: "downloading" }
      }, ...[
        ["zero", 0],
        ["negative", -1],
        ["oversized", 2_147_483_648],
        ["fractional", 501.5],
        ["numeric-string", "501"],
        ["path-like", "501?blocklist=false"]
      ].map(([suffix, queueId]) => ({
        id: `radarr:malformed-${suffix}`,
        service: "radarr",
        title: `Malformed queue target ${suffix}`,
        mediaType: "movie",
        state: "blocked",
        error: "This malformed browser-boundary fixture must not expose an action.",
        queueActionTarget: { service: "radarr", queueId },
        lifecycle: { stage: "downloading" }
      }))],
      calendar: [
        {
          id: "sonarr:episode:1",
          title: "Lights Out",
          episodeTitle: "Lights Out",
          mediaType: "episode",
          seasonNumber: 1,
          episodeNumber: 1,
          state: "upcoming",
          monitored: true,
          releaseAt: today,
          lifecycle: { stage: "monitored" }
        },
        {
          id: "radarr:movie:400",
          title: "400",
          mediaType: "movie",
          state: "upcoming",
          monitored: true,
          actionTargets: [{ service: "radarr", resourceId: 400 }],
          releaseAt: today,
          lifecycle: { stage: "monitored" }
        }
      ],
      subtitleBacklog: [],
      metrics: { libraryTotal: 1 }
    }
  };
  const environment = installFakeBrowser(({ path, options }) => {
    const method = String(options.method || "GET").toUpperCase();
    if (path === "/api/v2/status") {
      return jsonResponse({
        setupRequired: false,
        authenticated: true,
        csrfToken: "media-semantics-csrf",
        session: { name: "Media Semantics Browser" },
        storage: { credentialsEncrypted: true, externalKey: false }
      });
    }
    if (path === "/api/v2/config") return jsonResponse({
      policy: { allowedCidrs: [] },
      services: [
        { id: "seerr", configured: true, enabled: true, monitoringEnabled: true, targetRevision: seerrRevision },
        { id: "radarr", configured: true, enabled: true, monitoringEnabled: true, targetRevision: radarrRevision }
      ]
    });
    if (path === "/api/v2/operations/snapshot") return jsonResponse(clone(snapshot));
    if (path === "/api/v2/operations/refresh" && method === "POST") return jsonResponse(clone(snapshot));
    if (path === "/api/v2/actions/media" && method === "POST") return jsonResponse({ ok: true, provider: "media" });
    if (path === "/api/v2/sessions") return jsonResponse({ currentSessionId: "", sessions: [] });
    return jsonResponse({ code: "NOT_FOUND", message: "Unexpected test route." }, 404);
  }, "media-semantics");

  environment.location.hash = "#/discover";
  await importShell(environment);
  await waitFor(() => environment.main.innerHTML.includes("discover-feature"), "Discover semantics page");
  assert.match(environment.main.innerHTML, /<h2>Moana<\/h2>/u, "a matched canonical title must replace a synthetic Movie <id> hero title");
  assert.doesNotMatch(environment.main.innerHTML, /Movie 1108427/u);
  assert.match(environment.main.innerHTML, /The Runner[\s\S]*?Not requested/u, "unrequested discovery results need an explicit request state");
  assert.doesNotMatch(environment.main.innerHTML, />Unknown</u, "Discover must not expose an internal unknown lifecycle");
  assert.doesNotMatch(environment.main.innerHTML, /Moana[\s\S]{0,160}Available/u, "a requested title without Jellyfin proof must not be called available");

  environment.location.hash = "#/requests";
  await environment.dispatchWindow("hashchange", { type: "hashchange" });
  assert.equal((environment.main.innerHTML.match(/<article class="request-row\b/gu) || []).length, 10, "separate movie and season requests must retain distinct request identities");
  const requestRows = [...environment.main.innerHTML.matchAll(/<article class="request-row[\s\S]*?<\/article>/gu)].map((match) => match[0]);
  const requestRow = (title) => requestRows.find((row) => row.includes(`<strong>${title}</strong>`)) || "";
  assert.match(environment.main.innerHTML, /Moana[\s\S]{0,1400}status-pill status-available[^>]*>[\s\S]*?Available/u, "a fulfilled Seerr request must render as available");
  assert.doesNotMatch(environment.main.innerHTML, /Awaiting Jellyfin/u, "Seerr's available status must never be inverted into Awaiting Jellyfin");
  assert.equal((requestRow("Moana").match(/journey-step is-done/gu) || []).length, 5, "the fulfilled request must complete all five lifecycle steps");
  assert.match(environment.main.innerHTML, /Request state[\s\S]*?Request approved/u);
  assert.match(environment.main.innerHTML, /Season 2/u);
  assert.match(environment.main.innerHTML, /Season 3/u);
  assert.match(environment.main.innerHTML, /status-pill status-partial[^>]*>[\s\S]*?Awaiting acquisition/u, "approved acquisition work must not use the approval-pending color or filter state");
  for (const row of requestRows.filter((candidate) => candidate.includes("<strong>VisionQuest</strong>"))) {
    assert.doesNotMatch(row, /status-pill status-available/u, "record-wide series availability must not fulfill either newer season request");
  }
  assert.match(requestRow("VisionQuest"), /data-media-state="in_progress"/u, "an approved request belongs to In progress, not Awaiting approval");
  assert.match(requestRow("VisionQuest"), /Awaiting acquisition/u, "a season request without season availability evidence must use a conservative acquisition label");
  assert.doesNotMatch(requestRow("VisionQuest"), /Processing|Partially acquired/u, "a season request must not inherit title-wide processing or partial state");
  const pendingRow = requestRows.find((row) => /Season 3/u.test(row)) || "";
  assert.match(pendingRow, /data-media-state="pending"[\s\S]*?Awaiting approval/u, "only a Seerr pending request belongs to Awaiting approval");
  assert.doesNotMatch(pendingRow, /Partially acquired/u, "approval-pending season requests must not inherit title-wide partial state");
  assert.match(requestRow("Processing Signal"), /data-media-state="in_progress"[\s\S]*?Processing/u);
  assert.match(requestRow("Partial Signal"), /data-media-state="in_progress"[\s\S]*?Partially acquired/u);
  assert.match(requestRow("Removed Signal"), /data-media-state="closed"[\s\S]*?Removed/u);
  assert.match(requestRow("Blocked Signal"), /data-media-state="closed"[\s\S]*?Blocklisted in Seerr/u);
  assert.match(requestRow("Failed Signal"), /data-media-state="attention"[\s\S]*?Needs attention/u);
  assert.match(requestRow("Recovered Signal"), /data-media-state="available"[\s\S]*?Available/u, "confirmed availability supersedes a historical failed request state");
  assert.match(requestRow("Available With Error"), /data-media-state="attention"[\s\S]*?Needs attention/u, "a concrete current error supersedes availability in both filtering and labeling");
  for (const row of requestRows.filter((candidate) => candidate.includes('data-media-state="pending"'))) {
    assert.doesNotMatch(
      row,
      /Processing|Partially acquired|Removed|Blocklisted in Seerr|Needs attention/u,
      "non-pending workflow and history states must never leak into the Awaiting approval bucket"
    );
  }
  const filterRows = requestRows.map((row, index) => {
    const element = new FakeElement({ id: `request-filter-row-${index}` });
    element.dataset.mediaState = /data-media-state="([^"]+)"/u.exec(row)?.[1] || "";
    element.dataset.mediaTitle = row.toLowerCase();
    return element;
  });
  const requestCount = new FakeElement({ id: "request-filter-count" });
  const expectedFilterCounts = { all: 10, pending: 1, in_progress: 3, available: 2, attention: 2, closed: 2 };
  const requestFilters = Object.keys(expectedFilterCounts).map((value) => {
    const filter = new FakeElement({ id: `request-filter-${value}` });
    filter.dataset.action = "media-filter";
    filter.dataset.mediaFilterName = "requests";
    filter.dataset.mediaFilterValue = value;
    filter.closest = (selector) => selector === "[data-action]" ? filter : null;
    return filter;
  });
  environment.main.registerSelector("[data-media-filter-item]", ...filterRows);
  environment.main.registerSelector("[data-media-result-count]", requestCount);
  environment.main.registerSelector("[data-media-filter-name='requests']", ...requestFilters);
  for (const filter of requestFilters) {
    await environment.dispatchDocument("click", { target: filter });
    const expected = expectedFilterCounts[filter.dataset.mediaFilterValue];
    assert.equal(filterRows.filter((row) => !row.hidden).length, expected, `${filter.dataset.mediaFilterValue} request filter count`);
    assert.equal(requestCount.textContent, `${expected} ${expected === 1 ? "request" : "requests"}`);
    assert.equal(filter.classList.contains("is-active"), true);
    assert.equal(filter.attributes.get("aria-pressed"), "true");
    for (const other of requestFilters.filter((candidate) => candidate !== filter)) {
      assert.equal(other.classList.contains("is-active"), false);
      assert.equal(other.attributes.get("aria-pressed"), "false");
    }
  }
  const pendingFilter = requestFilters.find(({ dataset }) => dataset.mediaFilterValue === "pending");
  await environment.dispatchDocument("click", { target: pendingFilter });
  assert.equal(filterRows.find((row) => !row.hidden)?.dataset.mediaState, "pending", "Awaiting approval exposes only the true Seerr pending request");

  const drawer = environment.elements.get("#drawer-layer");
  const openRequest = async (requestId) => {
    const opener = new FakeElement({ id: `open-request-${requestId}` });
    opener.dataset.action = "open-media-detail";
    opener.dataset.mediaId = `request:${requestId}`;
    opener.closest = (selector) => selector === "[data-action]" ? opener : null;
    await environment.dispatchDocument("click", { target: opener });
    return drawer.innerHTML;
  };
  const processingDrawer = await openRequest(103);
  assert.match(processingDrawer, /<li class="is-done">[\s\S]*?<strong>Requested<\/strong>/u);
  assert.match(processingDrawer, /<li class="is-current">[\s\S]*?<strong>Monitored<\/strong><small>Processing<\/small>/u, "request details must retain the processing journey stage");
  const partialDrawer = await openRequest(104);
  assert.match(partialDrawer, /<li class="is-current">[\s\S]*?<strong>Imported<\/strong><small>Partially acquired<\/small>/u, "partial acquisition must not jump back to Requested in details");
  const scopedDrawer = await openRequest(101);
  assert.match(scopedDrawer, /<li class="is-current">[\s\S]*?<strong>Requested<\/strong><small>Awaiting acquisition<\/small>/u, "title-wide processing must not advance a season-scoped request journey");
  const failedDrawer = await openRequest(106);
  assert.match(failedDrawer, /<li class="has-issue">[\s\S]*?<strong>Requested<\/strong><small>Needs attention<\/small>/u, "a failed request needs an issue marker even without a free-text error");
  assert.match(failedDrawer, /data-action="run-media-control"[^>]+data-control-operation="retryRequest"/u);
  const retryRequest = new FakeElement({ id: "retry-failed-request" });
  retryRequest.dataset.action = "run-media-control";
  retryRequest.dataset.mediaId = "request:106";
  retryRequest.dataset.controlService = "seerr";
  retryRequest.dataset.controlOperation = "retryRequest";
  retryRequest.dataset.controlResourceId = "106";
  retryRequest.dataset.controlKey = "media:seerr:retryRequest:106";
  retryRequest.closest = (selector) => selector === "[data-action]" ? retryRequest : null;
  const refreshesBeforeRetry = environment.requestLog.filter(({ path }) => path === "/api/v2/operations/refresh").length;
  environment.document.activeElement = retryRequest;
  const cancelledRetry = environment.dispatchDocument("click", { target: retryRequest });
  await waitFor(() => environment.confirmationLayer.classList.contains("is-open"), "media action confirmation");
  assert.match(environment.confirmationLayer.innerHTML, /role="alertdialog"[^>]+aria-modal="true"/u);
  assert.match(environment.confirmationLayer.innerHTML, /Retry the failed Seerr request for Failed Signal/u);
  assert.equal(environment.elements.get("#drawer-layer").inert, true, "the underlying media drawer must be inert during confirmation");
  assert.equal(environment.requestLog.some(({ path }) => path === "/api/v2/actions/media"), false, "an action must not dispatch before approval");
  await environment.dispatchDocument("click", { target: environment.confirmationCancel });
  await cancelledRetry;
  assert.equal(environment.requestLog.some(({ path }) => path === "/api/v2/actions/media"), false, "cancelling an in-app confirmation must not dispatch the action");
  assert.equal(environment.elements.get("#drawer-layer").classList.contains("is-open"), true, "cancelling must preserve the underlying media drawer");
  assert.equal(environment.elements.get("#drawer-layer").inert, false);
  assert.equal(environment.document.activeElement, retryRequest, "cancelling must restore focus to the originating control");

  const approvedRetry = environment.dispatchDocument("click", { target: retryRequest });
  await waitFor(() => environment.confirmationLayer.classList.contains("is-open"), "approved media action confirmation");
  await environment.dispatchDocument("click", { target: environment.confirmationApprove });
  await approvedRetry;
  const retryCall = environment.requestLog.find(({ path, options }) => (
    path === "/api/v2/actions/media" && JSON.parse(options.body).operation === "retryRequest"
  ));
  assert.deepEqual(JSON.parse(retryCall.options.body), {
    serviceId: "seerr",
    operation: "retryRequest",
    resourceId: 106,
    targetRevision: seerrRevision
  }, "media resource IDs must be sent as JSON numbers");
  assert.equal(retryCall.options.headers.get("X-Helmsman-CSRF"), "media-semantics-csrf");
  assert.equal(
    environment.requestLog.filter(({ path }) => path === "/api/v2/operations/refresh").length,
    refreshesBeforeRetry + 1,
    "a media control attempt must refresh current evidence before unlocking actions"
  );
  const drawerCloser = new FakeElement({ id: "close-request-drawer" });
  drawerCloser.dataset.action = "close-media-drawer";
  drawerCloser.closest = (selector) => selector === "[data-action]" ? drawerCloser : null;
  await environment.dispatchDocument("click", { target: drawerCloser });

  environment.location.hash = "#/activity";
  await environment.dispatchWindow("hashchange", { type: "hashchange" });
  const openBlockedImport = new FakeElement({ id: "open-blocked-import" });
  openBlockedImport.dataset.action = "open-media-detail";
  openBlockedImport.dataset.mediaId = "radarr:501";
  openBlockedImport.closest = (selector) => selector === "[data-action]" ? openBlockedImport : null;
  await environment.dispatchDocument("click", { target: openBlockedImport });
  assert.match(drawer.innerHTML, /data-action="run-media-control"[^>]+data-control-operation="blocklistAndSearch"[^>]+data-control-queue-id="501"/u, "a current blocked Arr queue row must expose its bounded recovery control");
  assert.match(drawer.innerHTML, /button--danger[^>]*>[\s\S]*?Block release &amp; search again/u, "blocked queue recovery must be styled as destructive");
  const blockAndSearch = new FakeElement({ id: "block-and-search" });
  blockAndSearch.dataset.action = "run-media-control";
  blockAndSearch.dataset.mediaId = "radarr:501";
  blockAndSearch.dataset.controlService = "radarr";
  blockAndSearch.dataset.controlOperation = "blocklistAndSearch";
  blockAndSearch.dataset.controlQueueId = "501";
  blockAndSearch.dataset.controlKey = "media:radarr:blocklistAndSearch:501";
  blockAndSearch.closest = (selector) => selector === "[data-action]" ? blockAndSearch : null;
  const queueCallsBefore = environment.requestLog.filter(({ path, options }) => (
    path === "/api/v2/actions/media" && JSON.parse(options.body).operation === "blocklistAndSearch"
  )).length;
  environment.document.activeElement = blockAndSearch;
  const cancelledQueueRecovery = environment.dispatchDocument("click", { target: blockAndSearch });
  await waitFor(() => environment.confirmationLayer.classList.contains("is-open"), "blocked queue recovery confirmation");
  assert.match(environment.confirmationLayer.innerHTML, /control-confirm-modal is-danger/u, "blocked queue recovery needs a danger confirmation");
  assert.match(environment.confirmationLayer.innerHTML, /Remove Blocked Import and its downloaded data from the download client/u);
  await environment.dispatchDocument("click", { target: environment.confirmationCancel });
  await cancelledQueueRecovery;
  assert.equal(environment.requestLog.filter(({ path, options }) => (
    path === "/api/v2/actions/media" && JSON.parse(options.body).operation === "blocklistAndSearch"
  )).length, queueCallsBefore, "cancelling must not mutate an Arr queue");
  assert.equal(environment.document.activeElement, blockAndSearch, "cancelling blocked queue recovery must restore focus");

  const approvedQueueRecovery = environment.dispatchDocument("click", { target: blockAndSearch });
  await waitFor(() => environment.confirmationLayer.classList.contains("is-open"), "approved blocked queue recovery confirmation");
  await environment.dispatchDocument("click", { target: environment.confirmationApprove });
  await approvedQueueRecovery;
  const queueCall = environment.requestLog.find(({ path, options }) => (
    path === "/api/v2/actions/media" && JSON.parse(options.body).operation === "blocklistAndSearch"
  ));
  assert.deepEqual(JSON.parse(queueCall.options.body), {
    serviceId: "radarr",
    operation: "blocklistAndSearch",
    queueId: 501,
    targetRevision: radarrRevision
  }, "blocked queue recovery must send only its typed queue target and current revision");
  await environment.dispatchDocument("click", { target: drawerCloser });

  for (const suffix of ["zero", "negative", "oversized", "fractional", "numeric-string", "path-like"]) {
    const malformedQueueItem = new FakeElement({ id: `open-malformed-queue-${suffix}` });
    malformedQueueItem.dataset.action = "open-media-detail";
    malformedQueueItem.dataset.mediaId = `radarr:malformed-${suffix}`;
    malformedQueueItem.closest = (selector) => selector === "[data-action]" ? malformedQueueItem : null;
    await environment.dispatchDocument("click", { target: malformedQueueItem });
    assert.doesNotMatch(
      drawer.innerHTML,
      /data-control-operation="blocklistAndSearch"/u,
      `a malformed ${suffix} queue ID must fail closed at the browser boundary`
    );
    await environment.dispatchDocument("click", { target: drawerCloser });
  }

  environment.location.hash = "#/calendar";
  await environment.dispatchWindow("hashchange", { type: "hashchange" });
  assert.doesNotMatch(environment.main.innerHTML, /<strong>Lights Out<\/strong><small>Lights Out<\/small>/u, "calendar cards must not repeat a title as their kind");
  assert.match(environment.main.innerHTML, /<strong>Lights Out<\/strong><small>S01E01<\/small><em>Upcoming<\/em>/u);
  assert.match(environment.main.innerHTML, /<strong>400<\/strong><small>Movie<\/small><em>Upcoming<\/em>/u);
  assert.doesNotMatch(environment.main.innerHTML, />Unknown</u, "monitored calendar entries should be called upcoming, not unknown");
  const openSearchTitle = new FakeElement({ id: "open-search-title" });
  openSearchTitle.dataset.action = "open-media-detail";
  openSearchTitle.dataset.mediaId = "radarr:movie:400";
  openSearchTitle.closest = (selector) => selector === "[data-action]" ? openSearchTitle : null;
  await environment.dispatchDocument("click", { target: openSearchTitle });
  assert.match(drawer.innerHTML, /data-action="run-media-control"[^>]+data-control-operation="searchMovie"/u);
  const searchTitle = new FakeElement({ id: "search-title-again" });
  searchTitle.dataset.action = "run-media-control";
  searchTitle.dataset.mediaId = "radarr:movie:400";
  searchTitle.dataset.controlService = "radarr";
  searchTitle.dataset.controlOperation = "searchMovie";
  searchTitle.dataset.controlResourceId = "400";
  searchTitle.dataset.controlKey = "media:radarr:searchMovie:400";
  searchTitle.closest = (selector) => selector === "[data-action]" ? searchTitle : null;
  const pendingSearch = environment.dispatchDocument("click", { target: searchTitle });
  await waitFor(() => environment.confirmationLayer.classList.contains("is-open"), "Radarr search confirmation");
  assert.match(environment.confirmationLayer.innerHTML, /Search Radarr again/u);
  await environment.dispatchDocument("click", { target: environment.confirmationApprove });
  await pendingSearch;
  const searchCall = environment.requestLog.find(({ path, options }) => (
    path === "/api/v2/actions/media" && JSON.parse(options.body).operation === "searchMovie"
  ));
  assert.deepEqual(JSON.parse(searchCall.options.body), {
    serviceId: "radarr",
    operation: "searchMovie",
    resourceId: 400,
    targetRevision: radarrRevision
  });
  await environment.dispatchDocument("click", { target: drawerCloser });

  environment.location.hash = "#/home";
  await environment.dispatchWindow("hashchange", { type: "hashchange" });
  assert.equal(environment.location.hash, "#/overview", "legacy #/home navigation must redirect to canonical Media Overview");
  assert.match(environment.main.innerHTML, /class="media-home-bento has-promoted-downloads"/u, "an empty Continue Watching collection must select the promoted-downloads bento layout");
  assert.doesNotMatch(environment.main.innerHTML, /data-home-slot="continue-watching"/u, "Now Playing must never masquerade as Continue Watching");
  assert.doesNotMatch(environment.main.innerHTML, /Now playing|Now Playing Only/u, "Media Overview must omit the former Now Playing section");
  assert.equal((environment.main.innerHTML.match(/data-home-slot="downloads"/gu) || []).length, 1, "promoting Downloads must not duplicate the card");
  assert.match(environment.main.innerHTML, /data-home-slot="downloads" data-home-promoted="true"/u, "Downloads and imports must explicitly mark the Continue Watching fallback slot");
  assert.ok(
    environment.main.innerHTML.indexOf('data-home-slot="downloads"') < environment.main.innerHTML.indexOf('data-home-slot="service-health"'),
    "promoted Downloads and imports must occupy the bento lead position"
  );
  assert.match(environment.main.innerHTML, /data-home-slot="downloads"[\s\S]*?<strong>Blocked Import<\/strong>/u, "the promoted Downloads card must retain current blocked-import data");
  assert.match(environment.main.innerHTML, /data-home-slot="service-health"/u);
  assert.match(environment.main.innerHTML, /media-overview-service-columns[\s\S]*?<span>Connection<\/span><span>Service health<\/span>/u);
  assert.match(environment.main.innerHTML, /aria-label="Seerr connection health: Connected"/u);
  assert.match(environment.main.innerHTML, /aria-label="Seerr service health: Healthy"/u);
  assert.match(environment.main.innerHTML, /aria-label="Radarr connection health: Connected"/u);
  assert.match(environment.main.innerHTML, /aria-label="Radarr service health: Limited"/u, "a reachable service warning must not degrade its connection signal");
  assert.match(environment.main.innerHTML, /data-home-slot="requests-and-warnings"/u);
  assert.doesNotMatch(environment.main.innerHTML, /(?:Media available|Import completed)[\s\S]*?VisionQuest/u, "an active transfer must not inherit a title-wide completion event");
  assert.match(environment.main.innerHTML, /data-home-slot="media-pipeline"/u);
  for (const stage of ["requested", "monitored", "downloading", "imported", "available"]) {
    assert.match(environment.main.innerHTML, new RegExp(`data-overview-lifecycle-id="${stage}"`, "u"), `Overview must retain the ${stage} lifecycle stage`);
  }
  assert.doesNotMatch(environment.main.innerHTML, /Future Signal|Upcoming/u, "Media Overview must omit the former Upcoming rail");
  assert.match(environment.main.innerHTML, /href="#\/requests" aria-label="Open all requests"/u, "Requests & warnings must link to the complete request workflow");
}

async function seriesSeasonControlsContract() {
  const checkedAt = new Date().toISOString();
  const seerrRevision = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  const changedRevision = "ffffffff-ffff-4fff-8fff-ffffffffffff";
  const initialDetailRevision = "a".repeat(64);
  const refreshedDetailRevision = "b".repeat(64);
  const acceptedDetailRevision = "c".repeat(64);
  const mediaId = "episode:tvdb:99000001";
  let actionAccepted = false;
  let rejectStaleDetailOnce = false;
  let rejectWithGatewayOnce = false;
  let currentDetailRevision = initialDetailRevision;
  const snapshot = {
    ...minimalOperationsSnapshot(),
    generatedAt: checkedAt,
    services: [{ id: "seerr", targetRevision: seerrRevision, connectionState: "connected", checkedAt }],
    media: {
      schema: 1,
      generatedAt: checkedAt,
      records: [{
        id: mediaId,
        title: "Example Episode",
        mediaType: "episode",
        year: "2026",
        providerIds: { tvdb: "99000001", imdb: "tt99000001" },
        sources: ["jellyfin"],
        available: true,
        lifecycle: { stage: "available" }
      }],
      home: {
        nowPlaying: [],
        continueWatching: [{
          mediaId,
          title: "Example Episode",
          mediaType: "episode",
          year: "2026",
          providerIds: { tvdb: "99000001", imdb: "tt99000001" },
          sources: ["jellyfin"],
          available: true,
          progress: 42,
          lifecycle: { stage: "available" },
          seasonRequestTarget: { service: "seerr", resourceId: 990001 }
        }],
        recentlyAdded: [], pendingRequests: [], activeDownloads: [], blockedImports: [],
        upcoming: [], missing: [], subtitleBacklog: []
      },
      library: [], discover: [], requests: [], activity: [], calendar: [], subtitleBacklog: [],
      metrics: { libraryTotal: 1 }
    }
  };
  const seasonPayload = () => ({
    tmdbId: 990001,
    targetRevision: seerrRevision,
    detailRevision: currentDetailRevision,
    tvdbMappingPresent: false,
    seasons: [
      { seasonNumber: 0, name: "<Specials>", episodeCount: 3, airDate: "2025-01-01", status: "unknown", requestState: null, requestable: false },
      { seasonNumber: 1, name: "Season 1", episodeCount: 10, airDate: "2025-02-01", status: "available", requestState: "completed", requestable: false },
      { seasonNumber: 2, name: "Season <Two>", episodeCount: 8, airDate: "2026-02-01", status: actionAccepted ? "processing" : "unknown", requestState: actionAccepted ? "approved" : null, requestable: !actionAccepted },
      { seasonNumber: 3, name: "Season 3", episodeCount: 6, airDate: "2026-09-01", status: "partially_available", requestState: null, requestable: false },
      { seasonNumber: 4, name: "Season 4", episodeCount: 12, airDate: null, status: actionAccepted ? "processing" : "deleted", requestState: actionAccepted ? "approved" : "completed", requestable: !actionAccepted }
    ]
  });
  const environment = installFakeBrowser(({ path, options }) => {
    const method = String(options.method || "GET").toUpperCase();
    if (path === "/api/v2/status") return jsonResponse({
      setupRequired: false,
      authenticated: true,
      csrfToken: "season-controls-csrf",
      session: { name: "Season Controls Browser" }
    });
    if (path === "/api/v2/config") return jsonResponse({
      policy: { allowedCidrs: [] },
      services: [{ id: "seerr", configured: true, enabled: true, monitoringEnabled: true, targetRevision: seerrRevision }]
    });
    if (path === "/api/v2/operations/snapshot") return jsonResponse(clone(snapshot));
    if (path === "/api/v2/operations/refresh" && method === "POST") return jsonResponse(clone(snapshot));
    if (path === `/api/v2/media/series/990001/seasons?targetRevision=${seerrRevision}`) return jsonResponse(seasonPayload());
    if (path === "/api/v2/actions/media" && method === "POST") {
      if (rejectStaleDetailOnce) {
        rejectStaleDetailOnce = false;
        currentDetailRevision = refreshedDetailRevision;
        return jsonResponse({ code: "STALE_SEASON_DETAILS", message: "Season details changed." }, 409);
      }
      if (rejectWithGatewayOnce) {
        rejectWithGatewayOnce = false;
        return new Response("Bad Gateway", {
          status: 502,
          headers: { "Content-Type": "text/plain; charset=utf-8" }
        });
      }
      actionAccepted = true;
      currentDetailRevision = acceptedDetailRevision;
      return jsonResponse({ ok: true, provider: "seerr", operation: "requestSeasons", resourceId: 990001 });
    }
    if (path === "/api/v2/sessions") return jsonResponse({ currentSessionId: "", sessions: [] });
    return jsonResponse({ code: "NOT_FOUND", message: "Unexpected test route." }, 404);
  }, "series-season-controls");

  environment.location.hash = "#/home";
  await importShell(environment);
  await waitFor(() => environment.main.innerHTML.includes("Example Episode"), "season-control media home");

  const drawer = environment.elements.get("#drawer-layer");
  const panel = new FakeElement({ id: "season-panel" });
  const drawerTitle = new FakeElement({ id: "media-drawer-title" });
  panel.dataset.mediaId = mediaId;
  drawer.registerSelector("[data-season-panel]", panel);
  drawer.registerSelector("#media-drawer-title", drawerTitle);
  const opener = new FakeElement({ id: "open-parent-series-seasons" });
  opener.dataset.action = "open-media-detail";
  opener.dataset.mediaId = mediaId;
  opener.closest = (selector) => selector === "[data-action]" ? opener : null;
  await environment.dispatchDocument("click", { target: opener });
  await waitFor(
    () => environment.requestLog.some(({ path }) => path === `/api/v2/media/series/990001/seasons?targetRevision=${seerrRevision}`),
    "typed series-season detail request"
  );
  await waitFor(() => panel.innerHTML.includes("Season &lt;Two&gt;"), "sanitized season panel");
  assert.match(drawer.innerHTML, /title-drawer--seasons/u, "an episode with a parent request target must expose the season surface");
  assert.match(panel.innerHTML, /Season &lt;Two&gt;/u, "season names must be escaped");
  assert.match(panel.innerHTML, /TVDB mapping not reported[\s\S]*?anthology-season mapping/u, "unmapped Seerr series must warn about auto-approved Sonarr routing without blocking the request");
  assert.match(panel.innerHTML, /<fieldset class="drawer-season-picker"[^>]+aria-describedby="drawer-season-help-/u, "season instructions must describe the checkbox group");
  assert.doesNotMatch(panel.innerHTML, /<Specials>|Season <Two>/u);
  assert.match(panel.innerHTML, /value="0" data-season-select disabled/u, "Specials must remain visible but disabled");
  assert.match(panel.innerHTML, /Specials[\s\S]*?Season 0 · 3 episodes/u, "a named season must retain its explicit season number");
  assert.match(panel.innerHTML, /Season 1[\s\S]*?Available/u);
  assert.match(panel.innerHTML, /Season &lt;Two&gt;[\s\S]*?Season 2 · 8 episodes[\s\S]*?Available to request/u);
  assert.match(panel.innerHTML, /Season 3[\s\S]*?Partially available/u);
  assert.match(panel.innerHTML, /Season 4[\s\S]*?Removed/u);

  const seasonFour = new FakeElement({ id: "season-four" });
  Object.assign(seasonFour, { value: "4", checked: true, disabled: false });
  seasonFour.dataset.seasonSelect = "";
  const seasonTwo = new FakeElement({ id: "season-two" });
  Object.assign(seasonTwo, { value: "2", checked: true, disabled: false });
  seasonTwo.dataset.seasonSelect = "";
  const duplicateSeasonTwo = new FakeElement({ id: "season-two-duplicate" });
  Object.assign(duplicateSeasonTwo, { value: "2", checked: true, disabled: false });
  duplicateSeasonTwo.dataset.seasonSelect = "";
  const selectionSummary = new FakeElement({ id: "season-selection-summary" });
  const requestButton = new FakeElement({ id: "request-selected-seasons" });
  Object.assign(requestButton.dataset, {
    action: "request-seasons",
    mediaId,
    controlOperation: "requestSeasons",
    controlKey: "media:seerr:requestSeasons:990001"
  });
  requestButton.disabled = true;
  for (const checkbox of [seasonFour, seasonTwo, duplicateSeasonTwo]) {
    checkbox.closest = (selector) => selector === "[data-season-panel]" ? panel : null;
  }
  requestButton.closest = (selector) => selector === "[data-action]"
    ? requestButton
    : selector === "[data-season-panel]" ? panel : null;
  panel.registerSelector("[data-season-select]", seasonFour, seasonTwo, duplicateSeasonTwo);
  panel.registerSelector("[data-season-selection-summary]", selectionSummary);
  panel.registerSelector("[data-action='request-seasons']", requestButton);
  await environment.dispatchDocument("change", { target: seasonTwo });
  assert.equal(selectionSummary.textContent, "2 seasons selected", "duplicate selected values must collapse to two seasons");
  assert.equal(requestButton.disabled, false);

  const cappedSelection = Array.from({ length: 101 }, (_, index) => {
    const input = new FakeElement({ id: `season-cap-${index + 1}` });
    Object.assign(input, { value: String(index + 1), checked: true, disabled: false });
    input.dataset.seasonSelect = "";
    input.closest = (selector) => selector === "[data-season-panel]" ? panel : null;
    return input;
  });
  panel.registerSelector("[data-season-select]", ...cappedSelection);
  await environment.dispatchDocument("change", { target: cappedSelection.at(-1) });
  assert.equal(cappedSelection.at(-1).checked, false, "the 101st selected season must be rejected in place");
  assert.equal(selectionSummary.textContent, "100 seasons selected · limit reached");
  panel.registerSelector("[data-season-select]", seasonFour, seasonTwo, duplicateSeasonTwo);
  await environment.dispatchDocument("change", { target: seasonTwo });

  environment.document.activeElement = requestButton;
  const cancelled = environment.dispatchDocument("click", { target: requestButton });
  await waitFor(() => environment.confirmationLayer.classList.contains("is-open"), "season request confirmation");
  assert.match(
    environment.confirmationLayer.innerHTML,
    /Request Season 2 and Season 4 for the parent series linked to Example Episode \(TMDb 990001\) through Seerr/u,
    "an episode action must identify the parent series and exact TMDb target"
  );
  assert.equal(drawer.inert, true);
  assert.equal(environment.requestLog.some(({ path }) => path === "/api/v2/actions/media"), false);
  const duplicateClick = environment.dispatchDocument("click", { target: requestButton });
  await duplicateClick;
  await environment.dispatchDocument("click", { target: environment.confirmationCancel });
  await cancelled;
  assert.equal(environment.requestLog.some(({ path }) => path === "/api/v2/actions/media"), false, "cancel and repeated click must send no action");
  assert.equal(drawer.classList.contains("is-open"), true);
  assert.equal(drawer.inert, false);
  assert.equal(environment.document.activeElement, requestButton);

  const staleAttempt = environment.dispatchDocument("click", { target: requestButton });
  await waitFor(() => environment.confirmationLayer.classList.contains("is-open"), "stale season confirmation");
  snapshot.services[0].targetRevision = changedRevision;
  await environment.intervalCallbacks.at(-1)();
  await environment.dispatchDocument("click", { target: environment.confirmationApprove });
  await staleAttempt;
  assert.equal(environment.requestLog.some(({ path }) => path === "/api/v2/actions/media"), false, "post-confirmation target changes must block the request");

  snapshot.services[0].targetRevision = seerrRevision;
  await environment.intervalCallbacks.at(-1)();
  rejectStaleDetailOnce = true;
  const staleDetailAttempt = environment.dispatchDocument("click", { target: requestButton });
  await waitFor(() => environment.confirmationLayer.classList.contains("is-open"), "backend-stale season confirmation");
  await environment.dispatchDocument("click", { target: environment.confirmationApprove });
  await staleDetailAttempt;
  let actionCalls = environment.requestLog.filter(({ path }) => path === "/api/v2/actions/media");
  assert.equal(actionCalls.length, 1, "one stale-detail rejection must still send only one bounded action");
  assert.deepEqual(JSON.parse(actionCalls[0].options.body), {
    serviceId: "seerr",
    operation: "requestSeasons",
    resourceId: 990001,
    seasonNumbers: [2, 4],
    targetRevision: seerrRevision,
    detailRevision: initialDetailRevision
  });
  assert.equal(
    environment.requestLog.filter(({ path }) => path === `/api/v2/media/series/990001/seasons?targetRevision=${seerrRevision}`).length,
    2,
    "a stale-detail rejection must invalidate and reload the season catalog"
  );
  assert.ok(
    environment.elements.get("#toast-region").children.some(({ textContent }) => textContent === "Season details changed."),
    "structured JSON mutation errors must preserve their server-provided message"
  );

  rejectWithGatewayOnce = true;
  const gatewayAttempt = environment.dispatchDocument("click", { target: requestButton });
  await waitFor(() => environment.confirmationLayer.classList.contains("is-open"), "gateway-error season confirmation");
  await environment.dispatchDocument("click", { target: environment.confirmationApprove });
  await gatewayAttempt;
  actionCalls = environment.requestLog.filter(({ path }) => path === "/api/v2/actions/media");
  assert.equal(actionCalls.length, 2, "a non-JSON gateway failure must still send exactly one bounded action");
  assert.deepEqual(JSON.parse(actionCalls[1].options.body), {
    serviceId: "seerr",
    operation: "requestSeasons",
    resourceId: 990001,
    seasonNumbers: [2, 4],
    targetRevision: seerrRevision,
    detailRevision: refreshedDetailRevision
  });
  const gatewayToasts = environment.elements.get("#toast-region").children.map(({ textContent }) => textContent);
  assert.ok(
    gatewayToasts.includes("The server or gateway returned HTTP 502 without a Helmsman error message."),
    "a non-JSON 5xx must identify the server or gateway response instead of presenting a generic Helmsman error"
  );
  assert.ok(
    gatewayToasts.includes("The action may have reached the service. Review the refreshed state before trying again."),
    "an HTTP 5xx mutation must stay outcome-unknown even when the general operations refresh succeeds"
  );
  assert.equal(drawer.classList.contains("is-open"), false, "an unknown season-request outcome must close stale drawer controls");
  const callsBeforeLockedRetry = actionCalls.length;
  await environment.dispatchDocument("click", { target: requestButton });
  assert.equal(
    environment.requestLog.filter(({ path }) => path === "/api/v2/actions/media").length,
    callsBeforeLockedRetry,
    "a generic HTTP 5xx outcome must block retries until fresh operations evidence arrives"
  );

  const refreshAfterGateway = new FakeElement({ id: "refresh-after-season-gateway-error" });
  refreshAfterGateway.dataset.action = "refresh-live";
  refreshAfterGateway.closest = (selector) => selector === "[data-action]" ? refreshAfterGateway : null;
  await environment.dispatchDocument("click", { target: refreshAfterGateway });
  await environment.dispatchDocument("click", { target: opener });
  await waitFor(
    () => environment.requestLog.filter(({ path }) => path === `/api/v2/media/series/990001/seasons?targetRevision=${seerrRevision}`).length === 3,
    "season catalog reload after gateway outcome refresh"
  );

  await environment.dispatchDocument("change", { target: seasonFour });
  const approved = environment.dispatchDocument("click", { target: requestButton });
  await waitFor(() => environment.confirmationLayer.classList.contains("is-open"), "approved season confirmation");
  await environment.dispatchDocument("click", { target: environment.confirmationApprove });
  await approved;
  actionCalls = environment.requestLog.filter(({ path }) => path === "/api/v2/actions/media");
  assert.equal(actionCalls.length, 3, "each approved confirmation must produce exactly one action");
  assert.deepEqual(JSON.parse(actionCalls[2].options.body), {
    serviceId: "seerr",
    operation: "requestSeasons",
    resourceId: 990001,
    seasonNumbers: [2, 4],
    targetRevision: seerrRevision,
    detailRevision: refreshedDetailRevision
  });
  assert.equal(actionCalls[2].options.credentials, "same-origin");
  assert.equal(actionCalls[2].options.headers.get("X-Helmsman-CSRF"), "season-controls-csrf");
  assert.equal(environment.requestLog.filter(({ path }) => path === "/api/v2/operations/refresh").length, 4);
  assert.equal(
    environment.requestLog.filter(({ path }) => path === `/api/v2/media/series/990001/seasons?targetRevision=${seerrRevision}`).length,
    4,
    "an accepted action must reload the authoritative season catalog"
  );
  assert.match(panel.innerHTML, /Season &lt;Two&gt;[\s\S]*?Requested/u);
  assert.equal(environment.document.activeElement, drawerTitle, "post-action refresh must focus the drawer heading when the rebuilt season action is disabled");
  assert.deepEqual(environment.browserConfirmCalls, []);

  const directSeriesId = "series:tmdb:990001";
  const directSeriesSnapshot = clone(snapshot);
  directSeriesSnapshot.media.home.continueWatching = [{
    ...directSeriesSnapshot.media.home.continueWatching[0],
    id: directSeriesId,
    mediaId: directSeriesId,
    title: "Orbital House",
    mediaType: "series",
    providerIds: { tmdb: "990001" },
    seasonRequestTarget: { service: "seerr", resourceId: 990001 }
  }];
  let failedCatalogCalls = 0;
  const failedCatalog = installFakeBrowser(({ path }) => {
    if (path === "/api/v2/status") return jsonResponse({
      setupRequired: false,
      authenticated: true,
      csrfToken: "season-error-csrf",
      session: { name: "Season Error Browser" }
    });
    if (path === "/api/v2/config") return jsonResponse({
      policy: { allowedCidrs: [] },
      services: [{ id: "seerr", configured: true, enabled: true, monitoringEnabled: true, targetRevision: seerrRevision }]
    });
    if (path === "/api/v2/operations/snapshot") return jsonResponse(clone(directSeriesSnapshot));
    if (path === `/api/v2/media/series/990001/seasons?targetRevision=${seerrRevision}`) {
      failedCatalogCalls += 1;
      return failedCatalogCalls === 1
        ? jsonResponse({ code: "UPSTREAM_UNAVAILABLE", message: "Unsafe <img src=x onerror=season_error>" }, 502)
        : jsonResponse({
            tmdbId: 990001,
            targetRevision: seerrRevision,
            detailRevision: "d".repeat(64),
            seasons: [{
              seasonNumber: 1,
              name: "Season 1",
              episodeCount: 7,
              airDate: "2028-01-01",
              status: "unknown",
              requestState: null,
              requestable: true
            }]
          });
    }
    if (path === "/api/v2/sessions") return jsonResponse({ currentSessionId: "", sessions: [] });
    return jsonResponse({ code: "NOT_FOUND", message: "Unexpected test route." }, 404);
  }, "series-season-error-retry");
  failedCatalog.location.hash = "#/home";
  await importShell(failedCatalog);
  await waitFor(() => failedCatalog.main.innerHTML.includes("Orbital House"), "direct-series season media home");
  const failedDrawer = failedCatalog.elements.get("#drawer-layer");
  const failedPanel = new FakeElement({ id: "failed-season-panel" });
  failedPanel.dataset.mediaId = directSeriesId;
  failedDrawer.registerSelector("[data-season-panel]", failedPanel);
  const failedOpener = new FakeElement({ id: "open-failed-season-catalog" });
  Object.assign(failedOpener.dataset, { action: "open-media-detail", mediaId: directSeriesId });
  failedOpener.closest = (selector) => selector === "[data-action]" ? failedOpener : null;
  await failedCatalog.dispatchDocument("click", { target: failedOpener });
  await waitFor(() => failedPanel.innerHTML.includes("Seasons could not be loaded"), "sanitized season load error");
  assert.match(failedDrawer.innerHTML, /<h3[^>]*>Seasons<\/h3>/u, "direct series must use the series season heading");
  assert.match(failedPanel.innerHTML, /Unsafe &lt;img src=x onerror=season_error&gt;/u);
  assert.doesNotMatch(failedPanel.innerHTML, /<img src=x/u);
  assert.match(failedPanel.innerHTML, /data-action="retry-season-details"/u);
  const retryCatalog = new FakeElement({ id: "retry-failed-season-catalog" });
  Object.assign(retryCatalog.dataset, { action: "retry-season-details", mediaId: directSeriesId });
  retryCatalog.closest = (selector) => selector === "[data-action]" ? retryCatalog : null;
  await failedCatalog.dispatchDocument("click", { target: retryCatalog });
  await waitFor(() => failedCatalogCalls === 2 && failedPanel.innerHTML.includes("Season 1"), "retried direct-series season catalog");

  let statusCalls = 0;
  const expired = installFakeBrowser(({ path }) => {
    if (path === "/api/v2/status") {
      statusCalls += 1;
      return jsonResponse(statusCalls === 1
        ? { setupRequired: false, authenticated: true, authentication: { provider: "jellyfin", configured: true, ownerName: "Avery", legacyAccessKeyAvailable: false }, csrfToken: "expired-season-csrf", session: { name: "Expiring Browser" } }
        : { setupRequired: false, authenticated: false, authentication: { provider: "jellyfin", configured: true, ownerName: null, legacyAccessKeyAvailable: false } });
    }
    if (path === "/api/v2/config") return jsonResponse({
      policy: { allowedCidrs: [] },
      services: [{ id: "seerr", configured: true, enabled: true, monitoringEnabled: true, targetRevision: seerrRevision }]
    });
    if (path === "/api/v2/operations/snapshot") return jsonResponse(clone({ ...snapshot, services: [{ id: "seerr", targetRevision: seerrRevision, connectionState: "connected", checkedAt }] }));
    if (path.startsWith("/api/v2/media/series/990001/seasons?")) return jsonResponse({ code: "AUTH_REQUIRED", message: "Expired" }, 401);
    if (path === "/api/v2/sessions") return jsonResponse({ currentSessionId: "", sessions: [] });
    return jsonResponse({ code: "NOT_FOUND", message: "Unexpected test route." }, 404);
  }, "season-detail-auth-expiry");
  expired.location.hash = "#/home";
  await importShell(expired);
  await waitFor(() => expired.main.innerHTML.includes("Example Episode"), "expiring season media home");
  const expiredDrawer = expired.elements.get("#drawer-layer");
  const expiredPanel = new FakeElement({ id: "expired-season-panel" });
  expiredPanel.dataset.mediaId = mediaId;
  expiredDrawer.registerSelector("[data-season-panel]", expiredPanel);
  const expiredOpener = new FakeElement({ id: "open-expired-seasons" });
  Object.assign(expiredOpener.dataset, { action: "open-media-detail", mediaId });
  expiredOpener.closest = (selector) => selector === "[data-action]" ? expiredOpener : null;
  await expired.dispatchDocument("click", { target: expiredOpener });
  await waitFor(() => expired.main.innerHTML.includes("Sign in with Jellyfin"), "season-detail authentication reset");
  assert.equal(expiredDrawer.classList.contains("is-open"), false, "season-detail 401 must close the authenticated drawer");
  assert.doesNotMatch(expiredPanel.innerHTML, /Expired/u, "authentication failures must not become an inline catalog error");

  let releaseStaleSeasonDetail;
  const staleSeasonDetail = new Promise((resolve) => {
    releaseStaleSeasonDetail = resolve;
  });
  let seasonDetailCalls = 0;
  const logoutRace = installFakeBrowser(({ path, options }) => {
    const method = String(options.method || "GET").toUpperCase();
    if (path === "/api/v2/status") return jsonResponse({
      setupRequired: false,
      authenticated: true,
      authentication: { provider: "jellyfin", configured: true, ownerName: "Avery", legacyAccessKeyAvailable: false },
      csrfToken: "season-race-csrf",
      session: { name: "Season Race Browser" }
    });
    if (path === "/api/v2/config") return jsonResponse({
      policy: { allowedCidrs: [] },
      services: [{ id: "seerr", configured: true, enabled: true, monitoringEnabled: true, targetRevision: seerrRevision }]
    });
    if (path === "/api/v2/operations/snapshot") return jsonResponse(clone({
      ...snapshot,
      services: [{ id: "seerr", targetRevision: seerrRevision, connectionState: "connected", checkedAt }]
    }));
    if (path === "/api/v2/sessions") return jsonResponse({ currentSessionId: "", sessions: [] });
    if (path === "/api/v2/session" && method === "DELETE") return jsonResponse({ ok: true });
    if (path === `/api/v2/media/series/990001/seasons?targetRevision=${seerrRevision}`) {
      seasonDetailCalls += 1;
      return seasonDetailCalls === 1 ? staleSeasonDetail : jsonResponse({
        tmdbId: 990001,
        targetRevision: seerrRevision,
        detailRevision: "b".repeat(64),
        seasons: [{
          seasonNumber: 6,
          name: "Fresh season catalog",
          episodeCount: 9,
          airDate: "2027-03-01",
          status: "not_requested",
          requestState: "unknown",
          requestable: true
        }]
      });
    }
    return jsonResponse({ code: "NOT_FOUND", message: "Unexpected test route." }, 404);
  }, "season-detail-logout-race");
  logoutRace.location.hash = "#/home";
  await importShell(logoutRace);
  await waitFor(() => logoutRace.main.innerHTML.includes("Example Episode"), "logout-race media home");
  const raceDrawer = logoutRace.elements.get("#drawer-layer");
  const racePanel = new FakeElement({ id: "race-season-panel" });
  racePanel.dataset.mediaId = mediaId;
  raceDrawer.registerSelector("[data-season-panel]", racePanel);
  const raceOpener = new FakeElement({ id: "open-race-seasons" });
  Object.assign(raceOpener.dataset, { action: "open-media-detail", mediaId });
  raceOpener.closest = (selector) => selector === "[data-action]" ? raceOpener : null;
  await logoutRace.dispatchDocument("click", { target: raceOpener });
  await waitFor(() => seasonDetailCalls === 1, "pending season detail before logout");
  const logout = new FakeElement({ id: "logout-with-season-pending" });
  logout.dataset.action = "logout";
  logout.closest = (selector) => selector === "[data-action]" ? logout : null;
  await logoutRace.dispatchDocument("click", { target: logout });
  assert.match(logoutRace.main.innerHTML, /Sign in with Jellyfin/u);
  releaseStaleSeasonDetail(jsonResponse(seasonPayload()));
  await new Promise((resolve) => nativeSetTimeout(resolve, 0));
  const retryStartup = new FakeElement({ id: "retry-after-season-logout" });
  retryStartup.dataset.action = "retry-startup";
  retryStartup.closest = (selector) => selector === "[data-action]" ? retryStartup : null;
  await logoutRace.dispatchDocument("click", { target: retryStartup });
  await waitFor(() => logoutRace.main.innerHTML.includes("Example Episode"), "reauthenticated season media home");
  await logoutRace.dispatchDocument("click", { target: raceOpener });
  await waitFor(() => seasonDetailCalls === 2, "fresh season detail after logout race");
  await waitFor(() => racePanel.innerHTML.includes("Fresh season catalog"), "fresh post-logout season catalog");
  assert.doesNotMatch(racePanel.innerHTML, /Season &lt;Two&gt;/u, "a pre-logout response must not repopulate the authenticated cache");
}

async function seasonTargetBoundaryContract() {
  const checkedAt = new Date().toISOString();
  const seerrRevision = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  const collisionRecordId = "id-1dkdp2e-vfe0d1";
  const collisionTargetId = "id-1h53k5v-7t119p";
  const legacyDomKey = (value) => {
    let hash = 2_166_136_261;
    for (let index = 0; index < value.length; index += 1) {
      hash ^= value.charCodeAt(index);
      hash = Math.imul(hash, 16_777_619);
    }
    return `m-${(hash >>> 0).toString(36)}`;
  };
  assert.equal(
    legacyDomKey(collisionRecordId),
    legacyDomKey(collisionTargetId),
    "the fixture must retain its collision under the retired 32-bit DOM hash"
  );

  const invalidTargets = [
    { service: "seerr", resourceId: 0 },
    { service: "seerr", resourceId: -1 },
    { service: "seerr", resourceId: 10_000_000_000 },
    { service: "seerr", resourceId: "990001" },
    { service: "seerr", resourceId: 1.5 },
    { service: "seerr", resourceId: "../990001" }
  ];
  const snapshot = {
    ...minimalOperationsSnapshot(),
    generatedAt: checkedAt,
    services: [{ id: "seerr", targetRevision: seerrRevision, connectionState: "connected", checkedAt }],
    media: {
      schema: 1,
      generatedAt: checkedAt,
      records: [{
        id: collisionRecordId,
        title: "Unrelated colliding episode",
        mediaType: "episode",
        providerIds: { tvdb: "881001" },
        sources: ["jellyfin"],
        available: true,
        lifecycle: { stage: "available" }
      }, ...invalidTargets.map((seasonRequestTarget, index) => ({
        id: `invalid-season-target-${index}`,
        title: `Invalid season target ${index}`,
        mediaType: "series",
        providerIds: { tmdb: String(991_000 + index) },
        sources: ["seerr"],
        seasonRequestTarget,
        lifecycle: { stage: "unknown" }
      }))],
      home: {
        nowPlaying: [],
        continueWatching: [{
          id: collisionRecordId,
          title: "Unrelated colliding episode",
          mediaType: "episode",
          providerIds: { tvdb: "881001" },
          sources: ["jellyfin"],
          available: true,
          progress: 25,
          lifecycle: { stage: "available" }
        }, {
          id: collisionTargetId,
          title: "Targeted colliding episode",
          mediaType: "episode",
          providerIds: { tvdb: "881002" },
          sources: ["jellyfin"],
          available: true,
          progress: 50,
          lifecycle: { stage: "available" },
          seasonRequestTarget: { service: "seerr", resourceId: 990001 }
        }],
        recentlyAdded: [], pendingRequests: [], activeDownloads: [], blockedImports: [],
        upcoming: [], missing: [], subtitleBacklog: []
      },
      library: [], discover: [], requests: [], activity: [], calendar: [], subtitleBacklog: [],
      metrics: { libraryTotal: 0 }
    }
  };
  const environment = installFakeBrowser(({ path }) => {
    if (path === "/api/v2/status") return jsonResponse({
      setupRequired: false,
      authenticated: true,
      csrfToken: "season-boundary-csrf",
      session: { name: "Season Boundary Browser" }
    });
    if (path === "/api/v2/config") return jsonResponse({
      policy: { allowedCidrs: [] },
      services: [{ id: "seerr", configured: true, enabled: true, monitoringEnabled: true, targetRevision: seerrRevision }]
    });
    if (path === "/api/v2/operations/snapshot") return jsonResponse(clone(snapshot));
    if (path === `/api/v2/media/series/990001/seasons?targetRevision=${seerrRevision}`) return jsonResponse({
      tmdbId: 990001,
      targetRevision: seerrRevision,
      detailRevision: "a".repeat(64),
      seasons: []
    });
    if (path === "/api/v2/sessions") return jsonResponse({ currentSessionId: "", sessions: [] });
    return jsonResponse({ code: "NOT_FOUND", message: "Unexpected test route." }, 404);
  }, "season-target-boundary");
  environment.location.hash = "#/home";
  await importShell(environment);
  await waitFor(() => environment.main.innerHTML.includes("Targeted colliding episode"), "season target boundary home");
  assert.match(environment.main.innerHTML, /Unrelated colliding episode/u, "distinct IDs must survive same-collection normalization");

  const open = async (mediaId) => {
    const opener = new FakeElement({ id: `open-${mediaId}` });
    Object.assign(opener.dataset, { action: "open-media-detail", mediaId });
    opener.closest = (selector) => selector === "[data-action]" ? opener : null;
    await environment.dispatchDocument("click", { target: opener });
  };
  const drawer = environment.elements.get("#drawer-layer");
  await open(collisionRecordId);
  assert.doesNotMatch(drawer.innerHTML, /data-season-panel/u, "a DOM-key collision must not transfer another episode's season capability");
  assert.equal(
    environment.requestLog.some(({ path }) => path.startsWith("/api/v2/media/series/")),
    false,
    "a colliding unrelated item must not trigger a season lookup"
  );
  for (let index = 0; index < invalidTargets.length; index += 1) {
    await open(`invalid-season-target-${index}`);
    assert.doesNotMatch(drawer.innerHTML, /data-season-panel/u, "malformed numeric targets must be rejected instead of clamped or coerced");
  }
  await open(collisionTargetId);
  await waitFor(
    () => environment.requestLog.some(({ path }) => path === `/api/v2/media/series/990001/seasons?targetRevision=${seerrRevision}`),
    "valid isolated colliding season target"
  );
  assert.match(drawer.innerHTML, /data-season-panel/u, "the valid colliding item must retain its own season capability");
}

async function serviceDialogInteractionContract() {
  const csrfToken = "service-dialog-csrf-token";
  const config = {
    policy: { allowedCidrs: ["10.44.1.20/32"], allowPublicHttps: false },
    services: [{
      id: "jellyfin",
      name: "Jellyfin",
      role: "Library and playback",
      url: "http://10.44.1.20:8096",
      configured: true,
      authMode: "token",
      credentialConfigured: true,
      credentialLabel: "API key or access token",
      credentialHint: "Use a dedicated token.",
      authOptions: [
        {
          id: "token",
          label: "API key or access token",
          input: "secret",
          credentialLabel: "API key or access token",
          hint: "Use a Jellyfin Dashboard API key or an existing user access token."
        },
        {
          id: "login",
          label: "Username + password",
          input: "login",
          identityLabel: "Jellyfin username",
          hint: "Helmsman exchanges the login once for an access token, then discards the password."
        }
      ],
      monitoringEnabled: true
    }]
  };
  const snapshot = {
    version: 1,
    generatedAt: "2026-09-12T21:09:14.000Z",
    overall: {
      state: "healthy",
      headline: "Everything is working",
      summary: "All configured checks are healthy.",
      serviceCount: 1,
      affectedServiceCount: 0,
      openIncidentCount: 0
    },
    services: [{
      id: "jellyfin",
      label: "Jellyfin",
      state: "healthy",
      connectionState: "connected",
      latencyMs: 42,
      checkedAt: "2026-09-12T21:09:14.000Z",
      checks: [{ id: "system", state: "healthy", checkedAt: "2026-09-12T21:09:14.000Z" }]
    }],
    pipeline: { state: "healthy", stages: [] },
    incidents: { open: [], recent: [] },
    workload: {},
    events: []
  };
  let draftTestResult = {
    service: "jellyfin",
    state: "healthy",
    checkedAt: "2026-09-12T21:09:15.000Z",
    version: "10.11.8",
    checks: [{ id: "identity", label: "Token authorization", state: "healthy", status: 200, latencyMs: 13 }]
  };
  let resolveServiceDelete = null;
  let resolvePostDeleteConfig = null;
  let serviceDeleteCommitted = false;

  const environment = installFakeBrowser(({ path, options }) => {
    if (path === "/api/v2/status") {
      return jsonResponse({
        setupRequired: false,
        authenticated: true,
        csrfToken,
        session: { name: "Interaction Browser" },
        storage: { credentialsEncrypted: true, externalKey: false }
      });
    }
    if (path === "/api/v2/config" && String(options.method || "GET") === "GET") {
      if (serviceDeleteCommitted) {
        return new Promise((resolve) => {
          resolvePostDeleteConfig = () => resolve(jsonResponse({ ...clone(config), services: [] }));
        });
      }
      return jsonResponse(clone(config));
    }
    if (path === "/api/v2/operations/snapshot") return jsonResponse(clone(snapshot));
    if (path === "/api/v2/operations/refresh") return jsonResponse(clone(snapshot));
    if (path === "/api/v2/services/jellyfin/test" && String(options.method || "GET") === "POST") {
      return jsonResponse(clone(draftTestResult));
    }
    if (path === "/api/v2/services/jellyfin" && options.method === "PUT") {
      return jsonResponse(clone(config.services[0]));
    }
    if (path === "/api/v2/services/jellyfin" && options.method === "DELETE") {
      return new Promise((resolve) => {
        resolveServiceDelete = () => {
          serviceDeleteCommitted = true;
          resolve(new Response(null, { status: 204 }));
        };
      });
    }
    if (path === "/api/v2/sessions") return jsonResponse({ currentSessionId: "", sessions: [] });
    return jsonResponse({ code: "NOT_FOUND", message: "Unexpected test route." }, 404);
  }, "service-dialog-interactions");

  environment.location.hash = "#/services";
  await importShell(environment);
  await waitFor(() => environment.main.innerHTML.includes("service-grid-v5"), "Services route");

  const modal = environment.elements.get("#modal-layer");
  assert.equal(modal.innerHTML, "", "the closed modal layer must not retain a hidden credential form");
  assert.doesNotMatch(
    `${environment.main.innerHTML}${modal.innerHTML}`,
    /name="credential"|type="password"/u,
    "an authenticated Services page must not expose an offscreen password-manager target"
  );

  const serviceForm = new FakeElement({ id: "service-form" });
  serviceForm.dataset.serviceId = "jellyfin";
  serviceForm.dataset.originalUrl = config.services[0].url;
  serviceForm.dataset.originalAuthMode = "token";
  serviceForm.dataset.authMode = "token";
  serviceForm.dataset.credentialConfigured = "true";
  const urlInput = new FakeElement({ id: "service-url" });
  urlInput.name = "url";
  urlInput.value = config.services[0].url;
  const credentialInput = new FakeElement({ id: "service-credential" });
  credentialInput.name = "credential";
  credentialInput.dataset.newPlaceholder = "Enter credential";
  credentialInput.dataset.savedPlaceholder = "Blank keeps the saved credential";
  const usernameInput = new FakeElement({ id: "service-username" });
  usernameInput.name = "username";
  usernameInput.dataset.newPlaceholder = "Enter Jellyfin username";
  usernameInput.dataset.savedPlaceholder = "Blank keeps the saved sign-in";
  const passwordInput = new FakeElement({ id: "service-password" });
  passwordInput.name = "password";
  passwordInput.dataset.newPlaceholder = "Enter account password";
  passwordInput.dataset.savedPlaceholder = "Blank keeps the saved sign-in";
  const tokenRadio = new FakeElement({ id: "service-token-radio" });
  tokenRadio.name = "authMode";
  tokenRadio.value = "token";
  tokenRadio.checked = true;
  const loginRadio = new FakeElement({ id: "service-login-radio" });
  loginRadio.name = "authMode";
  loginRadio.value = "login";
  const tokenPanel = new FakeElement({ id: "service-token-panel" });
  tokenPanel.dataset.authMode = "token";
  tokenPanel.dataset.authInput = "secret";
  tokenPanel.registerSelector("input", credentialInput);
  tokenPanel.registerSelector("input[name='credential']", credentialInput);
  const loginPanel = new FakeElement({ id: "service-login-panel" });
  loginPanel.dataset.authMode = "login";
  loginPanel.dataset.authInput = "login";
  loginPanel.hidden = true;
  loginPanel.registerSelector("input", usernameInput, passwordInput);
  loginPanel.registerSelector("input[name='username']", usernameInput);
  loginPanel.registerSelector("input[name='password']", passwordInput);
  const retentionNote = new FakeElement();
  const monitorCheckbox = new FakeElement({ id: "service-monitoring-enabled" });
  monitorCheckbox.checked = true;
  const health = new FakeElement();
  const healthDot = new FakeElement();
  const healthLabel = new FakeElement();
  const healthLatency = new FakeElement();
  const healthCheckedAt = new FakeElement();
  const monitorReports = new FakeElement();
  const testResult = new FakeElement({ id: "service-test-result" });
  testResult.hidden = true;
  const testResultDot = new FakeElement();
  const testResultTitle = new FakeElement();
  const testResultDetail = new FakeElement();
  const testResultCapabilities = new FakeElement();
  const testResultNote = new FakeElement();
  testResult.registerSelector(".health-dot", testResultDot);
  testResult.registerSelector("[data-test-title]", testResultTitle);
  testResult.registerSelector("[data-test-detail]", testResultDetail);
  testResult.registerSelector("[data-test-capabilities]", testResultCapabilities);
  testResult.registerSelector("[data-test-note]", testResultNote);
  health.registerSelector("[data-monitor-dot]", healthDot);
  health.registerSelector("[data-monitor-state]", healthLabel);
  health.registerSelector("[data-monitor-latency]", healthLatency);
  health.registerSelector("[data-monitor-checked]", healthCheckedAt);
  serviceForm.registerSelector("#service-error", new FakeElement({ id: "service-error" }));
  serviceForm.registerSelector("#service-test-result", testResult);
  serviceForm.registerSelector("input[name='url']", urlInput);
  serviceForm.registerSelector("input[name='authMode']:checked", tokenRadio);
  serviceForm.registerSelector("input[name='authMode']", tokenRadio, loginRadio);
  serviceForm.registerSelector("[data-auth-panel]", tokenPanel, loginPanel);
  serviceForm.registerSelector("[data-auth-retention]", retentionNote);
  serviceForm.formDataValues = new Map([
    ["url", urlInput.value],
    ["authMode", "token"],
    ["credential", ""]
  ]);
  modal.registerSelector("#service-form", serviceForm);
  modal.registerSelector("input[name='url']", urlInput);
  modal.registerSelector(".service-health-inline", health);
  modal.registerSelector("[data-monitor-reports]", monitorReports);

  const opener = {
    dataset: { action: "open-service", serviceId: "jellyfin" },
    closest(selector) {
      return selector === "[data-action]" || selector === "[data-action], [data-service-id]" ? this : null;
    }
  };
  await environment.dispatchDocument("click", { target: opener });
  await waitFor(() => modal.innerHTML.includes('id="service-form"'), "service dialog");
  assert.match(modal.innerHTML, /Saved monitor/u, "the persisted monitor result must be labeled separately");
  assert.doesNotMatch(modal.innerHTML, /Not yet/u, "a monitor checkedAt timestamp must render on initial open");
  assert.match(modal.innerHTML, /Current connection test/u, "the draft test result must have its own label");
  assert.equal(environment.document.activeElement, urlInput, "opening a service should focus its URL once");
  assert.match(modal.innerHTML, /<form[^>]+id="service-form"[^>]+autocomplete="off"[^>]+data-form-type="other"/u);
  assert.match(modal.innerHTML, /<legend>Authentication method<\/legend>/u);
  assert.match(modal.innerHTML, /name="authMode" type="radio" value="token"[^>]*checked/u);
  assert.match(modal.innerHTML, /name="authMode" type="radio" value="login"/u);
  assert.match(modal.innerHTML, /Jellyfin username/u);
  assert.match(modal.innerHTML, /One-time sign-in exchange/u);
  assert.match(modal.innerHTML, /password is discarded immediately/u);
  assert.match(modal.innerHTML, /name="username" type="text" autocomplete="username"[^>]*disabled/u);
  assert.match(modal.innerHTML, /name="password" type="password" autocomplete="current-password"[^>]*disabled/u);
  assert.doesNotMatch(modal.innerHTML, /name="clearCredential"/u, "configured Jellyfin must not offer an invalid credential-clear action");
  assert.match(modal.innerHTML, /name="credential" type="password" autocomplete="off"/u);
  assert.match(modal.innerHTML, /data-1p-ignore="true"/u);
  assert.match(modal.innerHTML, /data-bwignore="true"/u);
  assert.match(modal.innerHTML, /data-lpignore="true"/u);
  assert.match(modal.innerHTML, /data-protonpass-ignore="true"/u);
  assert.match(
    modal.innerHTML,
    /<button class="button" type="button" data-action="test-service">Test connection<\/button>/u,
    "every service dialog must expose a visible, non-submit connection test"
  );

  const writesAfterOpen = modal.markupWrites;
  credentialInput.value = "unsaved-secret-must-survive";
  credentialInput.focus();
  credentialInput.closest = (selector) => selector === "[data-action], [data-service-id]" ? serviceForm : null;
  await environment.dispatchDocument("click", { target: credentialInput });
  assert.equal(modal.markupWrites, writesAfterOpen, "clicking a text field must not rebuild the service dialog");
  assert.equal(environment.document.activeElement, credentialInput, "clicking the credential field must not return focus to the URL");
  assert.equal(credentialInput.value, "unsaved-secret-must-survive");

  monitorCheckbox.checked = false;
  monitorCheckbox.focus();
  monitorCheckbox.closest = (selector) => selector === "[data-action], [data-service-id]" ? serviceForm : null;
  await environment.dispatchDocument("click", { target: monitorCheckbox });
  assert.equal(modal.markupWrites, writesAfterOpen, "clicking the monitoring checkbox must not rebuild the service dialog");
  assert.equal(monitorCheckbox.checked, false, "the user's checkbox choice must survive delegated click handling");

  urlInput.closest = (selector) => selector === "#service-form" ? serviceForm : null;
  urlInput.value = "http://10.44.1.21:8096";
  serviceForm.formDataValues.set("url", urlInput.value);
  await environment.dispatchDocument("input", { target: urlInput });
  assert.equal(credentialInput.required, true, "changing the URL must require a fresh credential");
  assert.match(retentionNote.textContent, /URL or authentication method changed/u);
  assert.equal(modal.markupWrites, writesAfterOpen, "editing a service URL must update requirements in place");
  urlInput.value = config.services[0].url;
  serviceForm.formDataValues.set("url", urlInput.value);
  await environment.dispatchDocument("input", { target: urlInput });
  assert.equal(credentialInput.required, false, "the saved credential may be retained after restoring the original URL");

  serviceForm.formDataValues.set("credential", credentialInput.value);
  const testButton = new FakeElement({ id: "test-service-button" });
  testButton.dataset.action = "test-service";
  testButton.closest = (selector) => {
    if (selector === "[data-action]") return testButton;
    if (selector === "#service-form") return serviceForm;
    return null;
  };
  await environment.dispatchDocument("click", { target: testButton });
  await waitFor(
    () => environment.requestLog.some(({ path }) => path === "/api/v2/services/jellyfin/test"),
    "draft connection test request"
  );
  await waitFor(() => testResultTitle.textContent === "Connection and credential verified", "successful test result");
  const connectionTestCall = environment.requestLog.find(({ path }) => path === "/api/v2/services/jellyfin/test");
  assert.equal(connectionTestCall.options.method, "POST");
  assert.equal(connectionTestCall.options.credentials, "same-origin");
  assert.equal(connectionTestCall.options.headers.get("X-Helmsman-CSRF"), csrfToken);
  assert.deepEqual(JSON.parse(connectionTestCall.options.body), {
    url: config.services[0].url,
    authMode: "token",
    credential: "unsaved-secret-must-survive"
  });
  assert.equal(testResult.hidden, false);
  assert.equal(testResult.dataset.state, "healthy");
  assert.equal(testResultDetail.textContent, "The read-only capability check passed.");
  assert.match(testResultCapabilities.innerHTML, /Token authorization/u);
  assert.match(testResultCapabilities.innerHTML, /Healthy/u);
  assert.match(testResultNote.textContent, /nothing was saved/u);
  assert.equal(testButton.disabled, false);
  assert.equal(testButton.attributes.has("aria-busy"), false);
  assert.equal(modal.markupWrites, writesAfterOpen, "testing must not rebuild or close the service dialog");
  assert.equal(modal.classList.contains("is-open"), true);
  assert.equal(
    environment.requestLog.some(({ path, options }) => path === "/api/v2/services/jellyfin" && options.method === "PUT"),
    false,
    "testing a draft connection must not save it"
  );

  tokenRadio.checked = false;
  loginRadio.checked = true;
  serviceForm.registerSelector("input[name='authMode']:checked", loginRadio);
  serviceForm.formDataValues.set("authMode", "login");
  serviceForm.formDataValues.set("credential", "");
  serviceForm.formDataValues.set("username", "media-admin");
  serviceForm.formDataValues.set("password", "one-time-password");
  usernameInput.value = "media-admin";
  passwordInput.value = "one-time-password";
  loginRadio.closest = (selector) => selector === "#service-form" ? serviceForm : null;
  await environment.dispatchDocument("change", { target: loginRadio });
  assert.equal(tokenPanel.hidden, true);
  assert.equal(credentialInput.disabled, true);
  assert.equal(credentialInput.required, false);
  assert.equal(loginPanel.hidden, false);
  assert.equal(usernameInput.disabled, false);
  assert.equal(passwordInput.disabled, false);
  assert.equal(usernameInput.required, true);
  assert.equal(passwordInput.required, true);
  assert.equal(testResult.hidden, true, "changing authentication must invalidate the previous test result");
  assert.equal(testResultTitle.textContent, "", "a result for old credentials must not remain visible");
  assert.equal(modal.markupWrites, writesAfterOpen, "switching authentication modes must not rebuild the dialog");

  const requestsBeforeLoginTest = environment.requestLog.filter(
    ({ path }) => path === "/api/v2/services/jellyfin/test"
  ).length;
  await environment.dispatchDocument("click", { target: testButton });
  await waitFor(
    () => environment.requestLog.filter(({ path }) => path === "/api/v2/services/jellyfin/test").length === requestsBeforeLoginTest + 1,
    "one-time Jellyfin login test"
  );
  const loginTestCall = environment.requestLog.filter(
    ({ path }) => path === "/api/v2/services/jellyfin/test"
  ).at(-1);
  assert.deepEqual(JSON.parse(loginTestCall.options.body), {
    url: config.services[0].url,
    authMode: "login",
    login: { username: "media-admin", password: "one-time-password" }
  });

  loginRadio.checked = false;
  tokenRadio.checked = true;
  serviceForm.registerSelector("input[name='authMode']:checked", tokenRadio);
  serviceForm.formDataValues.set("authMode", "token");
  serviceForm.formDataValues.set("credential", credentialInput.value);
  tokenRadio.closest = loginRadio.closest;
  await environment.dispatchDocument("change", { target: tokenRadio });
  assert.equal(tokenPanel.hidden, false);
  assert.equal(credentialInput.disabled, false);
  assert.equal(credentialInput.required, false);
  assert.equal(loginPanel.hidden, true);
  assert.equal(usernameInput.disabled, true);
  assert.equal(passwordInput.disabled, true);
  assert.equal(credentialInput.value, "unsaved-secret-must-survive", "mode switches must preserve unsaved direct credentials");

  draftTestResult = {
    service: "jellyfin",
    connectionState: "connected",
    state: "limited",
    checkedAt: "2026-09-12T21:09:16.000Z",
    checks: [
      { id: "identity", label: "Token authorization", state: "healthy", status: 200, latencyMs: 11 },
      {
        id: "status",
        label: '<img src=x onerror="credential-leak">',
        state: "limited",
        status: 200,
        code: "INVALID_RESPONSE",
        latencyMs: 17,
        metrics: { arbitrary: "credential-leak" },
        reports: Array.from({ length: 14 }, (_value, index) => ({
          severity: index === 0 ? "error" : "warning",
          source: index === 0 ? '<img src=x onerror="test-report-xss">' : `JellyfinCheck${index + 1}`,
          message: index === 0 ? "Unsafe <script>test-report-xss</script>" : `Test report ${index + 1}`
        }))
      }
    ]
  };
  await environment.dispatchDocument("click", { target: testButton });
  await waitFor(() => testResultDetail.textContent.includes("Server status needs attention"), "limited capability detail");
  assert.equal(testResult.dataset.state, "limited");
  assert.match(testResultDetail.textContent, /accepted the credential/u, "operational warnings must not obscure connection success");
  assert.match(testResultCapabilities.innerHTML, /Server status/u, "limited checks must use a safe capability label");
  assert.match(testResultCapabilities.innerHTML, /Unexpected response format/u);
  assert.doesNotMatch(testResultCapabilities.innerHTML, /credential-leak|<img/iu, "raw labels and metrics must not render");
  assert.match(testResultCapabilities.innerHTML, /Reported by Jellyfin/u, "connection tests must show the reporting service");
  assert.match(testResultCapabilities.innerHTML, /Unsafe &lt;script&gt;test-report-xss&lt;\/script&gt;/u);
  assert.doesNotMatch(testResultCapabilities.innerHTML, /<script>test-report-xss<\/script>|<img src=x onerror="test-report-xss">/u);
  assert.equal(
    (testResultCapabilities.innerHTML.match(/class="operations-report is-/gu) || []).length,
    12,
    "connection-test reports must remain bounded"
  );

  draftTestResult = {
    service: "jellyfin",
    connectionState: "unverified",
    state: "degraded",
    checkedAt: "2026-09-12T21:09:17.000Z",
    checks: [
      { id: "status", state: "healthy", status: 200, latencyMs: 9 },
      { id: "identity", state: "degraded", status: 200, code: "INVALID_RESPONSE", latencyMs: 12 }
    ]
  };
  await environment.dispatchDocument("click", { target: testButton });
  await waitFor(() => testResultTitle.textContent === "Service reached; credential not verified", "explicit unverified connection result");
  assert.equal(testResult.dataset.state, "degraded");

  credentialInput.focus();
  snapshot.generatedAt = "2026-09-12T21:10:44.000Z";
  snapshot.overall.state = "limited";
  snapshot.overall.headline = "A check needs attention";
  snapshot.overall.affectedServiceCount = 1;
  snapshot.overall.openIncidentCount = 1;
  snapshot.services[0].state = "limited";
  snapshot.services[0].checkedAt = snapshot.generatedAt;
  snapshot.services[0].checks = [{
    id: "system",
    state: "limited",
    code: "HTTP_ERROR",
    checkedAt: snapshot.generatedAt,
    reports: [{
      severity: "warning",
      source: "SystemCheck",
      message: 'Jellyfin reports <img src=x onerror="saved-report-xss">'
    }]
  }];
  snapshot.incidents.open = [{
    service: "jellyfin",
    capability: "system",
    state: "limited",
    code: "HTTP_ERROR",
    summary: "Jellyfin check is limited",
    lastSeen: snapshot.generatedAt,
    occurrenceCount: 2
  }];
  assert.ok(environment.intervalCallbacks.length, "the runtime must schedule its monitor poll");
  await environment.intervalCallbacks.at(-1)();
  await waitFor(
    () => environment.requestLog.filter(({ path }) => path === "/api/v2/operations/snapshot").length >= 2,
    "service-dialog background snapshot"
  );
  assert.equal(modal.markupWrites, writesAfterOpen, "a structural monitor refresh must not rebuild an open service dialog");
  assert.equal(healthLabel.textContent, "Connected · Limited health", "the saved monitor state must distinguish connection from operational health");
  assert.equal(healthDot.className, "health-dot is-limited", "a connected service must retain its separate operational warning tone");
  assert.equal(healthCheckedAt.attributes.get("datetime"), snapshot.generatedAt, "the saved monitor timestamp must use checkedAt");
  assert.notEqual(healthCheckedAt.textContent, "Not yet");
  assert.equal(monitorReports.hidden, false, "new saved-monitor reports must become visible without rebuilding the dialog");
  assert.match(monitorReports.innerHTML, /Reported by Jellyfin/u);
  assert.match(monitorReports.innerHTML, /Jellyfin reports &lt;img src=x onerror=&quot;saved-report-xss&quot;&gt;/u);
  assert.doesNotMatch(monitorReports.innerHTML, /<img src=x onerror="saved-report-xss">/u);
  assert.equal(environment.document.activeElement, credentialInput, "a monitor refresh must not steal focus from an open service field");
  assert.equal(credentialInput.value, "unsaved-secret-must-survive", "a monitor refresh must preserve unsaved credential text");
  assert.equal(monitorCheckbox.checked, false, "a monitor refresh must preserve the unsaved checkbox state");

  const snapshotRequestsBeforeAuthFailure = environment.requestLog.filter(
    ({ path }) => path === "/api/v2/operations/snapshot"
  ).length;
  snapshot.services[0].connectionState = "auth_required";
  snapshot.services[0].state = "down";
  snapshot.services[0].checks = [{
    id: "identity",
    state: "auth_required",
    code: "AUTH_REQUIRED",
    httpStatus: 401,
    checkedAt: snapshot.generatedAt
  }];
  await environment.intervalCallbacks.at(-1)();
  await waitFor(
    () => environment.requestLog.filter(({ path }) => path === "/api/v2/operations/snapshot").length === snapshotRequestsBeforeAuthFailure + 1,
    "service-dialog authentication failure refresh"
  );
  assert.equal(healthLabel.textContent, "Authentication required");
  assert.equal(healthDot.className, "health-dot is-auth-required");
  assert.equal(modal.markupWrites, writesAfterOpen, "authentication-state refreshes must not rebuild the dialog");

  tokenRadio.checked = false;
  loginRadio.checked = true;
  serviceForm.registerSelector("input[name='authMode']:checked", loginRadio);
  serviceForm.formDataValues = new Map([
    ["url", config.services[0].url],
    ["authMode", "login"],
    ["username", "save-user"],
    ["password", "save-password"],
    ["monitoringEnabled", "on"]
  ]);
  usernameInput.value = "save-user";
  passwordInput.value = "save-password";
  await environment.dispatchDocument("change", { target: loginRadio });
  await environment.dispatchDocument("submit", { target: serviceForm, preventDefault() {} });
  await waitFor(
    () => environment.requestLog.some(({ path, options }) => path === "/api/v2/services/jellyfin" && options.method === "PUT"),
    "one-time Jellyfin login save"
  );
  const loginSaveCall = environment.requestLog.find(
    ({ path, options }) => path === "/api/v2/services/jellyfin" && options.method === "PUT"
  );
  assert.deepEqual(JSON.parse(loginSaveCall.options.body), {
    url: config.services[0].url,
    authMode: "login",
    login: { username: "save-user", password: "save-password" },
    monitoringEnabled: true
  });
  await waitFor(() => modal.innerHTML === "", "service dialog to close after save");

  const closer = {
    dataset: { action: "close-modal" },
    closest(selector) {
      return selector === "[data-action]" || selector === "[data-action], [data-service-id]" ? this : null;
    }
  };
  await environment.dispatchDocument("click", { target: closer });
  assert.equal(modal.innerHTML, "", "closing the dialog must remove credential inputs from the DOM");
  assert.equal(modal.attributes.get("aria-hidden"), "true");
  assert.equal(modal.classList.contains("is-open"), false);
  assert.doesNotMatch(modal.innerHTML, /name="credential"|type="password"/u);
  assert.doesNotMatch(environment.main.innerHTML, /save-password/u, "service credentials must not move into Settings markup");

  await environment.dispatchDocument("click", { target: opener });
  const removeService = new FakeElement({ id: "remove-jellyfin" });
  removeService.dataset.action = "delete-service";
  removeService.dataset.serviceId = "jellyfin";
  removeService.closest = (selector) => selector === "[data-action]" ? removeService : null;
  const deletesBeforeConfirmation = environment.requestLog.filter(({ path, options }) => path === "/api/v2/services/jellyfin" && options.method === "DELETE").length;
  const cancelledDelete = environment.dispatchDocument("click", { target: removeService });
  await waitFor(() => environment.confirmationLayer.classList.contains("is-open"), "media connection removal confirmation");
  assert.match(environment.confirmationLayer.innerHTML, /Remove Jellyfin and its encrypted credential/iu);
  await environment.dispatchDocument("click", { target: environment.confirmationCancel });
  await cancelledDelete;
  assert.equal(
    environment.requestLog.filter(({ path, options }) => path === "/api/v2/services/jellyfin" && options.method === "DELETE").length,
    deletesBeforeConfirmation,
    "cancelling media connection removal must send no request"
  );

  const confirmedDelete = environment.dispatchDocument("click", { target: removeService });
  await waitFor(() => environment.confirmationLayer.classList.contains("is-open"), "approved media connection removal confirmation");
  await environment.dispatchDocument("click", { target: environment.confirmationApprove });
  await waitFor(() => typeof resolveServiceDelete === "function", "locked media connection deletion");
  await environment.dispatchDocument("click", { target: removeService });
  assert.equal(
    environment.requestLog.filter(({ path, options }) => path === "/api/v2/services/jellyfin" && options.method === "DELETE").length,
    deletesBeforeConfirmation + 1,
    "a slow confirmed deletion must reject duplicate dispatch"
  );
  resolveServiceDelete();
  await waitFor(() => typeof resolvePostDeleteConfig === "function", "post-delete configuration reconciliation");
  await environment.dispatchDocument("click", { target: removeService });
  assert.equal(
    environment.requestLog.filter(({ path, options }) => path === "/api/v2/services/jellyfin" && options.method === "DELETE").length,
    deletesBeforeConfirmation + 1,
    "the deletion guard must remain active until authoritative configuration is reloaded"
  );
  resolvePostDeleteConfig();
  await confirmedDelete;
  assert.equal(environment.confirmationLayer.classList.contains("is-open"), false);
}

async function mediaConnectionCategoriesContract() {
  const definitions = [
    ["jellyfin", "Jellyfin", "Library and playback"],
    ["seerr", "Seerr", "Discovery and requests"],
    ["radarr", "Radarr", "Movie management"],
    ["sonarr", "Sonarr", "Series management"],
    ["prowlarr", "Prowlarr", "Indexer management"],
    ["qbittorrent", "qBittorrent", "Download client"],
    ["bazarr", "Bazarr", "Subtitle management"]
  ];
  const config = {
    policy: { allowedCidrs: [], allowPublicHttps: false },
    services: definitions.map(([id, name, role], index) => ({
      id,
      name,
      role,
      url: index === 0 ? "http://jellyfin.internal:8096" : "",
      configured: index === 0,
      credentialConfigured: index === 0,
      monitoringEnabled: true
    }))
  };
  const snapshot = {
    version: 1,
    generatedAt: "2026-09-15T12:00:00.000Z",
    overall: { state: "limited", serviceCount: 1, affectedServiceCount: 1, openIncidentCount: 1 },
    services: [{ id: "jellyfin", label: "Jellyfin", state: "limited", connectionState: "connected", checks: [] }],
    pipeline: { state: "healthy", stages: [] },
    incidents: { open: [], recent: [] },
    workload: {},
    events: []
  };
  const environment = installFakeBrowser(({ path }) => {
    if (path === "/api/v2/status") return jsonResponse({ setupRequired: false, authenticated: true, csrfToken: "media-categories-csrf", session: { name: "Media Categories" } });
    if (path === "/api/v2/config") return jsonResponse(clone(config));
    if (path === "/api/v2/operations/snapshot") return jsonResponse(clone(snapshot));
    if (path === "/api/v2/sessions") return jsonResponse({ currentSessionId: "", sessions: [] });
    if (path === "/api/v2/infrastructure/environments") return jsonResponse({ environments: [] });
    return jsonResponse({ code: "NOT_FOUND", message: "Unexpected test route." }, 404);
  }, "media-connection-categories");
  environment.location.hash = "#/connections";
  await importShell(environment);
  await waitFor(() => environment.main.innerHTML.includes("media-connections-page"), "categorized Media Connections");
  const markup = environment.main.innerHTML;
  assert.equal(
    environment.elements.get("#monitor-summary").attributes.get("aria-label"),
    "Open media health. Connection health: Connected. Service health: Limited."
  );
  assert.equal(environment.monitorNodes.connectionState.textContent, "Connected");
  assert.equal(environment.monitorNodes.serviceState.textContent, "Limited");
  assert.equal(environment.monitorNodes.mediaSummary.hidden, false);
  assert.equal(environment.monitorNodes.infrastructureSummary.hidden, true);
  assert.equal(environment.elements.get("#monitor-summary").markupWrites, 0, "monitor polling must patch its stable DOM instead of rebuilding it");
  const expectedCategories = [
    ["media-server", ["jellyfin"]],
    ["requests", ["seerr"]],
    ["media-management", ["radarr", "sonarr"]],
    ["indexers", ["prowlarr"]],
    ["download-clients", ["qbittorrent"]],
    ["subtitles", ["bazarr"]]
  ];
  let previousCategory = -1;
  for (const [category, serviceIds] of expectedCategories) {
    const categoryIndex = markup.indexOf(`data-connection-category="${category}"`);
    assert.ok(categoryIndex > previousCategory, `${category} must appear once in deterministic category order`);
    previousCategory = categoryIndex;
    for (const serviceId of serviceIds) {
      assert.equal((markup.match(new RegExp(`data-service-id="${serviceId}"`, "gu")) || []).length, 1, `${serviceId} must appear in exactly one category`);
    }
  }
  assert.match(markup, /Jellyfin[\s\S]*Connected[\s\S]*Credential saved/u);
  assert.match(markup, /qBittorrent[\s\S]*Set up[\s\S]*No credential/u);

  const snapshotsBeforeMixedConnections = environment.requestLog.filter(({ path }) => path === "/api/v2/operations/snapshot").length;
  snapshot.services = [
    ...snapshot.services,
    { id: "seerr", label: "Seerr", state: "healthy", connectionState: "auth_required", checks: [] },
    { id: "radarr", label: "Radarr", state: "healthy", connectionState: "down", checks: [] }
  ];
  await environment.intervalCallbacks.at(-1)();
  await waitFor(
    () => environment.requestLog.filter(({ path }) => path === "/api/v2/operations/snapshot").length === snapshotsBeforeMixedConnections + 1,
    "mixed Media connection summary"
  );
  assert.equal(environment.monitorNodes.connectionState.textContent, "Unavailable", "an outage must outrank an authentication warning in aggregate connection health");
  assert.equal(environment.monitorNodes.connectionDot.className, "health-dot is-down");
  assert.match(environment.elements.get("#monitor-summary").attributes.get("aria-label"), /Connection health: Unavailable/u);
  assert.equal(environment.elements.get("#monitor-summary").markupWrites, 0);
}

async function infrastructureWorkspaceContract() {
  const checkedAt = new Date().toISOString();
  const csrfToken = "infrastructure-csrf-token";
  const targetId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const fingerprint = "ab".repeat(32);
  const targetUrl = "https://10.44.0.11:8006";
  const tokenIdValue = "helmsman@pve!monitoring";
  const tokenSecretValue = "proxmox-token-secret";
  let targets = [];
  const snapshot = {
    version: 1,
    generatedAt: "2026-09-13T01:00:00.000Z",
    overall: { state: "healthy", headline: "Media is healthy", summary: "All media checks passed." },
    services: [],
    pipeline: { state: "healthy", stages: [] },
    incidents: { open: [], recent: [] },
    workload: {},
    events: [],
    infrastructure: {
      generatedAt: "2026-09-13T01:00:00.000Z",
      overall: { state: "disabled", headline: "No targets", summary: "Add Proxmox to begin." },
      targets: [{
        id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        type: "proxmox",
        displayName: "Removed Proxmox",
        state: "down",
        connectionState: "down",
        checkedAt: "2026-09-13T01:00:00.000Z",
        metrics: { nodesOnline: 99, guestsRunning: 99 }
      }]
    }
  };
  const healthyTest = {
    service: "proxmox",
    connectionState: "connected",
    state: "healthy",
    checkedAt: "2026-09-13T01:00:05.000Z",
    version: "8.4.1",
    discovery: {
      kind: "standalone",
      name: "pve-a",
      clusterName: null,
      quorate: null,
      nodeNames: ["pve-a"]
    },
    checks: [
      { id: "reachability", state: "healthy", status: 200, latencyMs: 7 },
      { id: "tls", state: "healthy", status: 200, latencyMs: 8 },
      { id: "identity", state: "healthy", status: 200, latencyMs: 9 },
      { id: "nodes", state: "healthy", status: 200, latencyMs: 10 }
    ]
  };

  const environment = installFakeBrowser(({ path, options }) => {
    const method = String(options.method || "GET").toUpperCase();
    if (path === "/api/v2/status") {
      return jsonResponse({
        setupRequired: false,
        authenticated: true,
        csrfToken,
        session: { name: "Infrastructure Browser" },
        storage: { credentialsEncrypted: true, externalKey: false }
      });
    }
    if (path === "/api/v2/config" && method === "GET") {
      return jsonResponse({
        policy: { allowedCidrs: [], allowPublicHttps: false },
        services: [],
        infrastructureEnvironments: clone(targets),
        infrastructureTargets: clone(targets)
      });
    }
    if (path === "/api/v2/sessions" && method === "GET") {
      return jsonResponse({ currentSessionId: "", sessions: [] });
    }
    if (path === "/api/v2/operations/snapshot" && method === "GET") return jsonResponse(clone(snapshot));
    if (path === "/api/v2/operations/refresh" && method === "POST") return jsonResponse(clone(snapshot));
    if (path.startsWith("/api/v2/logs?") && method === "GET") return jsonResponse({
      schema: 1,
      generatedAt: snapshot.generatedAt,
      storage: { state: "healthy", persistent: true, writable: true, totalBytes: 0, maximumBytes: 20 * 1024 * 1024, retentionDays: 14, lastWriteAt: snapshot.generatedAt, issueCodes: [] },
      entries: clone(snapshot.events),
      nextCursor: null
    });
    if (path === "/api/v2/infrastructure/environments" && method === "GET") return jsonResponse({ environments: clone(targets) });
    if (path === "/api/v2/infrastructure/environments/test" && method === "POST") return jsonResponse(clone(healthyTest));
    if (path === `/api/v2/infrastructure/environments/${targetId}/test` && method === "POST") return jsonResponse(clone(healthyTest));
    if (path === "/api/v2/infrastructure/environments" && method === "POST") {
      targets = [{
        id: targetId,
        type: "proxmox",
        typeName: "Proxmox VE",
        role: "Virtualization",
        displayName: "Example Proxmox",
        url: targetUrl,
        enabled: true,
        monitoringEnabled: true,
        monitoringIntervalSeconds: 60,
        tlsMode: "pinned",
        certificateFingerprint: fingerprint,
        credentialConfigured: true,
        targetRevision: targetId,
        environmentKind: "standalone",
        environmentName: "pve-a"
      }];
      snapshot.infrastructure = {
        generatedAt: checkedAt,
        overall: { state: "healthy", headline: "Infrastructure is healthy", summary: "The Proxmox target is healthy." },
        targets: [{
          id: targetId,
          type: "proxmox",
          displayName: "Example Proxmox",
          state: "healthy",
          connectionState: "connected",
          targetRevision: targetId,
          version: "8.4.1",
          latencyMs: 10,
          checkedAt,
          discovery: clone(healthyTest.discovery),
          endpoints: [{
            id: targetId,
            label: "Primary endpoint",
            state: "healthy",
            connectionState: "connected",
            selected: true,
            checkedAt: "2026-09-13T01:00:10.000Z"
          }],
          nodes: [{
            name: "pve-a",
            status: "online",
            local: true,
            cpuPercent: 14,
            cpuCores: 8,
            memoryUsedBytes: 4_000,
            memoryTotalBytes: 8_000,
            rootDiskUsedBytes: 20_000,
            rootDiskTotalBytes: 100_000,
            uptimeSeconds: 86_400,
            version: "pve-manager/8.4.1",
            workloadCount: 2,
            runningWorkloadCount: 1,
            virtualMachineCount: 1,
            containerCount: 1
          }],
          workloads: [
            { vmid: 2101, type: "qemu", node: "pve-a", name: "example-media-vm", status: "running", cpuPercent: 12, memoryUsedBytes: 2_000, memoryTotalBytes: 4_000, diskUsedBytes: 10_000, diskTotalBytes: 50_000, uptimeSeconds: 3_600 },
            { vmid: 2201, type: "lxc", node: "pve-a", name: "example-lab-lxc", status: "stopped", memoryTotalBytes: 2_000, diskTotalBytes: 20_000 }
          ],
          storage: [{ name: "example-local", node: "pve-a", status: "available", type: "zfspool", usedBytes: 20_000, totalBytes: 100_000, usagePercent: 20 }],
          activity: [{ id: "task-1", type: "qmstart", node: "pve-a", vmid: 2101, status: "success", endedAt: "2026-09-13T01:00:00.000Z" }],
          metrics: {
            nodeTotal: 1,
            nodesOnline: 1,
            nodeCpuUsagePercent: 14,
            nodeMemoryUsedBytes: 4_000,
            nodeMemoryTotalBytes: 8_000,
            guestTotal: 8,
            guestsRunning: 7,
            guestsStopped: 1,
            storageUsagePercent: 42,
            failedTasks24h: 0,
            backupFailures24h: 0
          },
          checks: clone(healthyTest.checks)
        }]
      };
      return jsonResponse(clone(targets[0]), 201);
    }
    if (path === `/api/v2/infrastructure/environments/${targetId}` && method === "PUT") {
      return jsonResponse(clone(targets[0]));
    }
    if (path === "/api/v2/actions/proxmox/workload" && method === "POST") {
      return jsonResponse({ ok: true, provider: "proxmox", operation: "start" });
    }
    if (path === "/api/v2/security/plan") {
      return jsonResponse({
        available: true,
        reason: null,
        fetchedAt: new Date().toISOString(),
        lastGoodAt: new Date().toISOString(),
        engine: {
          computedAt: Date.now() - 120_000,
          stale: false,
          posture: { state: "scored", confirmed: 81, pessimistic: 70, incompleteReasons: [] },
          counts: { "fix-now": 1, "this-week": 0, routine: 0, waiting: 0 },
          items: [{ id: "00000000000000a1", kind: "packages", tier: 1, effort: "quick", target: { assetKey: "k", assetName: "<b>caddy</b>" }, action: "update system packages", why: "attackers are using this", counts: { findings: 3, flaws: 3, packages: 1, kev: 1, kevUnknown: 0, likely: 0, fixUnknown: 0 }, kevCves: ["CVE-2026-0001"], evidenceAt: 1, state: "open" }],
          waiting: [],
          sinceLastWeek: { new: [], escalated: [], resolved: [] }
        },
        marks: {},
        alerts: { off: true, reason: "NO_NOTIFY" }
      });
    }
    if (path === "/api/v2/security/holds") {
      return jsonResponse({ available: true, reason: null, fetchedAt: new Date().toISOString(), lastGoodAt: new Date().toISOString(), engine: { items: [] } });
    }
    if (path.startsWith("/api/v2/security/incidents?")) {
      const open = path === "/api/v2/security/incidents?state=open&page=1&pageSize=200";
      const items = open
        ? [{ id: "00000000-0000-4000-8000-000000000001", kind: "auth_fail_burst", title: "<i>Many failed logins</i>", assets: [{ assetKey: "wg", assetName: "wireguard" }], state: "open", ping: true, openedAt: Date.now() - 600_000, lastEventAt: Date.now() - 60_000, closedAt: null, closeReason: null, unknownReason: null, notification: "sent", wayKey: null }]
        : [];
      return jsonResponse({ available: true, reason: null, fetchedAt: new Date().toISOString(), lastGoodAt: new Date().toISOString(), engine: { items, page: 1, pageSize: 200, total: items.length } });
    }
    if (path === "/api/v2/security/incidents/00000000-0000-4000-8000-000000000001") {
      return jsonResponse({ available: true, reason: null, fetchedAt: new Date().toISOString(), lastGoodAt: new Date().toISOString(), engine: { id: "00000000-0000-4000-8000-000000000001", title: "Many failed logins", state: "open", assets: [], timeline: [] } });
    }
    if (path === "/api/v2/security/detection/status") {
      return jsonResponse({ available: true, reason: null, fetchedAt: new Date().toISOString(), lastGoodAt: new Date().toISOString(), engine: { sources: [{ name: "alerts", state: "ok", reason: null, lastOkAt: Date.now() }], probes: [], wireguard: null, router: null, routerVpn: null, notify: { discord: { configured: true, lastOkAt: Date.now(), lastError: null } } } });
    }
    if (path.startsWith("/api/v2/security/detection/events?")) {
      return jsonResponse({ available: true, reason: null, fetchedAt: new Date().toISOString(), lastGoodAt: new Date().toISOString(), engine: { items: [], page: 1, pageSize: 200, total: 0 } });
    }
    return jsonResponse({ code: "NOT_FOUND", message: "Unexpected test route." }, 404);
  }, "infrastructure-workspace");

  await importShell(environment);
  await waitFor(() => environment.main.innerHTML.includes("operations-page"), "media workspace startup");
  assert.equal(environment.elements.get("#page-eyebrow").textContent, "Media");
  assert.equal(environment.elements.get("#monitor-summary").attributes.get("href"), undefined, "the monitor group must leave each Media health link independent");
  assert.equal(
    environment.elements.get("#monitor-summary").attributes.get("aria-label"),
    "Open media health. Connection health: Unverified. Service health: Healthy."
  );
  assert.equal(environment.monitorNodes.connectionState.textContent, "Unverified");
  assert.equal(environment.monitorNodes.serviceState.textContent, "Healthy");

  const systemSwitch = environment.workspaceButtons.find((button) => button.dataset.workspace === "system");
  systemSwitch.closest = (selector) => selector === "[data-action]" ? systemSwitch : null;
  await environment.dispatchDocument("click", { target: systemSwitch });
  await waitFor(() => environment.main.innerHTML.includes("system-overview-page"), "combined system Overview");
  assert.equal(environment.location.hash, "#/system");
  assert.match(environment.main.innerHTML, /System health/u);
  assert.match(environment.main.innerHTML, /Media operations[\s\S]*Service health/u);
  assert.match(environment.main.innerHTML, /Infrastructure operations[\s\S]*Connections/u);
  assert.match(environment.main.innerHTML, /Media pipeline/u);
  assert.ok(environment.systemOnly.every((element) => !element.hidden), "combined Overview navigation must be visible in its workspace");
  assert.ok(environment.mediaOnly.every((element) => element.hidden), "Media navigation must hide in combined Overview");
  assert.ok(environment.infrastructureOnly.every((element) => element.hidden), "Infrastructure navigation must hide in combined Overview");
  assert.equal(environment.monitorNodes.systemSummary.hidden, false);
  assert.equal(environment.monitorNodes.mediaSummary.hidden, true);
  assert.equal(environment.monitorNodes.infrastructureSummary.hidden, true);

  const securityRoot = new FakeElement();
  environment.main.registerSelector("[data-security-root]", securityRoot);
  const intervalsBeforeSecurity = environment.intervalCallbacks.length;
  const securitySwitch = environment.workspaceButtons.find((button) => button.dataset.workspace === "security");
  securitySwitch.closest = (selector) => selector === "[data-action]" ? securitySwitch : null;
  await environment.dispatchDocument("click", { target: securitySwitch });
  await waitFor(() => environment.main.innerHTML.includes("data-security-root"), "Security workspace");
  assert.equal(environment.location.hash, "#/overview");
  assert.equal(environment.localStorageValues.get("helmsman.workspace"), "security");
  assert.equal(environment.elements.get("#page-eyebrow").textContent, "Security");
  assert.ok(environment.securityOnly.every((element) => !element.hidden), "Security navigation must be visible in its workspace");
  assert.ok(environment.mediaOnly.every((element) => element.hidden), "Media navigation must hide in Security");
  assert.ok(environment.systemOnly.every((element) => element.hidden), "combined Overview navigation must hide in Security");
  await waitFor(() => securityRoot.innerHTML.includes("1 to fix now"), "Security plan render");
  assert.match(securityRoot.innerHTML, /Posture: scored 81 \(worst case 70\)/u);
  assert.match(securityRoot.innerHTML, /&lt;b&gt;caddy&lt;\/b&gt;/u, "engine text must be escaped in the Security workspace");
  assert.match(securityRoot.innerHTML, /Alerts are off/u);
  assert.ok(environment.requestLog.some(({ path }) => path === "/api/v2/security/holds"), "the Security Overview must read the holds");
  await waitFor(() => securityRoot.innerHTML.includes("data-security-action=\"go-incidents\""), "Security Overview incidents line");
  assert.match(securityRoot.innerHTML, /1 open incident<\/strong>, 1 notified/u, "the Overview shows the open-incidents line");

  // Inside Security, #incidents is Security's own Incidents page.
  environment.location.hash = "#/incidents";
  await environment.dispatchWindow("hashchange", { type: "hashchange" });
  await waitFor(() => securityRoot.innerHTML.includes("sec-page--incidents"), "Security Incidents page from #incidents");
  assert.match(environment.main.innerHTML, /data-security-route="security-incidents"/u, "#incidents in Security resolves to security-incidents");
  assert.equal(environment.elements.get("#page-eyebrow").textContent, "Security");
  assert.equal(environment.elements.get("#page-title").textContent, "Incidents");
  assert.match(securityRoot.innerHTML, /&lt;i&gt;Many failed logins&lt;\/i&gt;/u, "incident titles are escaped");
  assert.ok(environment.requestLog.some(({ path }) => path === "/api/v2/security/detection/status"), "the Incidents page reads the detection status");
  environment.location.hash = "#/overview";
  await environment.dispatchWindow("hashchange", { type: "hashchange" });
  await waitFor(() => /data-security-route="overview"/u.test(environment.main.innerHTML), "Security Overview again");

  const mediaWorkspaceSwitch = environment.workspaceButtons.find((button) => button.dataset.workspace === "media");
  mediaWorkspaceSwitch.closest = (selector) => selector === "[data-action]" ? mediaWorkspaceSwitch : null;
  await environment.dispatchDocument("click", { target: mediaWorkspaceSwitch });
  await waitFor(() => environment.location.hash === "#/overview", "Media Overview return");
  assert.equal(environment.intervalCallbacks.length, intervalsBeforeSecurity + 1, "the Security workspace schedules exactly one plan poll");
  // The fake clearInterval is a no-op; drop the Security poll the workspace
  // switch cleared so later steps still drive the monitor poll.
  environment.intervalCallbacks.splice(intervalsBeforeSecurity);

  // In Media, #incidents keeps meaning Health; #security-incidents switches
  // to Security, since only Security owns that route.
  environment.location.hash = "#/incidents";
  await environment.dispatchWindow("hashchange", { type: "hashchange" });
  assert.equal(environment.elements.get("#page-eyebrow").textContent, "Media");
  assert.equal(environment.elements.get("#page-title").textContent, "Health", "#incidents in Media stays Health");
  environment.location.hash = "#/security-incidents";
  await environment.dispatchWindow("hashchange", { type: "hashchange" });
  await waitFor(() => securityRoot.innerHTML.includes("sec-page--incidents"), "Security Incidents from Media");
  assert.equal(environment.localStorageValues.get("helmsman.workspace"), "security", "#security-incidents switches to Security");
  assert.equal(environment.elements.get("#page-eyebrow").textContent, "Security");
  await environment.dispatchDocument("click", { target: mediaWorkspaceSwitch });
  await waitFor(() => environment.elements.get("#page-eyebrow").textContent === "Media", "Media again");
  environment.intervalCallbacks.splice(intervalsBeforeSecurity);

  environment.sidebarToggle.closest = (selector) => selector === "[data-action]" ? environment.sidebarToggle : null;
  assert.equal(environment.elements.get("#app").classList.contains("is-sidebar-collapsed"), false);
  await environment.dispatchDocument("click", { target: environment.sidebarToggle });
  assert.equal(environment.elements.get("#app").classList.contains("is-sidebar-collapsed"), true, "the sidebar toggle must apply compact shell geometry");
  assert.equal(environment.sidebarToggle.attributes.get("aria-expanded"), "false");
  assert.equal(environment.sidebarToggle.attributes.get("aria-label"), "Expand sidebar");
  assert.equal(environment.localStorageValues.get("helmsman.sidebarCollapsed"), "true", "the explicit sidebar preference must persist");
  await environment.dispatchDocument("click", { target: environment.sidebarToggle });
  assert.equal(environment.elements.get("#app").classList.contains("is-sidebar-collapsed"), false);
  assert.equal(environment.sidebarToggle.attributes.get("aria-expanded"), "true");
  assert.equal(environment.localStorageValues.get("helmsman.sidebarCollapsed"), "false");

  const infrastructureSwitch = environment.workspaceButtons.find((button) => button.dataset.workspace === "infrastructure");
  infrastructureSwitch.closest = (selector) => selector === "[data-action]" ? infrastructureSwitch : null;
  await environment.dispatchDocument("click", { target: infrastructureSwitch });
  await waitFor(() => environment.main.innerHTML.includes("infrastructure-overview"), "Infrastructure workspace");
  assert.equal(environment.localStorageValues.get("helmsman.workspace"), "infrastructure");
  assert.equal(environment.elements.get("#page-eyebrow").textContent, "Infrastructure");
  assert.equal(infrastructureSwitch.attributes.get("aria-pressed"), "true");
  assert.ok(environment.workspaceButtons.filter((button) => button.dataset.workspace === "media")
    .every((button) => button.attributes.get("aria-pressed") === "false"));
  assert.ok(environment.mediaOnly.every((element) => element.hidden), "media-only navigation must hide in Infrastructure");
  assert.ok(environment.infrastructureGlobalNav.every((element) => !element.hidden), "global Infrastructure navigation must remain available without a service connection");
  assert.ok(environment.proxmoxNav.every((element) => element.hidden), "Proxmox and Workloads navigation must stay hidden until Proxmox is connected");
  assert.ok(environment.portainerNav.every((element) => element.hidden), "Portainer navigation must stay hidden until Portainer is connected");
  assert.equal(environment.elements.get("#monitor-summary").attributes.get("href"), undefined, "the monitor group must leave the Infrastructure health link independent");
  assert.equal(
    environment.elements.get("#monitor-summary").attributes.get("aria-label"),
    "Open infrastructure incidents. Connection health: Unverified. Service health: Disabled."
  );
  assert.equal(environment.monitorNodes.mediaSummary.hidden, true, "Infrastructure must hide Media-only connection and service signals");
  assert.equal(environment.monitorNodes.connectionState.textContent, "Unverified");
  assert.equal(environment.monitorNodes.serviceState.textContent, "Disabled");
  assert.equal(environment.monitorNodes.checkedText.hidden, true);
  assert.equal(environment.monitorNodes.infrastructureSummary.hidden, false, "Infrastructure must expose its dedicated health signal");
  assert.ok(environment.requestLog.some(({ path }) => path === "/api/v2/infrastructure/environments"), "workspace switch must load environment metadata");
  assert.match(environment.main.innerHTML, /class="page operations-page infrastructure-page infrastructure-bento has-no-connections"/u, "an empty Infrastructure Overview must keep the bento shell");
  assert.match(environment.main.innerHTML, /infrastructure-overview-card/u, "the empty state must remain a first-class bento card");
  assert.match(environment.main.innerHTML, /No infrastructure connections yet/u, "Overview must describe only currently configured infrastructure");
  assert.doesNotMatch(environment.main.innerHTML, /Connect and discover|Connect Portainer|data-action="open-infrastructure-target"|data-action="open-portainer-service"/u, "Overview must not act as the connector catalog");
  assert.equal(environment.elements.get("#mode-badge").textContent, "Disabled", "an unmatched removed target must not affect current Infrastructure health");
  assert.match(environment.monitorNodes.infrastructureText.textContent, /pending/u, "an empty current Overview must not borrow the global monitor timestamp");
  assert.equal(environment.elements.get("#monitor-summary").markupWrites, 0, "workspace switching must preserve the monitor summary DOM");
  snapshot.infrastructure.targets = [];

  // In Infrastructure, #incidents stays its own Incident center.
  environment.location.hash = "#/incidents";
  await environment.dispatchWindow("hashchange", { type: "hashchange" });
  assert.equal(environment.elements.get("#page-eyebrow").textContent, "Infrastructure");
  assert.match(environment.main.innerHTML, /Incident center/u, "#incidents in Infrastructure stays the Incident center");
  assert.doesNotMatch(environment.main.innerHTML, /data-security-root/u);

  environment.location.hash = "#/services";
  await environment.dispatchWindow("hashchange", { type: "hashchange" });
  assert.match(environment.main.innerHTML, /id="infrastructure-connectors"/u, "the legacy Services route must render the Infrastructure connector catalog");
  assert.match(environment.main.innerHTML, /data-connection-category="virtualization"[\s\S]*Proxmox VE/u);
  assert.match(environment.main.innerHTML, /data-connection-category="container-management"[\s\S]*Portainer/u);
  assert.match(environment.main.innerHTML, /data-action="open-infrastructure-target"/u);
  assert.match(environment.main.innerHTML, /data-action="open-portainer-service"/u);
  environment.location.hash = "#/environments";
  await environment.dispatchWindow("hashchange", { type: "hashchange" });
  assert.match(environment.main.innerHTML, /id="infrastructure-proxmox"/u, "the legacy Environments route must render the merged Proxmox page");
  environment.location.hash = "#/nodes";
  await environment.dispatchWindow("hashchange", { type: "hashchange" });
  assert.match(environment.main.innerHTML, /id="infrastructure-proxmox"/u, "the legacy Nodes route must render the merged Proxmox page");
  assert.equal(environment.elements.get("#modal-layer").innerHTML, "", "closed Infrastructure view must not retain a token form");

  const modal = environment.elements.get("#modal-layer");
  const form = new FakeElement({ id: "proxmox-form" });
  const displayName = new FakeElement({ id: "proxmox-display-name" });
  displayName.name = "displayName";
  const urlInput = new FakeElement({ id: "proxmox-url" });
  urlInput.name = "url";
  const systemRadio = new FakeElement({ id: "proxmox-tls-system" });
  systemRadio.name = "tlsMode";
  systemRadio.value = "system";
  systemRadio.checked = true;
  const pinnedRadio = new FakeElement({ id: "proxmox-tls-pinned" });
  pinnedRadio.name = "tlsMode";
  pinnedRadio.value = "pinned";
  const fingerprintPanel = new FakeElement({ id: "proxmox-fingerprint-panel" });
  fingerprintPanel.dataset.tlsPanel = "pinned";
  fingerprintPanel.hidden = true;
  const fingerprintInput = new FakeElement({ id: "proxmox-certificate-fingerprint" });
  fingerprintInput.name = "certificateFingerprint";
  const tokenId = new FakeElement({ id: "proxmox-token-id" });
  tokenId.name = "proxmoxTokenId";
  const tokenSecret = new FakeElement({ id: "proxmox-token-secret" });
  tokenSecret.name = "proxmoxTokenSecret";
  const monitorCheckbox = new FakeElement({ id: "proxmox-monitoring-enabled" });
  monitorCheckbox.name = "monitoringEnabled";
  monitorCheckbox.checked = true;
  const credentialNote = new FakeElement();
  const error = new FakeElement({ id: "proxmox-error" });
  const submit = new FakeElement({ id: "proxmox-submit" });
  const testResult = new FakeElement({ id: "proxmox-test-result" });
  testResult.hidden = true;
  const testDot = new FakeElement();
  const testTitle = new FakeElement();
  const testDetail = new FakeElement();
  const testCapabilities = new FakeElement();
  const testNote = new FakeElement();
  const discoveryResult = new FakeElement();
  testResult.registerSelector(".health-dot", testDot);
  testResult.registerSelector("[data-test-title]", testTitle);
  testResult.registerSelector("[data-test-detail]", testDetail);
  testResult.registerSelector("[data-test-capabilities]", testCapabilities);
  testResult.registerSelector("[data-test-note]", testNote);

  form.dataset.infrastructureTargetId = "";
  form.dataset.originalUrl = "";
  form.dataset.originalTlsMode = "system";
  form.dataset.originalFingerprint = "";
  form.dataset.credentialConfigured = "false";
  form.dataset.targetEnabled = "true";
  form.dataset.monitoringIntervalSeconds = "60";
  form.dataset.discoveryConfirmed = "false";
  form.registerSelector("input[name='url']", urlInput);
  form.registerSelector("input[name='tlsMode']:checked", systemRadio);
  form.registerSelector("input[name='tlsMode']", systemRadio, pinnedRadio);
  form.registerSelector("[data-tls-panel='pinned']", fingerprintPanel);
  form.registerSelector("input[name='certificateFingerprint']", fingerprintInput);
  form.registerSelector("input[name='proxmoxTokenId']", tokenId);
  form.registerSelector("input[name='proxmoxTokenSecret']", tokenSecret);
  form.registerSelector("[data-proxmox-credential-note]", credentialNote);
  form.registerSelector("#proxmox-error", error);
  form.registerSelector("#proxmox-test-result", testResult);
  form.registerSelector("[data-proxmox-discovery]", discoveryResult);
  form.registerSelector("button[type='submit']", submit);
  form.formDataValues = new Map([
    ["displayName", ""],
    ["url", ""],
    ["tlsMode", "system"],
    ["certificateFingerprint", ""],
    ["proxmoxTokenId", ""],
    ["proxmoxTokenSecret", ""],
    ["monitoringEnabled", "on"]
  ]);
  modal.registerSelector("#proxmox-form", form);
  modal.registerSelector("#proxmox-display-name", displayName);

  const fieldClosest = (selector) => selector === "#proxmox-form" ? form : null;
  for (const field of [displayName, urlInput, systemRadio, pinnedRadio, fingerprintInput, tokenId, tokenSecret, monitorCheckbox]) {
    field.closest = fieldClosest;
  }
  const addButton = new FakeElement({ id: "add-proxmox" });
  addButton.dataset.action = "open-infrastructure-target";
  addButton.closest = (selector) => selector === "[data-action]" ? addButton : null;
  await environment.dispatchDocument("click", { target: addButton });
  await waitFor(() => modal.innerHTML.includes('id="proxmox-form"'), "Add Proxmox modal");
  assert.equal(environment.document.activeElement, displayName, "opening Add Proxmox must focus Display name once");
  assert.match(modal.innerHTML, /role="dialog"[^>]+aria-modal="true"[^>]+aria-labelledby="proxmox-modal-title"/u);
  assert.match(modal.innerHTML, /name="proxmoxTokenSecret" type="password" autocomplete="new-password"/u);
  assert.match(modal.innerHTML, /placeholder="https:\/\/proxmox\.example\.internal:8006"/u, "the Proxmox URL example must remain topology-neutral");
  assert.match(modal.innerHTML, /pvenode cert info/u, "pinned TLS setup must provide a local-console verification command");
  assert.match(modal.innerHTML, /do not trust a fingerprint learned only through the network being enrolled/u);
  assert.match(modal.innerHTML, /data-1p-ignore="true"/u);
  assert.match(modal.innerHTML, /data-bwignore="true"/u);
  assert.match(modal.innerHTML, /data-lpignore="true"/u);
  assert.match(modal.innerHTML, /data-protonpass-ignore="true"/u);
  assert.doesNotMatch(modal.innerHTML, /name="username"|name="password"/u);
  assert.match(modal.innerHTML, /data-action="test-infrastructure-target">Connect and discover/u);

  const writesAfterAddOpen = modal.markupWrites;
  displayName.value = "Example Proxmox";
  displayName.focus();
  await environment.dispatchDocument("click", { target: displayName });
  assert.equal(modal.markupWrites, writesAfterAddOpen, "clicking the Proxmox name must not rebuild the modal");
  assert.equal(environment.document.activeElement, displayName);

  monitorCheckbox.checked = false;
  monitorCheckbox.focus();
  await environment.dispatchDocument("click", { target: monitorCheckbox });
  assert.equal(modal.markupWrites, writesAfterAddOpen, "clicking Proxmox monitoring must not rebuild the modal");
  assert.equal(monitorCheckbox.checked, false, "delegation must preserve the checkbox choice");
  monitorCheckbox.checked = true;

  systemRadio.checked = false;
  pinnedRadio.checked = true;
  form.registerSelector("input[name='tlsMode']:checked", pinnedRadio);
  form.formDataValues.set("tlsMode", "pinned");
  await environment.dispatchDocument("change", { target: pinnedRadio });
  assert.equal(fingerprintPanel.hidden, false);
  assert.equal(fingerprintInput.disabled, false);
  assert.equal(fingerprintInput.required, true);
  assert.equal(pinnedRadio.attributes.get("aria-expanded"), "true");
  assert.equal(modal.markupWrites, writesAfterAddOpen, "changing Proxmox TLS mode must update in place");

  urlInput.value = targetUrl;
  fingerprintInput.value = fingerprint.match(/.{2}/gu).join(":");
  tokenId.value = tokenIdValue;
  tokenSecret.value = tokenSecretValue;
  form.formDataValues.set("displayName", displayName.value);
  form.formDataValues.set("url", urlInput.value);
  form.formDataValues.set("certificateFingerprint", fingerprintInput.value);
  form.formDataValues.set("proxmoxTokenId", tokenId.value);
  form.formDataValues.set("proxmoxTokenSecret", tokenSecret.value);
  for (const field of [urlInput, fingerprintInput, tokenId, tokenSecret]) {
    await environment.dispatchDocument("input", { target: field });
  }
  assert.equal(urlInput.customValidity, "");
  assert.equal(fingerprintInput.customValidity, "");
  assert.equal(tokenId.customValidity, "");
  assert.equal(tokenSecret.customValidity, "");
  assert.equal(modal.markupWrites, writesAfterAddOpen, "typing Proxmox fields must not rebuild the modal");

  const testButton = new FakeElement({ id: "test-proxmox" });
  testButton.dataset.action = "test-infrastructure-target";
  testButton.closest = (selector) => {
    if (selector === "[data-action]") return testButton;
    if (selector === "#proxmox-form") return form;
    return null;
  };
  tokenSecret.focus();
  await environment.dispatchDocument("click", { target: testButton });
  await waitFor(() => environment.requestLog.some(({ path }) => path === "/api/v2/infrastructure/environments/test"), "draft Proxmox test");
  await waitFor(() => testTitle.textContent === "Connection and credential verified", "draft Proxmox test result");
  const draftTestCall = environment.requestLog.find(({ path }) => path === "/api/v2/infrastructure/environments/test");
  assert.equal(draftTestCall.options.method, "POST");
  assert.equal(draftTestCall.options.credentials, "same-origin");
  assert.equal(draftTestCall.options.headers.get("X-Helmsman-CSRF"), csrfToken);
  assert.deepEqual(JSON.parse(draftTestCall.options.body), {
    type: "proxmox",
    url: targetUrl,
    tlsMode: "pinned",
    certificateFingerprint: fingerprint,
    credentials: { tokenId: tokenIdValue, tokenSecret: tokenSecretValue }
  }, "draft tests must not send display or monitor configuration");
  assert.equal(testResult.hidden, false);
  assert.equal(testResult.dataset.state, "healthy");
  assert.equal(testTitle.textContent, "Connection and credential verified");
  assert.match(testCapabilities.innerHTML, /API authorization/u);
  assert.match(testNote.textContent, /nothing was saved/u);
  assert.equal(form.dataset.discoveryConfirmed, "true");
  assert.match(discoveryResult.innerHTML, /Discovered standalone server pve-a/u);
  assert.equal(modal.markupWrites, writesAfterAddOpen, "testing Proxmox must not rebuild the modal");
  assert.equal(environment.document.activeElement, tokenSecret, "testing must not steal field focus");
  assert.equal(
    environment.requestLog.some(({ path, options }) => path === "/api/v2/infrastructure/environments" && options.method === "POST"),
    false,
    "testing a Proxmox draft must not save it"
  );

  form.formDataValues.set("monitoringEnabled", "on");
  await environment.dispatchDocument("submit", { target: form, preventDefault() {} });
  await waitFor(
    () => environment.requestLog.some(({ path, options }) => path === "/api/v2/infrastructure/environments" && options.method === "POST"),
    "Proxmox environment save"
  );
  const createCall = environment.requestLog.find(
    ({ path, options }) => path === "/api/v2/infrastructure/environments" && options.method === "POST"
  );
  assert.equal(createCall.options.credentials, "same-origin");
  assert.equal(createCall.options.headers.get("X-Helmsman-CSRF"), csrfToken);
  assert.deepEqual(JSON.parse(createCall.options.body), {
    type: "proxmox",
    displayName: "Example Proxmox",
    url: targetUrl,
    enabled: true,
    monitoringEnabled: true,
    monitoringIntervalSeconds: 60,
    tlsMode: "pinned",
    certificateFingerprint: fingerprint,
    credentials: { tokenId: tokenIdValue, tokenSecret: tokenSecretValue }
  });
  await waitFor(() => modal.innerHTML === "", "Proxmox modal close after save");
  assert.doesNotMatch(`${environment.main.innerHTML}${modal.innerHTML}`, /name="proxmoxTokenSecret"/u, "closed modal must remove token inputs");
  assert.ok(environment.proxmoxNav.every((element) => !element.hidden), "saving a Proxmox connection must reveal Proxmox and Workloads navigation");
  assert.ok(environment.portainerNav.every((element) => element.hidden), "a Proxmox connection must not reveal Portainer navigation");
  assert.match(environment.main.innerHTML, /id="proxmox-environments-title">Environments/u);
  assert.match(environment.main.innerHTML, /id="proxmox-nodes-title">Nodes/u);
  assert.match(environment.main.innerHTML, /id="proxmox-storage-title">Storage/u, "the merged Proxmox page must include storage inventory");
  assert.match(environment.main.innerHTML, /example-local/u, "saving Proxmox must refresh node-scoped storage without waiting for the polling interval");
  assert.match(environment.main.innerHTML, /example-local[\s\S]*?Status available/u, "storage availability must be stated in text rather than communicated by color alone");
  assert.match(environment.main.innerHTML, /class="storage-usage"><i class="health-dot is-healthy" aria-hidden="true"><\/i>20%/u, "the redundant storage health dot must remain hidden from assistive technology");
  assert.match(environment.main.innerHTML, /20%/u);
  const createRefreshCall = environment.requestLog.find(({ path }) => path === "/api/v2/operations/refresh");
  assert.ok(createRefreshCall, "saving Proxmox must request an immediate operations refresh");
  assert.equal(createRefreshCall.options.method, "POST");
  assert.equal(createRefreshCall.options.headers.get("X-Helmsman-CSRF"), csrfToken);
  assert.deepEqual(JSON.parse(createRefreshCall.options.body), {});

  environment.location.hash = "#/overview";
  await environment.dispatchWindow("hashchange", { type: "hashchange" });
  assert.match(environment.main.innerHTML, /id="infrastructure-overview"/u);
  assert.match(environment.main.innerHTML, /class="page operations-page infrastructure-page infrastructure-bento has-single-provider"/u);
  assert.match(environment.main.innerHTML, /infrastructure-assessment-card/u);
  assert.match(environment.main.innerHTML, /infrastructure-signals-card/u);
  assert.match(environment.main.innerHTML, /infrastructure-proxmox-card/u);
  assert.match(environment.main.innerHTML, /infrastructure-workloads-card/u);
  assert.match(environment.main.innerHTML, /infrastructure-incidents-card/u);
  assert.match(environment.main.innerHTML, /Example Proxmox/u, "Overview must include the configured Proxmox environment");
  assert.match(environment.main.innerHTML, /data-action="open-infrastructure-environment-detail"/u, "the Proxmox bento card must retain environment navigation");
  assert.match(environment.main.innerHTML, /data-action="open-infrastructure-workload"/u, "the workload bento card must retain workload navigation");
  for (const metric of ["cpu", "memory", "disk", "workloads"]) {
    assert.match(environment.main.innerHTML, new RegExp(`data-infrastructure-target-metric="${metric}"`, "u"));
    assert.match(environment.main.innerHTML, new RegExp(`data-infrastructure-target-detail="${metric}"`, "u"));
  }
  assert.match(environment.main.innerHTML, /data-infrastructure-target-facts/u);
  assert.doesNotMatch(environment.main.innerHTML, /Connect and discover|Connect Portainer|Portainer servers/u, "Overview must omit unconfigured providers and every setup CTA");
  environment.location.hash = "#/connectors";
  await environment.dispatchWindow("hashchange", { type: "hashchange" });
  assert.equal(environment.elements.get("#page-title").textContent, "Connectors");
  assert.match(environment.main.innerHTML, /id="infrastructure-connectors"/u);
  assert.match(environment.main.innerHTML, /Example Proxmox/u, "Connectors must include current connections");
  assert.match(environment.main.innerHTML, /data-connector-provider="portainer"[\s\S]*Available/u, "Connectors must retain supported but unconfigured providers");
  assert.match(environment.main.innerHTML, /Add environment/u, "a configured provider must still allow another connection");
  const connectorWritesBeforeConnectionChange = environment.main.markupWrites;
  snapshot.infrastructure.targets[0].connectionState = "auth_required";
  const snapshotsBeforeConnectionChange = environment.requestLog.filter(({ path }) => path === "/api/v2/operations/snapshot").length;
  await environment.intervalCallbacks.at(-1)();
  await waitFor(
    () => environment.requestLog.filter(({ path }) => path === "/api/v2/operations/snapshot").length === snapshotsBeforeConnectionChange + 1,
    "Proxmox connector connection-state refresh"
  );
  assert.ok(environment.main.markupWrites > connectorWritesBeforeConnectionChange, "a Proxmox connection-state change must repaint Connectors");
  assert.match(environment.main.innerHTML, /Authentication required/u);
  snapshot.infrastructure.targets[0].connectionState = "connected";
  environment.location.hash = "#/proxmox";
  await environment.dispatchWindow("hashchange", { type: "hashchange" });

  const snapshotsBeforeHydration = environment.requestLog.filter(({ path }) => path === "/api/v2/operations/snapshot").length;
  await environment.intervalCallbacks.at(-1)();
  await waitFor(
    () => environment.requestLog.filter(({ path }) => path === "/api/v2/operations/snapshot").length === snapshotsBeforeHydration + 1,
    "saved Proxmox monitor hydration"
  );

  const taskHistoryDiagnostic = {
    severity: "warning",
    source: "Recent failed tasks · Node pve-a",
    message: "GET /api2/json/nodes/pve-a/tasks?source=archive&limit=100 failed. Proxmox rejected the node-scoped task-history request (HTTP 400). Verify Proxmox API compatibility and the configured base URL.",
    tokenSecret: "pve-root@pam!helmsman=runtime-secret-must-not-render",
    upstreamBody: "raw upstream body must not render"
  };
  snapshot.infrastructure.targets[0].checks = [
    ...snapshot.infrastructure.targets[0].checks,
    {
      id: "tasks",
      label: "Recent failed tasks",
      state: "limited",
      code: "TASK_HISTORY_UNAVAILABLE",
      httpStatus: 400,
      reports: [taskHistoryDiagnostic]
    }
  ];
  snapshot.incidents = {
    open: [
      { service: "seerr", capability: "trending", state: "down", code: "HTTP_ERROR", status: 500, summary: "Media incident must stay out of Infrastructure", firstSeen: snapshot.generatedAt, lastSeen: snapshot.generatedAt, occurrenceCount: 2 },
      {
        service: `proxmox-${targetId}`,
        capability: "tasks",
        state: "limited",
        code: "TASK_HISTORY_UNAVAILABLE",
        status: 400,
        summary: "Infrastructure incident is visible",
        firstSeen: snapshot.generatedAt,
        lastSeen: snapshot.generatedAt,
        occurrenceCount: 2
      }
    ],
    recent: [
      { service: "seerr", capability: "discovery", previousState: "down", recoveredAt: snapshot.generatedAt, occurrenceCount: 1 },
      { service: `proxmox-${targetId}`, capability: "backup_visibility", previousState: "limited", recoveredAt: snapshot.generatedAt, occurrenceCount: 1 }
    ]
  };
  const snapshotsBeforeIncidentScope = environment.requestLog.filter(({ path }) => path === "/api/v2/operations/snapshot").length;
  await environment.intervalCallbacks.at(-1)();
  await waitFor(
    () => environment.requestLog.filter(({ path }) => path === "/api/v2/operations/snapshot").length === snapshotsBeforeIncidentScope + 1,
    "mixed-scope incident snapshot"
  );
  environment.location.hash = "#/incidents";
  await environment.dispatchWindow("hashchange", { type: "hashchange" });
  assert.match(environment.main.innerHTML, /Infrastructure incident is visible/u, "Infrastructure Incidents must include Proxmox incidents");
  assert.match(environment.main.innerHTML, /TASK_HISTORY_UNAVAILABLE · HTTP 400/u, "Infrastructure Incidents must retain the safe code and HTTP status");
  assert.match(environment.main.innerHTML, /Recent failed tasks · Node pve-a/u, "Infrastructure Incidents must identify the affected node");
  assert.match(environment.main.innerHTML, /GET \/api2\/json\/nodes\/pve-a\/tasks\?source=archive&amp;limit=100 failed/u, "Infrastructure Incidents must show the fixed safe operation");
  assert.match(environment.main.innerHTML, /Verify Proxmox API compatibility and the configured base URL/u, "Infrastructure Incidents must show the fixed diagnostic action");
  assert.match(environment.main.innerHTML, /Next step.*Verify the configured Proxmox base URL and PVE API compatibility.*retest/su, "Infrastructure Incidents must show actionable HTTP 400 guidance");
  assert.doesNotMatch(environment.main.innerHTML, /runtime-secret-must-not-render|raw upstream body must not render/u, "Infrastructure Incidents must omit unknown credential and upstream-body fields");
  assert.match(environment.main.innerHTML, /Backup visibility/u, "Infrastructure Incidents must include Proxmox recoveries");
  assert.doesNotMatch(environment.main.innerHTML, /Media incident must stay out of Infrastructure|Seerr/u, "Infrastructure Incidents must exclude media incidents and recoveries");
  environment.location.hash = "#/environments";
  await environment.dispatchWindow("hashchange", { type: "hashchange" });

  const environmentDetailButton = new FakeElement({ id: "environment-detail" });
  environmentDetailButton.dataset.action = "open-infrastructure-environment-detail";
  environmentDetailButton.dataset.infrastructureTargetId = targetId;
  environmentDetailButton.closest = (selector) => selector === "[data-action]" ? environmentDetailButton : null;
  await environment.dispatchDocument("click", { target: environmentDetailButton });
  assert.match(modal.innerHTML, /API endpoints/u);
  assert.match(modal.innerHTML, /pve-a/u);
  const closeDetail = new FakeElement({ id: "close-environment-detail" });
  closeDetail.dataset.action = "close-modal";
  closeDetail.closest = (selector) => selector === "[data-action]" ? closeDetail : null;
  await environment.dispatchDocument("click", { target: closeDetail });

  environment.location.hash = "#/nodes";
  await environment.dispatchWindow("hashchange", { type: "hashchange" });
  assert.match(environment.main.innerHTML, /id="infrastructure-proxmox"/u);
  assert.match(environment.main.innerHTML, /id="proxmox-nodes-title">Nodes/u);
  assert.match(environment.main.innerHTML, /id="proxmox-storage-title">Storage/u, "the legacy Nodes alias must retain the merged storage section");
  assert.match(environment.main.innerHTML, /pve-a/u);
  assert.match(environment.main.innerHTML, /API 1\/1/u, "node cards must keep environment endpoint availability separate from node state");
  assert.match(environment.main.innerHTML, /node-mark"><a class="service-brand-link service-brand-link--proxmox" href="https:\/\/www\.proxmox\.com\/"[^>]*><img class="service-brand-icon service-brand-icon--proxmox" src="\.\/assets\/services\/proxmox\.png"/u, "node cards must use the bundled Proxmox mark linked to the official site");
  assert.match(environment.main.innerHTML, /<span class="node-mark"><a[\s\S]*?<\/a><\/span>\s*<button class="infrastructure-node-card__main"/u, "the Proxmox logo link must be a sibling of the node action, not nested in it");
  const nodeDetailButton = new FakeElement({ id: "node-detail" });
  nodeDetailButton.dataset.action = "open-infrastructure-node";
  nodeDetailButton.dataset.infrastructureNodeId = `${targetId}:pve-a`;
  nodeDetailButton.closest = (selector) => selector === "[data-action]" ? nodeDetailButton : null;
  await environment.dispatchDocument("click", { target: nodeDetailButton });
  assert.match(modal.innerHTML, /Environment API · 1 of 1 endpoints available/u);
  assert.match(modal.innerHTML, /does not override the node state/u);
  assert.match(modal.innerHTML, /detail-modal-mark"><a class="service-brand-link service-brand-link--proxmox" href="https:\/\/www\.proxmox\.com\/"[^>]*><img class="service-brand-icon service-brand-icon--proxmox" src="\.\/assets\/services\/proxmox\.png"/u, "node detail must use the bundled Proxmox mark linked to the official site");
  await environment.dispatchDocument("click", { target: closeDetail });
  environment.location.hash = "#/workloads";
  await environment.dispatchWindow("hashchange", { type: "hashchange" });
  assert.match(environment.main.innerHTML, /example-media-vm/u);
  assert.match(environment.main.innerHTML, /example-lab-lxc/u);
  const stoppedWorkloadButton = new FakeElement({ id: "stopped-workload" });
  stoppedWorkloadButton.dataset.action = "open-infrastructure-workload";
  stoppedWorkloadButton.dataset.infrastructureWorkloadId = `${targetId}:pve-a:lxc:2201`;
  stoppedWorkloadButton.closest = (selector) => selector === "[data-action]" ? stoppedWorkloadButton : null;
  await environment.dispatchDocument("click", { target: stoppedWorkloadButton });
  assert.match(modal.innerHTML, /deliberately stopped guest is informational/u);
  assert.match(modal.innerHTML, /data-action="run-proxmox-control"[^>]+data-control-operation="start"/u);
  const startWorkload = new FakeElement({ id: "start-stopped-workload" });
  startWorkload.dataset.action = "run-proxmox-control";
  startWorkload.dataset.infrastructureWorkloadId = `${targetId}:pve-a:lxc:2201`;
  startWorkload.dataset.controlOperation = "start";
  startWorkload.dataset.controlKey = `proxmox:${targetId}:pve-a:lxc:2201:start`;
  startWorkload.closest = (selector) => selector === "[data-action]" ? startWorkload : null;
  const refreshesBeforeWorkloadAction = environment.requestLog.filter(({ path }) => path === "/api/v2/operations/refresh").length;
  const workloadModalBeforeConfirmation = modal.innerHTML;
  const pendingWorkloadAction = environment.dispatchDocument("click", { target: startWorkload });
  await waitFor(() => environment.confirmationLayer.classList.contains("is-open"), "Proxmox action confirmation");
  assert.match(environment.confirmationLayer.innerHTML, /Start example-lab-lxc/u, "a Proxmox guest mutation must use the in-app confirmation");
  assert.equal(modal.innerHTML, workloadModalBeforeConfirmation, "confirmation must not replace the underlying workload detail");
  assert.equal(modal.inert, true, "the underlying workload detail must be inert during confirmation");
  await environment.dispatchDocument("click", { target: environment.confirmationApprove });
  await pendingWorkloadAction;
  const startCall = environment.requestLog.find(({ path }) => path === "/api/v2/actions/proxmox/workload");
  assert.ok(startCall, "the confirmed Proxmox action must use the bounded local action route");
  assert.deepEqual(JSON.parse(startCall.options.body), {
    environmentId: targetId,
    node: "pve-a",
    type: "lxc",
    vmid: 2201,
    operation: "start",
    targetRevision: targetId
  });
  assert.equal(startCall.options.headers.get("X-Helmsman-CSRF"), csrfToken);
  assert.equal(
    environment.requestLog.filter(({ path }) => path === "/api/v2/operations/refresh").length,
    refreshesBeforeWorkloadAction + 1,
    "a Proxmox control attempt must refresh current evidence before unlocking actions"
  );
  await environment.dispatchDocument("click", { target: closeDetail });
  environment.location.hash = "#/environments";
  await environment.dispatchWindow("hashchange", { type: "hashchange" });

  form.dataset.infrastructureTargetId = targetId;
  form.dataset.originalUrl = targetUrl;
  form.dataset.originalTlsMode = "pinned";
  form.dataset.originalFingerprint = fingerprint;
  form.dataset.credentialConfigured = "true";
  form.dataset.targetEnabled = "true";
  form.dataset.monitoringIntervalSeconds = "60";
  displayName.value = "Example Proxmox";
  urlInput.value = `${targetUrl}/`;
  fingerprintInput.value = fingerprint;
  tokenId.value = "";
  tokenSecret.value = "";
  monitorCheckbox.checked = true;
  testResult.hidden = true;
  testTitle.textContent = "";
  testDetail.textContent = "";
  testCapabilities.innerHTML = "";
  testNote.textContent = "";
  form.formDataValues = new Map([
    ["displayName", "Example Proxmox"],
    ["url", urlInput.value],
    ["tlsMode", "pinned"],
    ["certificateFingerprint", fingerprint],
    ["proxmoxTokenId", ""],
    ["proxmoxTokenSecret", ""],
    ["monitoringEnabled", "on"]
  ]);
  const editButton = new FakeElement({ id: "edit-proxmox" });
  editButton.dataset.action = "open-infrastructure-target";
  editButton.dataset.infrastructureTargetId = targetId;
  editButton.closest = (selector) => selector === "[data-action]" ? editButton : null;
  await environment.dispatchDocument("click", { target: editButton });
  await waitFor(() => modal.innerHTML.includes("Protected API token saved"), "edit Proxmox modal");
  const writesAfterEditOpen = modal.markupWrites;
  assert.match(modal.innerHTML, /Blank keeps the saved token/u);
  assert.doesNotMatch(modal.innerHTML, /value="proxmox-token-secret"/u, "saved token values must remain write-only");
  assert.equal(tokenId.value, "");
  assert.equal(tokenSecret.value, "");
  assert.equal(tokenId.required, false, "blank token ID must retain the saved credential");
  assert.equal(tokenSecret.required, false, "blank token secret must retain the saved credential");
  assert.match(credentialNote.textContent, /Leave both token fields blank/u);
  assert.equal(urlInput.value, `${targetUrl}/`, "a root trailing slash must remain an equivalent connection URL");

  urlInput.value = `${targetUrl}?view=nodes`;
  form.formDataValues.set("url", urlInput.value);
  await environment.dispatchDocument("input", { target: urlInput });
  assert.equal(tokenId.required, true, "a query change must require a fresh Proxmox token");
  assert.equal(tokenSecret.required, true);
  assert.match(credentialNote.textContent, /connection address or certificate trust changed/u);
  urlInput.value = `${targetUrl}/api2`;
  form.formDataValues.set("url", urlInput.value);
  await environment.dispatchDocument("input", { target: urlInput });
  assert.equal(tokenId.required, true, "a path change must require a fresh Proxmox token");
  urlInput.value = `${targetUrl}/`;
  form.formDataValues.set("url", urlInput.value);
  await environment.dispatchDocument("input", { target: urlInput });
  assert.equal(tokenId.required, false, "restoring only a root slash must allow saved credential retention");
  assert.equal(tokenSecret.required, false);
  assert.equal(modal.markupWrites, writesAfterEditOpen, "connection comparison must update edit requirements in place");

  const savedTestsBefore = environment.requestLog.filter(
    ({ path }) => path === `/api/v2/infrastructure/environments/${targetId}/test`
  ).length;
  await environment.dispatchDocument("click", { target: testButton });
  await waitFor(
    () => environment.requestLog.filter(({ path }) => path === `/api/v2/infrastructure/environments/${targetId}/test`).length === savedTestsBefore + 1,
    "saved Proxmox target test"
  );
  await waitFor(() => testTitle.textContent === "Connection and credential verified", "saved Proxmox test result");
  const savedTestCall = environment.requestLog.filter(
    ({ path }) => path === `/api/v2/infrastructure/environments/${targetId}/test`
  ).at(-1);
  assert.equal(savedTestCall.options.method, "POST");
  assert.deepEqual(JSON.parse(savedTestCall.options.body), {}, "an unchanged edit test must reuse the saved write-only token");
  assert.equal(modal.markupWrites, writesAfterEditOpen, "saved-target testing must not rebuild the modal");

  tokenSecret.value = "unsaved-proxmox-draft";
  tokenSecret.focus();
  monitorCheckbox.checked = false;
  const mainWritesBeforePoll = environment.main.markupWrites;
  const modalWritesBeforePoll = modal.markupWrites;
  snapshot.generatedAt = "2026-09-13T01:01:00.000Z";
  snapshot.infrastructure.generatedAt = snapshot.generatedAt;
  snapshot.infrastructure.targets[0].checkedAt = snapshot.generatedAt;
  snapshot.infrastructure.targets[0].latencyMs = 17;
  snapshot.infrastructure.targets[0].metrics.nodeCpuUsagePercent = 23;
  snapshot.infrastructure.targets[0].metrics.guestsRunning = 6;
  const snapshotsBeforeVolatilePoll = environment.requestLog.filter(({ path }) => path === "/api/v2/operations/snapshot").length;
  await environment.intervalCallbacks.at(-1)();
  await waitFor(
    () => environment.requestLog.filter(({ path }) => path === "/api/v2/operations/snapshot").length === snapshotsBeforeVolatilePoll + 1,
    "volatile Proxmox monitor poll"
  );
  assert.equal(environment.main.markupWrites, mainWritesBeforePoll, "volatile Proxmox metrics must not repaint the workspace");
  assert.equal(modal.markupWrites, modalWritesBeforePoll, "background polling must not rebuild the Proxmox modal");
  assert.equal(environment.document.activeElement, tokenSecret, "background polling must preserve Proxmox field focus");
  assert.equal(tokenSecret.value, "unsaved-proxmox-draft", "background polling must preserve the unsaved token draft");
  assert.equal(monitorCheckbox.checked, false, "background polling must preserve the unsaved monitor choice");

  const closeEdit = new FakeElement({ id: "close-proxmox-edit" });
  closeEdit.dataset.action = "close-modal";
  closeEdit.closest = (selector) => selector === "[data-action]" ? closeEdit : null;
  await environment.dispatchDocument("click", { target: closeEdit });
  snapshot.events = [{
    level: "warn",
    summary: "Storage visibility needs attention",
    service: `proxmox-${targetId}`,
    capability: "storage",
    code: "HTTP_ERROR",
    httpStatus: 503,
    at: "2026-09-13T01:01:00.000Z"
  }];
  const snapshotsBeforeLogEvent = environment.requestLog.filter(({ path }) => path === "/api/v2/operations/snapshot").length;
  await environment.intervalCallbacks.at(-1)();
  await waitFor(
    () => environment.requestLog.filter(({ path }) => path === "/api/v2/operations/snapshot").length === snapshotsBeforeLogEvent + 1,
    "Proxmox log event snapshot"
  );
  environment.location.hash = "#/logs";
  await environment.dispatchWindow("hashchange", { type: "hashchange" });
  assert.match(environment.main.innerHTML, /Example Proxmox · storage/u, "global Logs must resolve a Proxmox target to its display name");
  assert.match(environment.main.innerHTML, /HTTP_ERROR · HTTP 503/u, "Logs must retain safe error code and bounded HTTP status evidence");
  assert.doesNotMatch(environment.main.innerHTML, new RegExp(`proxmox-${targetId}`, "u"), "global Logs must not expose an opaque target id as the operator label");

  const mediaSwitch = environment.workspaceButtons.find((button) => button.dataset.workspace === "media");
  mediaSwitch.closest = (selector) => selector === "[data-action]" ? mediaSwitch : null;
  await environment.dispatchDocument("click", { target: mediaSwitch });
  assert.equal(environment.location.hash, "#/logs", "switching workspaces must preserve the shared Logs route");
  assert.equal(environment.localStorageValues.get("helmsman.workspace"), "media");
  assert.ok(environment.mediaOnly.every((element) => !element.hidden), "Media navigation must become available in Media");
  assert.ok(environment.infrastructureOnly.every((element) => element.hidden), "Infrastructure navigation must hide in Media");

  environment.location.hash = "#/library";
  await environment.dispatchWindow("hashchange", { type: "hashchange" });
  await environment.dispatchDocument("click", { target: infrastructureSwitch });
  assert.equal(environment.location.hash, "#/overview", "switching from a Media-only route must use the Infrastructure landing route");

  environment.location.hash = "#/settings";
  await environment.dispatchWindow("hashchange", { type: "hashchange" });
  await environment.dispatchDocument("click", { target: mediaSwitch });
  assert.equal(environment.location.hash, "#/settings", "switching workspaces must preserve the shared Settings route");

  await environment.dispatchDocument("click", { target: infrastructureSwitch });
  environment.location.hash = "#/workloads";
  await environment.dispatchWindow("hashchange", { type: "hashchange" });
  await environment.dispatchDocument("click", { target: mediaSwitch });
  assert.equal(environment.location.hash, "#/overview", "switching from an Infrastructure-only route must use the Media Overview landing route");
}

async function portainerInfrastructureContract() {
  const checkedAt = new Date().toISOString();
  let failNextOperationsRefresh = false;
  let sessionExpired = false;
  const serviceId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const containerId = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
  const hostileEnvironment = 'Docker host <img src=x onerror="portainer-environment-xss">';
  const hostileContainer = "reverse-proxy <script>portainer-container-xss</script>";
  const hiddenToken = "portainer-access-token-must-never-render";
  const config = {
    policy: { allowedCidrs: [], allowPublicHttps: false },
    services: [],
    infrastructureEnvironments: [],
    infrastructureTargets: [],
    infrastructureServiceDefinitions: [{ id: "portainer", name: "Portainer", role: "Container management" }],
    infrastructureServices: [{
      id: serviceId,
      type: "portainer",
      typeName: "Portainer",
      role: "Container management",
      displayName: "Container Control",
      url: "https://portainer.example.internal:9443",
      enabled: true,
      monitoringEnabled: true,
      tlsMode: "system",
      certificateFingerprint: null,
      credentialConfigured: true,
      credentialUpdatedAt: "2026-09-13T02:00:00.000Z",
      targetRevision: serviceId,
      accessToken: hiddenToken
    }]
  };
  const snapshot = {
    version: 1,
    generatedAt: "2026-09-13T02:00:00.000Z",
    overall: { state: "healthy", serviceCount: 0, affectedServiceCount: 0, openIncidentCount: 0 },
    services: [],
    pipeline: { state: "healthy", stages: [] },
    workload: {},
    media: null,
    infrastructure: {
      generatedAt: "2026-09-13T02:00:00.000Z",
      state: "degraded",
      targets: [],
      services: [{
        id: serviceId,
        targetRevision: serviceId,
        type: "portainer",
        displayName: "Container Control",
        state: "degraded",
        connectionState: "connected",
        version: "2.45.0",
        checkedAt,
        latencyMs: 18,
        capabilities: [
          { id: "status", label: "Server status", state: "healthy", status: 200, latencyMs: 5 },
          { id: "identity", label: "Token authorization", state: "healthy", status: 200, latencyMs: 7 },
          {
            id: "environment-1",
            label: "Docker environment",
            state: "degraded",
            code: "CONTAINERS_UNHEALTHY",
            reports: [{ severity: "error", source: "Docker environment", message: "reverse-proxy is unhealthy" }]
          },
          {
            id: "containers-2",
            label: "Restricted containers",
            state: "degraded",
            code: "FORBIDDEN",
            status: 403,
            reports: [{ severity: "error", source: "Restricted containers", message: "The authenticated Portainer user cannot read this environment." }]
          }
        ],
        inventory: {
          environments: [{ id: 1, name: hostileEnvironment, state: "up", platform: "Docker", containerCapable: true, edge: false, agentVersion: "2.34.0" }],
          containers: [{
            id: containerId,
            shortId: "abcdef012345",
            name: hostileContainer,
            image: "traefik:v3.5",
            environmentId: 1,
            environmentName: hostileEnvironment,
            state: "running",
            status: "Up 3 hours (unhealthy)",
            health: "unhealthy",
            stack: "edge",
            createdAt: "2026-09-12T23:00:00.000Z",
            ports: [
              { privatePort: 443, publicPort: 443, protocol: "tcp" },
              { privatePort: 443, publicPort: 443, protocol: "tcp" },
              { privatePort: 8080, publicPort: null, protocol: "tcp" }
            ],
            accessToken: hiddenToken
          }],
          stacks: [{ id: 9, name: "edge", state: "active", type: 2, environmentId: 1, environmentName: hostileEnvironment, updatedAt: "2026-09-13T01:30:00.000Z" }]
        },
        accessToken: hiddenToken
      }]
    },
    incidents: {
      open: [{
        service: `portainer-${serviceId}`,
        capability: "environment-1",
        state: "degraded",
        code: "CONTAINERS_UNHEALTHY",
        occurrenceCount: 2,
        firstSeen: "2026-09-13T01:30:00.000Z",
        lastSeen: "2026-09-13T02:00:00.000Z"
      }],
      recent: []
    },
    events: [{
      level: "warn",
      summary: "Container inventory needs attention",
      service: `portainer-${serviceId}`,
      capability: "environment-1",
      code: "CONTAINERS_UNHEALTHY",
      at: "2026-09-13T02:00:00.000Z"
    }]
  };
  const environment = installFakeBrowser(({ path, options }) => {
    const method = String(options.method || "GET").toUpperCase();
    if (path === "/api/v2/status") return sessionExpired
      ? jsonResponse({ setupRequired: false, authenticated: false, authentication: { provider: "jellyfin", configured: true, ownerName: null, legacyAccessKeyAvailable: false } })
      : jsonResponse({ setupRequired: false, authenticated: true, authentication: { provider: "jellyfin", configured: true, ownerName: "Avery", legacyAccessKeyAvailable: false }, csrfToken: "portainer-csrf", session: { name: "Portainer Browser" } });
    if (path === "/api/v2/config") return jsonResponse(clone(config));
    if (path === "/api/v2/operations/snapshot") return sessionExpired
      ? jsonResponse({ code: "AUTHENTICATION_REQUIRED", message: "The browser session expired." }, 401)
      : jsonResponse(clone(snapshot));
    if (path === "/api/v2/operations/refresh" && method === "POST") {
      if (failNextOperationsRefresh) {
        failNextOperationsRefresh = false;
        return jsonResponse({ code: "MONITOR_REFRESH_FAILED", message: "Current state could not be refreshed." }, 503);
      }
      return jsonResponse(clone(snapshot));
    }
    if (path.startsWith("/api/v2/logs?") && method === "GET") return jsonResponse({
      schema: 1,
      generatedAt: snapshot.generatedAt,
      storage: { state: "healthy", persistent: true, writable: true, totalBytes: 0, maximumBytes: 20 * 1024 * 1024, retentionDays: 14, lastWriteAt: snapshot.generatedAt, issueCodes: [] },
      entries: clone(snapshot.events),
      nextCursor: null
    });
    if (path === "/api/v2/actions/portainer/container" && method === "POST") return jsonResponse({ ok: true, provider: "portainer", operation: "restart" });
    if (path === "/api/v2/sessions") return jsonResponse({ currentSessionId: "", sessions: [] });
    return jsonResponse({ code: "NOT_FOUND", message: "Unexpected test route." }, 404);
  }, "portainer-infrastructure");
  environment.localStorageValues.set("helmsman.workspace", "infrastructure");
  environment.location.hash = "#/portainer";
  await importShell(environment);
  await waitFor(() => environment.main.innerHTML.includes("portainer-infrastructure"), "Portainer infrastructure route");
  const markup = environment.main.innerHTML;
  assert.ok(environment.infrastructureGlobalNav.every((element) => !element.hidden), "global Infrastructure navigation must remain visible with Portainer configured");
  assert.ok(environment.proxmoxNav.every((element) => element.hidden), "Portainer alone must not reveal Proxmox-specific navigation");
  assert.ok(environment.portainerNav.every((element) => !element.hidden), "a saved Portainer connection must reveal Portainer navigation even while its live state is degraded");
  assert.equal(environment.elements.get("#monitor-summary").attributes.get("href"), undefined);
  assert.equal(
    environment.elements.get("#monitor-summary").attributes.get("aria-label"),
    "Open infrastructure incidents. Connection health: Connected. Service health: Degraded."
  );
  assert.equal(environment.elements.get("#page-title").textContent, "Portainer");
  assert.match(markup, /<img class="service-brand-icon service-brand-icon--portainer" src="\.\/assets\/services\/portainer\.svg"/u, "Portainer views must use the bundled Portainer mark");
  assert.match(markup, /Container Control/u);
  assert.match(markup, /Portainer 2\.45\.0/u);
  assert.match(markup, /Connected · Degraded/u, "a container-environment 403 must not erase verified Portainer identity");
  assert.match(markup, /Authenticated user lacks permission for this capability or environment · FORBIDDEN · HTTP 403/u, "a Portainer environment 403 must be identified as an authorization failure");
  assert.match(markup, /<details class="portainer-environment-fold" data-portainer-environment="[^"]+"/u, "each Portainer environment must fold open on its own");
  assert.match(markup, /class="portainer-container-row is-down"/u);
  assert.match(markup, /class="portainer-environment-fold__body" role="group" aria-labelledby="portainer-environment-0"/u, "containers must sit inside their environment's fold");
  assert.match(markup, /id="portainer-environment-0">Docker host &lt;img/u, "an environment fold must name its environment, escaped");
  assert.match(markup, /class="portainer-container-identity"/u);
  assert.match(markup, /class="portainer-container-placement"[\s\S]*?>Stack</u);
  assert.match(markup, /class="portainer-container-runtime"[\s\S]*?>Runtime</u);
  assert.match(markup, /class="portainer-container-ports"[\s\S]*?>Ports<[\s\S]*?443 → 443\/tcp/u);
  assert.match(markup, /8080\/tcp · internal/u, "private-only container ports must be identified as internal");
  assert.equal((markup.match(/443 → 443\/tcp/gu) || []).length, 1, "duplicate Portainer port mappings must render once");
  assert.match(markup, /class="filter-result-count">1 result/u);
  assert.doesNotMatch(markup, /<table class="portainer-table"/u, "Portainer containers must not use the oversized fixed-width table");
  assert.match(markup, /class="portainer-stack-card"/u);
  assert.match(markup, /Stopped and exited containers are informational/u);
  assert.match(markup, /Guarded container controls/u);
  assert.match(markup, /data-action="run-portainer-control"[^>]+data-control-operation="restart"/u);
  assert.match(markup, /data-action="run-portainer-control"[^>]+data-control-operation="stop"/u);
  assert.match(markup, /Docker host &lt;img src=x onerror=&quot;portainer-environment-xss&quot;&gt;/u);
  assert.match(markup, /reverse-proxy &lt;script&gt;portainer-container-xss&lt;\/script&gt;/u);
  assert.doesNotMatch(markup, /<script>portainer-container-xss<\/script>|<img src=x onerror="portainer-environment-xss">/u);
  assert.doesNotMatch(`${markup}${environment.elements.get("#modal-layer").innerHTML}`, new RegExp(hiddenToken, "u"));

  const containerSearch = new FakeElement({ id: "portainer-container-search" });
  containerSearch.dataset.portainerFilter = "search";
  containerSearch.value = "no-container-matches-this";
  await environment.dispatchDocument("input", { target: containerSearch });
  await waitFor(() => environment.elements.get("#filter-announcer").textContent === "0 container results", "persistent Portainer filter announcement");
  containerSearch.value = "";
  await environment.dispatchDocument("input", { target: containerSearch });
  await waitFor(() => environment.elements.get("#filter-announcer").textContent === "1 container result", "restored Portainer filter announcement");

  const restartContainer = new FakeElement({ id: "restart-portainer-container" });
  restartContainer.dataset.action = "run-portainer-control";
  restartContainer.dataset.portainerContainerKey = `${serviceId}:1:${containerId}`;
  restartContainer.dataset.controlOperation = "restart";
  restartContainer.dataset.controlKey = `portainer:${serviceId}:1:${containerId}:restart`;
  restartContainer.closest = (selector) => selector === "[data-action]" ? restartContainer : null;
  const refreshesBeforeContainerAction = environment.requestLog.filter(({ path }) => path === "/api/v2/operations/refresh").length;
  failNextOperationsRefresh = true;
  const pendingContainerAction = environment.dispatchDocument("click", { target: restartContainer });
  await waitFor(() => environment.confirmationLayer.classList.contains("is-open"), "Portainer action confirmation");
  assert.match(environment.confirmationLayer.innerHTML, /Restart reverse-proxy/u, "a Portainer mutation must use the in-app confirmation");
  assert.equal(environment.document.activeElement, environment.confirmationCancel, "the safe Cancel choice must receive initial focus");
  assert.equal(environment.elements.get("#app").inert, true, "the app must be inert while a confirmation is open");
  environment.confirmationApprove.focus();
  let tabWrapped = false;
  await environment.dispatchWindow("keydown", { key: "Tab", preventDefault() { tabWrapped = true; } });
  assert.equal(tabWrapped, true, "Tab must wrap from the final confirmation control");
  assert.equal(environment.document.activeElement, environment.confirmationCancel);
  let reverseTabWrapped = false;
  await environment.dispatchWindow("keydown", { key: "Tab", shiftKey: true, preventDefault() { reverseTabWrapped = true; } });
  assert.equal(reverseTabWrapped, true, "Shift+Tab must wrap from the first confirmation control");
  assert.equal(environment.document.activeElement, environment.confirmationApprove);
  const duplicateContainerAction = environment.dispatchDocument("click", { target: restartContainer });
  await duplicateContainerAction;
  assert.equal(environment.requestLog.some(({ path }) => path === "/api/v2/actions/portainer/container"), false, "repeated clicks must not bypass the pending confirmation");
  await environment.dispatchDocument("click", { target: environment.confirmationApprove });
  await pendingContainerAction;
  const restartCall = environment.requestLog.find(({ path }) => path === "/api/v2/actions/portainer/container");
  assert.ok(restartCall, "the confirmed Portainer action must use the bounded local action route");
  assert.deepEqual(JSON.parse(restartCall.options.body), {
    serviceId,
    environmentId: 1,
    containerId,
    operation: "restart",
    targetRevision: serviceId
  });
  assert.equal(restartCall.options.headers.get("X-Helmsman-CSRF"), "portainer-csrf");
  assert.equal(
    environment.requestLog.filter(({ path }) => path === "/api/v2/operations/refresh").length,
    refreshesBeforeContainerAction + 1,
    "a Portainer control attempt must refresh current evidence before unlocking actions"
  );
  assert.match(environment.main.innerHTML, /data-action="run-portainer-control"[^>]+disabled[^>]*>Refresh required</u, "an accepted action must remain locked when its evidence refresh fails");
  assert.match(environment.main.innerHTML, /aria-label="Refresh required: reverse-proxy/u, "assistive text must expose the refresh-required action state");
  const actionCallsBeforeLockedRetry = environment.requestLog.filter(({ path }) => path === "/api/v2/actions/portainer/container").length;
  await environment.dispatchDocument("click", { target: restartContainer });
  assert.equal(
    environment.requestLog.filter(({ path }) => path === "/api/v2/actions/portainer/container").length,
    actionCallsBeforeLockedRetry,
    "a stale control retry must stay blocked until fresh evidence arrives"
  );
  const manualRefresh = new FakeElement({ id: "refresh-after-action-failure" });
  manualRefresh.dataset.action = "refresh-live";
  manualRefresh.closest = (selector) => selector === "[data-action]" ? manualRefresh : null;
  await environment.dispatchDocument("click", { target: manualRefresh });
  await waitFor(() => !environment.main.innerHTML.includes("Refresh required"), "post-action refresh lock release");
  assert.doesNotMatch(environment.main.innerHTML, /Refresh required/u, "a later successful refresh must release the local action lock");

  const actionCallsBeforeStaleApproval = environment.requestLog.filter(({ path }) => path === "/api/v2/actions/portainer/container").length;
  const staleContainerAction = environment.dispatchDocument("click", { target: restartContainer });
  await waitFor(() => environment.confirmationLayer.classList.contains("is-open"), "stale Portainer action confirmation");
  snapshot.infrastructure.services[0].inventory.containers[0].state = "exited";
  snapshot.infrastructure.services[0].inventory.containers[0].status = "Exited (0) moments ago";
  const snapshotsBeforeStaleApproval = environment.requestLog.filter(({ path }) => path === "/api/v2/operations/snapshot").length;
  await environment.intervalCallbacks.at(-1)();
  await waitFor(
    () => environment.requestLog.filter(({ path }) => path === "/api/v2/operations/snapshot").length === snapshotsBeforeStaleApproval + 1,
    "Portainer state change during confirmation"
  );
  await environment.dispatchDocument("click", { target: environment.confirmationApprove });
  await staleContainerAction;
  assert.equal(
    environment.requestLog.filter(({ path }) => path === "/api/v2/actions/portainer/container").length,
    actionCallsBeforeStaleApproval,
    "an action that becomes invalid while the confirmation is open must not dispatch"
  );

  environment.location.hash = "#/overview";
  await environment.dispatchWindow("hashchange", { type: "hashchange" });
  assert.match(environment.main.innerHTML, /id="infrastructure-overview"/u);
  assert.match(environment.main.innerHTML, /class="page operations-page infrastructure-page infrastructure-bento has-single-provider"/u);
  assert.match(environment.main.innerHTML, /infrastructure-assessment-card/u);
  assert.match(environment.main.innerHTML, /infrastructure-portainer-card/u);
  assert.match(environment.main.innerHTML, /infrastructure-incidents-card/u);
  assert.match(environment.main.innerHTML, /Portainer servers[\s\S]*Container Control/u, "Overview must show a configured Portainer server");
  assert.match(environment.main.innerHTML, /data-action="open-portainer-overview"/u, "the Portainer bento card must retain filtered inventory navigation");
  assert.doesNotMatch(environment.main.innerHTML, /Proxmox environments|Infrastructure signals|Connect and discover|Connect Portainer/u, "Portainer-only Overview must omit unconfigured Proxmox and setup prompts");
  assert.doesNotMatch(environment.main.innerHTML, new RegExp(hiddenToken, "u"));
  const overviewWritesBeforeStateChange = environment.main.markupWrites;
  const snapshotsBeforeOverviewStateChange = environment.requestLog.filter(({ path }) => path === "/api/v2/operations/snapshot").length;
  snapshot.infrastructure.services[0].state = "healthy";
  await environment.intervalCallbacks.at(-1)();
  await waitFor(
    () => environment.requestLog.filter(({ path }) => path === "/api/v2/operations/snapshot").length === snapshotsBeforeOverviewStateChange + 1,
    "Portainer Overview state refresh"
  );
  assert.ok(environment.main.markupWrites > overviewWritesBeforeStateChange, "Portainer state changes must repaint the combined Infrastructure Overview");
  assert.match(environment.main.innerHTML, /Healthy read-only connection/u);
  const overviewPortainerLink = new FakeElement({ id: "overview-portainer" });
  overviewPortainerLink.dataset.action = "open-portainer-overview";
  overviewPortainerLink.dataset.portainerOverviewId = serviceId;
  overviewPortainerLink.closest = (selector) => selector === "[data-action]" ? overviewPortainerLink : null;
  let portainerNavigationPrevented = false;
  await environment.dispatchDocument("click", {
    target: overviewPortainerLink,
    preventDefault() { portainerNavigationPrevented = true; }
  });
  assert.equal(portainerNavigationPrevented, true, "the filtered Portainer navigation must handle its own anchor transition");
  assert.equal(environment.location.hash, "#/portainer");
  await environment.dispatchWindow("hashchange", { type: "hashchange" });
  assert.match(environment.main.innerHTML, new RegExp(`<option value="${serviceId}" selected`, "u"), "a clicked Portainer Overview row must select that server's inventory");
  snapshot.infrastructure.services[0].state = "degraded";
  environment.location.hash = "#/connectors";
  await environment.dispatchWindow("hashchange", { type: "hashchange" });
  assert.match(environment.main.innerHTML, /data-connector-provider="proxmox"[\s\S]*Available/u, "Connectors must expose the available Proxmox provider");
  assert.match(environment.main.innerHTML, /Container Control/u, "Connectors must include the current Portainer connection");
  assert.match(environment.main.innerHTML, /Add server/u);
  assert.doesNotMatch(environment.main.innerHTML, new RegExp(hiddenToken, "u"));
  const snapshotsBeforeConnectorStateSync = environment.requestLog.filter(({ path }) => path === "/api/v2/operations/snapshot").length;
  await environment.intervalCallbacks.at(-1)();
  await waitFor(
    () => environment.requestLog.filter(({ path }) => path === "/api/v2/operations/snapshot").length === snapshotsBeforeConnectorStateSync + 1,
    "Portainer connector state sync"
  );
  assert.match(environment.main.innerHTML, /Connected · Degraded/u);
  const connectorWritesBeforeInventoryOnlyPoll = environment.main.markupWrites;
  snapshot.infrastructure.services[0].inventory.containers[0].status = "Up 3 hours";
  const snapshotsBeforeInventoryOnlyPoll = environment.requestLog.filter(({ path }) => path === "/api/v2/operations/snapshot").length;
  await environment.intervalCallbacks.at(-1)();
  await waitFor(
    () => environment.requestLog.filter(({ path }) => path === "/api/v2/operations/snapshot").length === snapshotsBeforeInventoryOnlyPoll + 1,
    "Portainer inventory-only connector poll"
  );
  assert.equal(environment.main.markupWrites, connectorWritesBeforeInventoryOnlyPoll, "inventory-only polling must not replace the Connectors DOM");
  environment.location.hash = "#/portainer";
  await environment.dispatchWindow("hashchange", { type: "hashchange" });

  const editConnection = new FakeElement({ id: "edit-portainer" });
  editConnection.dataset.action = "open-portainer-service";
  editConnection.dataset.portainerServiceId = serviceId;
  editConnection.closest = (selector) => selector === "[data-action]" ? editConnection : null;
  await environment.dispatchDocument("click", { target: editConnection });
  const modal = environment.elements.get("#modal-layer");
  assert.match(modal.innerHTML, /id="portainer-form"/u);
  assert.match(modal.innerHTML, /name="accessToken" type="password" autocomplete="new-password"/u);
  assert.match(modal.innerHTML, /Blank keeps the saved token/u);
  assert.match(modal.innerHTML, /data-action="test-portainer-service">Test connection/u);
  assert.match(modal.innerHTML, /data-action="delete-portainer-service"/u);
  assert.match(modal.innerHTML, /GET-only checks/u);
  assert.doesNotMatch(modal.innerHTML, new RegExp(hiddenToken, "u"));
  const closeConnection = new FakeElement({ id: "close-portainer" });
  closeConnection.dataset.action = "close-modal";
  closeConnection.closest = (selector) => selector === "[data-action]" ? closeConnection : null;
  await environment.dispatchDocument("click", { target: closeConnection });
  assert.equal(modal.innerHTML, "", "closing Portainer must remove its token field from the DOM");

  environment.location.hash = "#/incidents";
  await environment.dispatchWindow("hashchange", { type: "hashchange" });
  assert.match(environment.main.innerHTML, /Container Control · Environment 1/u);
  assert.match(environment.main.innerHTML, /CONTAINERS_UNHEALTHY/u);
  assert.match(environment.main.innerHTML, /reverse-proxy is unhealthy/u);

  environment.location.hash = "#/logs";
  await environment.dispatchWindow("hashchange", { type: "hashchange" });
  assert.match(environment.main.innerHTML, /Container Control · environment-1/u, "Logs must resolve a Portainer monitor id to its configured display name");
  assert.doesNotMatch(environment.main.innerHTML, new RegExp(`portainer-${serviceId}`, "u"));

  const mediaSwitch = environment.workspaceButtons.find((button) => button.dataset.workspace === "media");
  mediaSwitch.closest = (selector) => selector === "[data-action]" ? mediaSwitch : null;
  await environment.dispatchDocument("click", { target: mediaSwitch });
  assert.equal(environment.location.hash, "#/logs", "switching workspaces must preserve shared Logs");
  environment.location.hash = "#/health";
  await environment.dispatchWindow("hashchange", { type: "hashchange" });
  assert.doesNotMatch(environment.main.innerHTML, /Container Control|CONTAINERS_UNHEALTHY|reverse-proxy is unhealthy/u, "Media Health must not render Portainer incidents");
  environment.location.hash = "#/portainer";
  await environment.dispatchWindow("hashchange", { type: "hashchange" });
  // A link to an Infrastructure page opens that page in its own workspace
  // instead of being rewritten to the current workspace's Overview.
  assert.equal(environment.location.hash, "#/portainer", "an Infrastructure-only Portainer link must keep its page");
  assert.match(environment.main.innerHTML, /Container Control/u, "a Portainer link opened from Media must switch to Infrastructure");
  await environment.dispatchDocument("click", { target: mediaSwitch });

  snapshot.infrastructure.services[0].inventory.containers[0].state = "running";
  snapshot.infrastructure.services[0].inventory.containers[0].status = "Up 3 hours (healthy)";
  const snapshotsBeforeSessionExpiry = environment.requestLog.filter(({ path }) => path === "/api/v2/operations/snapshot").length;
  await environment.intervalCallbacks.at(-1)();
  await waitFor(
    () => environment.requestLog.filter(({ path }) => path === "/api/v2/operations/snapshot").length === snapshotsBeforeSessionExpiry + 1,
    "fresh Portainer state before session-expiry confirmation"
  );
  const infrastructureSwitch = environment.workspaceButtons.find((button) => button.dataset.workspace === "infrastructure");
  infrastructureSwitch.closest = (selector) => selector === "[data-action]" ? infrastructureSwitch : null;
  await environment.dispatchDocument("click", { target: infrastructureSwitch });
  environment.location.hash = "#/portainer";
  await environment.dispatchWindow("hashchange", { type: "hashchange" });
  const actionCallsBeforeExpiry = environment.requestLog.filter(({ path }) => path === "/api/v2/actions/portainer/container").length;
  const expiredAction = environment.dispatchDocument("click", { target: restartContainer });
  await waitFor(() => environment.confirmationLayer.classList.contains("is-open"), "confirmation awaiting session expiry");
  sessionExpired = true;
  await environment.intervalCallbacks.at(-1)();
  await expiredAction;
  assert.equal(environment.confirmationLayer.classList.contains("is-open"), false, "session expiry must close a pending confirmation");
  assert.equal(environment.elements.get("#app").inert, false, "session expiry must release the authenticated shell");
  assert.equal(environment.elements.get("#modal-layer").classList.contains("is-open"), false);
  assert.equal(environment.elements.get("#drawer-layer").classList.contains("is-open"), false);
  assert.match(environment.main.innerHTML, /Sign in with Jellyfin/u, "an expired browser must return to the Jellyfin login gate");
  assert.equal(
    environment.requestLog.filter(({ path }) => path === "/api/v2/actions/portainer/container").length,
    actionCallsBeforeExpiry,
    "approval cannot dispatch after the browser session expires"
  );
}

async function authenticatedRuntimeContract() {
  const csrfToken = "runtime-csrf-token";
  const currentSessionId = "11111111-1111-4111-8111-111111111111";
  const otherSessionId = "22222222-2222-4222-8222-222222222222";
  const hostileSessionName = 'Kitchen <img src=x onerror="session-xss">';
  const hostileSessionOrigin = 'http://kitchen.test/\"><svg/onload=session-xss>';
  const hostileHeadline = '<img src=x onerror="alert(1)">';
  const hostileSummary = "Seerr failed </h3><script>alert(1)</script>";
  const hostileReportSource = 'IndexerCheck </small><img src=x onerror="runtime-report-source-xss">';
  const hostileReportMessage = "1337x unavailable <script>runtime-report-message-xss</script>";
  const serviceReports = Array.from({ length: 14 }, (_value, index) => ({
    severity: index === 0 ? "error" : "warning",
    source: index === 0 ? hostileReportSource : `IndexerCheck${index + 1}`,
    message: index === 0 ? hostileReportMessage : `Indexer report ${index + 1}`
  }));
  const config = {
    policy: { allowedCidrs: ["10.44.1.20/32"], allowPublicHttps: false },
    services: [
      {
        id: "jellyfin",
        name: "Jellyfin",
        role: "Library and playback",
        url: "http://10.44.1.20:8096",
        configured: true,
        authMode: "token",
        credentialConfigured: true,
        credentialLabel: "API token",
        credentialHint: "Use a dedicated token.",
        monitoringEnabled: true
      },
      {
        id: "seerr",
        name: "Seerr",
        role: "Discovery and requests",
        url: "http://10.44.1.30:5055",
        configured: true,
        authMode: "apiKey",
        credentialConfigured: true,
        credentialLabel: "API key",
        credentialHint: "Use a dedicated key.",
        authOptions: [
          {
            id: "apiKey",
            label: "API key",
            input: "secret",
            credentialLabel: "API key",
            hint: "Use the global API key from Seerr Settings > General."
          },
          {
            id: "login",
            label: "Email + password",
            input: "login",
            identityLabel: "Seerr account email",
            hint: "Requires Seerr local sign-in. Helmsman stores only the resulting encrypted session and discards the password."
          }
        ],
        monitoringEnabled: true
      }
    ]
  };
  const snapshot = {
    version: 1,
    generatedAt: "2026-09-12T21:09:14.000Z",
    overall: {
      state: "limited",
      headline: hostileHeadline,
      summary: "Core requests work, but discovery is limited.",
      serviceCount: 2,
      affectedServiceCount: 1,
      openIncidentCount: 1
    },
    services: [
      {
        id: "jellyfin",
        label: "Jellyfin",
        state: "limited",
        connectionState: "connected",
        latencyMs: 42,
        checkedAt: "2026-09-12T21:09:14.000Z",
        checks: [
          { id: "identity", state: "healthy", checkedAt: "2026-09-12T21:09:14.000Z" },
          { id: "system", state: "limited", code: "HTTP_ERROR", checkedAt: "2026-09-12T21:09:14.000Z" }
        ]
      },
      {
        id: "seerr",
        label: "Seerr",
        state: "healthy",
        latencyMs: 81,
        checkedAt: "2026-09-12T21:09:14.000Z",
        checks: [
          { id: "requestcounts", state: "healthy", checkedAt: "2026-09-12T21:09:14.000Z" },
          { id: "trending", state: "limited", checkedAt: "2026-09-12T21:09:14.000Z", reports: serviceReports }
        ]
      }
    ],
    pipeline: {
      state: "limited",
      stages: [
        { id: "requests", label: "Requests", state: "healthy", serviceCount: 1, failingCheckCount: 0, metrics: { waiting: 1 } },
        { id: "search", label: "Search", state: "limited", serviceCount: 1, failingCheckCount: 1, metrics: {} }
      ]
    },
    incidents: {
      open: [{ service: "seerr", capability: "trending", state: "limited", impact: "optional", code: "HTTP_ERROR", httpStatus: 500, summary: hostileSummary, firstSeen: "2026-09-12T21:00:00.000Z", lastSeen: "2026-09-12T21:09:14.000Z", occurrenceCount: 7 }],
      recent: []
    },
    workload: { pendingRequests: 1, downloading: 2, stalled: 0 },
    events: []
  };

  const environment = installFakeBrowser(({ path, options }) => {
    if (path === "/api/v2/status") {
      return jsonResponse({
        setupRequired: false,
        authenticated: true,
        authentication: { provider: "jellyfin", configured: true, ownerName: "Avery", legacyAccessKeyAvailable: false },
        csrfToken,
        session: { id: currentSessionId, name: "Runtime Browser" },
        storage: { credentialsEncrypted: true, externalKey: false }
      });
    }
    if (path === "/api/v2/config" && String(options.method || "GET") === "GET") return jsonResponse(clone(config));
    if (path === "/api/v2/operations/snapshot") return jsonResponse(clone(snapshot));
    if (path === "/api/v2/operations/refresh") return jsonResponse(clone(snapshot));
    if (path === "/api/v2/sessions" && String(options.method || "GET") === "GET") {
      return jsonResponse({
        currentSessionId,
        sessions: [
          {
            id: otherSessionId,
            name: hostileSessionName,
            origin: hostileSessionOrigin,
            createdAt: "2026-09-12T20:00:00.000Z",
            expiresAt: "2027-09-12T20:00:00.000Z"
          },
          {
            id: currentSessionId,
            name: "Runtime Browser",
            origin: "http://127.0.0.1:4180",
            createdAt: "2026-09-12T21:00:00.000Z",
            expiresAt: "2027-09-12T21:00:00.000Z"
          }
        ]
      });
    }
    if (path === `/api/v2/sessions/${otherSessionId}` && String(options.method || "GET") === "DELETE") {
      return new Response(null, { status: 204 });
    }
    if (path === "/api/v2/session" && options.method === "DELETE") {
      return new Response(null, { status: 204 });
    }
    return jsonResponse({ code: "NOT_FOUND", message: "Unexpected test route." }, 404);
  }, "authenticated");

  await importShell(environment);
  await waitFor(() => environment.main.innerHTML.includes("operations-page"), "operations Overview");

  assert.ok(environment.requestLog.some(({ path }) => path === "/api/v2/config"), "authenticated startup must request configuration");
  assert.ok(environment.requestLog.some(({ path }) => path === "/api/v2/operations/snapshot"), "authenticated startup must request the operations snapshot");
  assert.ok(environment.requestLog.some(({ path }) => path === "/api/v2/sessions"), "authenticated startup must request authorized browser sessions");
  assert.match(environment.main.innerHTML, /media-home-bento has-promoted-downloads/u, "Overview must retain the redesigned bento before the first media payload arrives");
  assert.doesNotMatch(environment.main.innerHTML, /data-home-slot="continue-watching"/u, "Overview must not invent Continue Watching content");
  assert.equal((environment.main.innerHTML.match(/data-home-promoted="true"/gu) || []).length, 1, "Downloads must occupy the lead slot exactly once when resume data is absent");
  assert.doesNotMatch(environment.main.innerHTML, /media-home-search|media-home-metrics|Now playing|Upcoming/u, "Overview must omit the former search, KPI, Now Playing, and Upcoming surfaces");
  assert.match(environment.main.innerHTML, /data-home-slot="requests-and-warnings"[\s\S]*?data-overview-incident-id=/u, "Requests & warnings must include current Media incidents");
  assert.match(environment.main.innerHTML, /Service warning[\s\S]*?Seerr/u, "an upstream warning must remain visible in the Overview feed");
  assert.doesNotMatch(environment.main.innerHTML, /<script>alert\(1\)<\/script>/u, "Overview incidents must escape hostile upstream text");
  for (const stage of ["requested", "monitored", "downloading", "imported", "available"]) {
    assert.match(environment.main.innerHTML, new RegExp(`data-overview-lifecycle-id="${stage}"`, "u"), `Overview must render the ${stage} lifecycle stage without a media payload`);
  }
  assert.match(environment.main.innerHTML, /data-home-slot="recently-added"[\s\S]*?<h2[^>]*>Recently added<\/h2>/u, "Overview must retain the Recently added shelf and its empty state");
  assert.match(environment.main.innerHTML, /aria-label="Jellyfin connection health: Connected"/u);
  assert.match(environment.main.innerHTML, /aria-label="Jellyfin service health: Limited"/u);
  assert.match(environment.main.innerHTML, /Connection health[\s\S]*Connected/u, "the Overview must show verified connection health separately");
  assert.match(environment.main.innerHTML, /Service health[\s\S]*Limited/u, "the Overview must show upstream service health separately");
  assert.equal(
    environment.elements.get("#monitor-summary").attributes.get("aria-label"),
    "Open media health. Connection health: Unverified. Service health: Limited."
  );
  assert.equal(environment.monitorNodes.connectionState.textContent, "Unverified");
  assert.equal(environment.monitorNodes.serviceState.textContent, "Limited");
  assert.equal(environment.elements.get("#monitor-summary").markupWrites, 0, "the advisory must update without replacing its DOM");

  environment.location.hash = "#/health";
  await environment.dispatchWindow("hashchange", { type: "hashchange" });
  assert.match(environment.main.innerHTML, /operations-overall/u, "Media Health must retain the detailed operations assessment");
  assert.doesNotMatch(environment.main.innerHTML, /<img src=x/u, "hostile API headings must not create elements");
  assert.doesNotMatch(environment.main.innerHTML, /<script>alert\(1\)<\/script>/u, "hostile incident text must not create scripts");
  assert.match(environment.main.innerHTML, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/u);
  assert.match(environment.main.innerHTML, /&lt;\/h3&gt;&lt;script&gt;alert\(1\)&lt;\/script&gt;/u);
  assert.match(environment.main.innerHTML, /Reported by Seerr/u, "the Overview must identify the service that supplied report details");
  assert.match(environment.main.innerHTML, /1337x unavailable &lt;script&gt;runtime-report-message-xss&lt;\/script&gt;/u);
  assert.match(environment.main.innerHTML, /IndexerCheck &lt;\/small&gt;&lt;img src=x onerror=&quot;runtime-report-source-xss&quot;&gt;/u);
  assert.doesNotMatch(environment.main.innerHTML, /<script>runtime-report-message-xss<\/script>|<img src=x onerror="runtime-report-source-xss">/u);
  assert.equal(
    (environment.main.innerHTML.match(/class="operations-report is-/gu) || []).length,
    12,
    "the Overview must not render more than twelve reports for a check"
  );

  environment.location.hash = "#/incidents";
  await environment.dispatchWindow("hashchange", { type: "hashchange" });
  assert.match(environment.main.innerHTML, /Reported by Seerr/u, "the Incidents page must include correlated service reports");
  assert.match(environment.main.innerHTML, /1337x unavailable &lt;script&gt;runtime-report-message-xss&lt;\/script&gt;/u);
  assert.doesNotMatch(environment.main.innerHTML, /<script>runtime-report-message-xss<\/script>/u);

  environment.location.hash = "#/services";
  await environment.dispatchWindow("hashchange", { type: "hashchange" });
  assert.match(environment.main.innerHTML, /service-grid-v5/u, "the Services route must render its configured services");
  assert.match(environment.main.innerHTML, /Credential saved/u);
  assert.match(environment.main.innerHTML, /Connected · Limited health/u, "operational warnings must not hide a verified connection");
  assert.match(environment.main.innerHTML, /Credential not verified/u, "a healthy public-only check must not imply credential success");

  const seerrOpener = {
    dataset: { action: "open-service", serviceId: "seerr" },
    closest(selector) {
      return selector === "[data-action]" ? this : null;
    }
  };
  await environment.dispatchDocument("click", { target: seerrOpener });
  const modal = environment.elements.get("#modal-layer");
  assert.match(modal.innerHTML, /value="apiKey"[^>]*checked/u);
  assert.match(modal.innerHTML, /Email \+ password/u);
  assert.match(modal.innerHTML, /Seerr account email/u);
  assert.match(modal.innerHTML, /name="username" type="email" autocomplete="username"/u);
  assert.match(modal.innerHTML, /Requires Seerr local sign-in/u);
  assert.match(modal.innerHTML, /password is discarded immediately/u);
  assert.match(modal.innerHTML, /health-dot is-stale[^>]*data-monitor-dot/u, "unverified authentication must not use a healthy dot");
  assert.match(modal.innerHTML, /Credential not verified/u);
  assert.match(modal.innerHTML, /Reported by Seerr/u, "the service dialog must show its latest upstream reports");
  assert.match(modal.innerHTML, /1337x unavailable &lt;script&gt;runtime-report-message-xss&lt;\/script&gt;/u);
  assert.doesNotMatch(modal.innerHTML, /<script>runtime-report-message-xss<\/script>/u);
  assert.doesNotMatch(modal.innerHTML, /name="clearCredential"/u, "configured Seerr must not offer an invalid credential-clear action");
  const modalCloser = {
    dataset: { action: "close-modal" },
    closest(selector) {
      return selector === "[data-action]" ? this : null;
    }
  };
  await environment.dispatchDocument("click", { target: modalCloser });

  snapshot.services[1].connectionState = "auth_required";
  snapshot.services[1].state = "down";
  snapshot.services[1].checks = [{
    id: "identity",
    state: "auth_required",
    code: "AUTH_REQUIRED",
    httpStatus: 401,
    checkedAt: snapshot.generatedAt
  }];
  await environment.intervalCallbacks.at(-1)();
  assert.match(
    environment.main.innerHTML,
    /health-dot is-auth-required[\s\S]*Authentication required/u,
    "an explicit authentication failure must use the red authentication state"
  );

  environment.location.hash = "#/settings";
  await environment.dispatchWindow("hashchange", { type: "hashchange" });
  assert.match(environment.main.innerHTML, /settings-page-v5/u, "the Settings route must render the security controls");
  assert.match(environment.main.innerHTML, /Allowed service networks/u);
  assert.match(environment.main.innerHTML, /name="networkMode" type="radio" value="manual"[^>]*checked/u, "saved CIDRs must reopen in manual mode");
  assert.match(environment.main.innerHTML, /name="allowedCidrs"[^>]*required/u, "manual mode must require its CIDR textarea");
  assert.doesNotMatch(environment.main.innerHTML, /name="allowedCidrs"[^>]*disabled/u, "manual mode must enable its CIDR textarea");
  assert.match(environment.main.innerHTML, /Jellyfin owner authentication/u);
  assert.match(environment.main.innerHTML, /Avery enrolled/u);
  assert.doesNotMatch(environment.main.innerHTML, /id="jellyfin-enroll-form"/u, "an enrolled owner must not be replaceable through the enrollment-only endpoint");
  assert.match(environment.main.innerHTML, /data-action="refresh-sessions"/u);
  assert.doesNotMatch(environment.main.innerHTML, /data-action="rotate-access-key"|Server ID|User ID/iu);
  assert.doesNotMatch(environment.main.innerHTML, /Create browser invite|one-time browser invite/iu);
  assert.match(environment.main.innerHTML, /Authorized browsers/u);
  assert.match(environment.main.innerHTML, /data-current-session="true"/u, "the active session must be marked structurally");
  assert.match(environment.main.innerHTML, /Current browser/u, "the active session must have a visible label");
  assert.match(environment.main.innerHTML, /Kitchen &lt;img src=x onerror=&quot;session-xss&quot;&gt;/u);
  assert.match(environment.main.innerHTML, /http:\/\/kitchen\.test\/&quot;&gt;&lt;svg\/onload=session-xss&gt;/u);
  assert.doesNotMatch(environment.main.innerHTML, /<svg\/onload=session-xss>/u, "session metadata must not create elements");
  // Settings sections are tabs; About is its own tab.
  const openSettingsTab = async (id) => {
    const tab = new FakeElement({ id: `settings-tab-${id}` });
    tab.dataset.action = "settings-tab";
    tab.dataset.settingsTab = id;
    tab.closest = (selector) => (selector === "[data-action]" ? tab : null);
    await environment.dispatchDocument("click", { target: tab });
  };
  assert.match(environment.main.innerHTML, /role="tablist" aria-label="Settings sections"/u, "Settings must offer its sections as tabs");
  assert.match(environment.main.innerHTML, /id="settings-tab-access" aria-selected="true"/u, "Access is the default Settings tab");
  await openSettingsTab("about");
  assert.match(environment.main.innerHTML, /id="settings-tab-about" aria-selected="true"/u);
  assert.match(environment.main.innerHTML, /<nav class="button-row app-version-v5__links" aria-label="Helmsman project resources">/u, "Settings About must label its project links");
  for (const [label, href, accessibleName] of [
    ["Source", "https://github.com/nunesg130-boop/helmsman", "Source code"],
    ["AGPL-3.0 License", "https://github.com/nunesg130-boop/helmsman/blob/main/LICENSE", "AGPL-3.0 license"],
    ["Third-party icon notices", "https://github.com/nunesg130-boop/helmsman/blob/main/assets/services/THIRD_PARTY_NOTICES.md", "Third-party icon notices"]
  ]) {
    const escapedHref = href.replaceAll(".", "[.]").replaceAll("/", "\\/");
    assert.match(
      environment.main.innerHTML,
      new RegExp(`<a class="button button--compact" href="${escapedHref}" target="_blank" rel="noopener noreferrer" aria-label="${accessibleName} \\(opens in a new tab\\)">${label}<\\/a>`, "u"),
      `${label} must render as the fixed accessible new-tab destination`
    );
  }

  await openSettingsTab("access");
  assert.match(environment.main.innerHTML, /Authorized browsers/u, "switching back restores the Access tab");

  // Restore the incident's current capability after the authentication-state
  // exercise so report content remains part of the structural fingerprint.
  snapshot.services[1].connectionState = "connected";
  snapshot.services[1].state = "limited";
  snapshot.services[1].checks = [
    { id: "requestcounts", state: "healthy", checkedAt: snapshot.generatedAt },
    { id: "trending", state: "limited", checkedAt: snapshot.generatedAt, reports: serviceReports }
  ];
  const snapshotsBeforeRestore = environment.requestLog.filter(
    ({ path }) => path === "/api/v2/operations/snapshot"
  ).length;
  await environment.intervalCallbacks.at(-1)();
  await waitFor(
    () => environment.requestLog.filter(({ path }) => path === "/api/v2/operations/snapshot").length === snapshotsBeforeRestore + 1,
    "restored report snapshot"
  );
  environment.location.hash = "#/health";
  await environment.dispatchWindow("hashchange", { type: "hashchange" });

  // The fake DOM does not parse innerHTML, so register the live nodes that the
  // runtime patches between structural renders.
  const assessmentTime = new FakeElement();
  assessmentTime.textContent = "Sep 12, 9:09 PM";
  environment.main.registerSelector(".operations-overall__facts > div:nth-child(3) dd time", assessmentTime);
  const occurrenceEvidence = new FakeElement();
  occurrenceEvidence.textContent = "Seen 7 times";
  const latestFailureTime = new FakeElement();
  latestFailureTime.textContent = "Sep 12, 9:09 PM";
  const incidentRow = new FakeElement();
  incidentRow.registerSelector(".operations-incident__count", occurrenceEvidence);
  incidentRow.registerSelector("footer span:nth-child(2) time", latestFailureTime);
  environment.main.registerSelector(".operations-incidents__list .operations-incident", incidentRow);
  const jellyfinFacts = new FakeElement();
  jellyfinFacts.textContent = "42 ms";
  const seerrFacts = new FakeElement();
  seerrFacts.textContent = "81 ms";
  const jellyfinRow = new FakeElement();
  jellyfinRow.registerSelector(".operations-service__copy em", jellyfinFacts);
  const seerrRow = new FakeElement();
  seerrRow.registerSelector(".operations-service__copy em", seerrFacts);
  environment.main.registerSelector(".operations-services__list .operations-service", jellyfinRow, seerrRow);
  const pendingValue = new FakeElement();
  pendingValue.textContent = "1";
  const downloadingValue = new FakeElement();
  downloadingValue.textContent = "2";
  const stalledValue = new FakeElement();
  stalledValue.textContent = "0";
  environment.main.registerSelector(".operations-workload__metric strong", pendingValue, downloadingValue, stalledValue);

  const writesBeforePoll = environment.main.markupWrites;
  const markupBeforePoll = environment.main.innerHTML;
  snapshot.generatedAt = "2026-09-12T21:10:44.000Z";
  snapshot.services[0].latencyMs = 47;
  snapshot.services[0].checkedAt = "2026-09-12T21:10:44.000Z";
  snapshot.services[0].checks[0].checkedAt = "2026-09-12T21:10:44.000Z";
  snapshot.services[0].metrics = { downloadSpeedBps: 48_000_000 };
  snapshot.incidents.open[0].lastSeen = "2026-09-12T21:10:44.000Z";
  snapshot.incidents.open[0].occurrenceCount = 8;
  snapshot.workload.downloading = 3;
  assert.ok(environment.intervalCallbacks.length, "the shell must schedule background monitoring polls");
  await environment.intervalCallbacks.at(-1)();
  await waitFor(
    () => environment.requestLog.filter(({ path }) => path === "/api/v2/operations/snapshot").length >= 2,
    "background snapshot request"
  );
  assert.equal(environment.main.markupWrites, writesBeforePoll, "volatile monitor data must not replace the main page markup");
  assert.equal(environment.main.innerHTML, markupBeforePoll);
  assert.equal(jellyfinFacts.textContent, "47 ms", "visible service latency must update in place");
  assert.equal(occurrenceEvidence.textContent, "Seen 8 times", "visible incident observations must update in place");
  assert.notEqual(latestFailureTime.textContent, "Sep 12, 9:09 PM", "the visible latest-failure timestamp must update in place");
  assert.equal(latestFailureTime.attributes.get("datetime"), "2026-09-12T21:10:44.000Z");
  assert.notEqual(assessmentTime.textContent, "Sep 12, 9:09 PM", "the visible assessment timestamp must update in place");
  assert.equal(assessmentTime.attributes.get("datetime"), "2026-09-12T21:10:44.000Z");
  assert.equal(downloadingValue.textContent, "3", "visible workload counts must update in place");
  assert.equal(environment.requestLog.filter(({ path }) => path === "/api/v2/sessions").length, 1, "health polling must not refetch or repaint browser sessions");

  const writesBeforeReportChange = environment.main.markupWrites;
  const snapshotsBeforeReportChange = environment.requestLog.filter(
    ({ path }) => path === "/api/v2/operations/snapshot"
  ).length;
  snapshot.services[1].checks[1].reports[0].message = '1337x recovered; another indexer reports <img src=x onerror="changed-report-xss">';
  await environment.intervalCallbacks.at(-1)();
  await waitFor(
    () => environment.requestLog.filter(({ path }) => path === "/api/v2/operations/snapshot").length === snapshotsBeforeReportChange + 1,
    "report-content snapshot request"
  );
  assert.ok(environment.main.markupWrites > writesBeforeReportChange, "changed service report content may trigger one structural repaint");
  assert.match(environment.main.innerHTML, /another indexer reports &lt;img src=x onerror=&quot;changed-report-xss&quot;&gt;/u);
  assert.doesNotMatch(environment.main.innerHTML, /<img src=x onerror="changed-report-xss">/u);

  const actionTarget = (action, data = {}) => {
    const element = { dataset: { action, ...data }, disabled: false, isConnected: true };
    element.closest = () => element;
    return element;
  };
  const refreshTarget = actionTarget("refresh-live");
  await environment.dispatchDocument("click", { target: refreshTarget });
  await waitFor(() => environment.requestLog.some(({ path }) => path === "/api/v2/operations/refresh"), "manual refresh mutation");

  environment.location.hash = "#/settings";
  await environment.dispatchWindow("hashchange", { type: "hashchange" });
  const revokeTarget = actionTarget("revoke-session", { sessionId: otherSessionId });
  await environment.dispatchDocument("click", { target: revokeTarget });
  await waitFor(() => environment.requestLog.some(({ path }) => path === `/api/v2/sessions/${otherSessionId}`), "session revocation mutation");
  assert.doesNotMatch(environment.main.innerHTML, /Kitchen &lt;img/u, "a revoked browser must leave the rendered session list");
  assert.match(environment.main.innerHTML, /Current browser/u, "revoking another browser must preserve the current session");

  const mutations = environment.requestLog.filter(({ path }) => [
    "/api/v2/operations/refresh",
    `/api/v2/sessions/${otherSessionId}`
  ].includes(path));
  assert.equal(mutations.length, 2);
  for (const mutation of mutations) {
    assert.equal(mutation.options.credentials, "same-origin", `${mutation.path} must send only same-origin browser credentials`);
    assert.equal(mutation.options.headers.get("X-Helmsman-CSRF"), csrfToken, `${mutation.path} must carry the authenticated CSRF token`);
    assert.equal(mutation.options.method, mutation.path.startsWith("/api/v2/sessions/") ? "DELETE" : "POST");
  }

  await environment.dispatchDocument("click", { target: actionTarget("logout") });
  const logout = environment.requestLog.find(({ path }) => path === "/api/v2/session");
  assert.equal(logout.options.headers.get("X-Helmsman-CSRF"), csrfToken);
  assert.match(environment.main.innerHTML, /Sign in with Jellyfin/u, "signing out must return to Jellyfin login");
}

const failures = [];

for (const [name, contract] of [
  ["setup gate without browser-vault language", setupGateContract],
  ["Jellyfin username and password gate", jellyfinGateContract],
  ["legacy access-key migration gate", legacyAccessKeyGateContract],
  ["unenrolled authentication recovery gate", authenticationRecoveryGateContract],
  ["first-time claim routes to Jellyfin setup", setupClaimJellyfinFlowContract],
  ["Jellyfin owner enrollment and redaction", jellyfinEnrollmentContract],
  ["Jellyfin login and password redaction", jellyfinLoginContract],
  ["exact and manual network policy modes", networkPolicyInteractionContract],
  ["network boundary reset signs out every browser", networkBoundaryAuthenticationResetContract],
  ["Jellyfin authorization reset signs out every browser", jellyfinServiceAuthenticationResetContract],
  ["readable empty-state layout", emptyStateLayoutContract],
  ["persistent collapsible sidebar", sidebarPersistenceContract],
  ["prioritized and retry-bounded media artwork", mediaArtworkLoadingContract],
  ["truthful media request and calendar semantics", mediaSemanticsContract],
  ["series season selection and requests", seriesSeasonControlsContract],
  ["strict and collision-safe season targets", seasonTargetBoundaryContract],
  ["stable service dialog interactions", serviceDialogInteractionContract],
  ["categorized Media connections", mediaConnectionCategoriesContract],
  ["Infrastructure workspace and Proxmox dialog", infrastructureWorkspaceContract],
  ["Infrastructure-only Portainer inventory", portainerInfrastructureContract],
  ["authenticated operations runtime", authenticatedRuntimeContract]
]) {
  try {
    await contract();
    console.log(`PASS ${name}`);
  } catch (error) {
    failures.push(`${name}: ${error.stack || error.message}`);
    console.error(`FAIL ${name}: ${error.message}`);
  }
}

if (failures.length) {
  throw new Error(`Runtime v5 smoke test failed:\n${failures.map((failure) => `  - ${failure}`).join("\n")}`);
}

console.log("Runtime v5 smoke test passed: setup, Jellyfin owner enrollment and login, legacy-key migration, password redaction, network modes, categorized Media connections, configured-only Infrastructure Overview, connector catalog, Proxmox and Portainer workflows, stable polling, browser-session revocation, CSRF, same-origin credentials, and escaping.");
