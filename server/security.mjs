import { redactLogText } from "./log-redaction.mjs";

// The helmsman-security engine's read-only API, as Helmsman may call it:
// a fixed table of GET routes, validated parameters, and responses reduced to
// the fields the engine documents. Nothing here is a general proxy: a route
// id that is not in the table, any method but GET, and any parameter outside
// a route's own short list are refused before a request is built.

export const SECURITY_ROUTE_IDS = Object.freeze([
  "health",
  "plan",
  "planItem",
  "holds",
  "posture",
  "assets",
  "asset",
  "issues",
  "unknowns",
  "exposure",
  "images",
  "vulnerabilities",
  "incidents",
  "incident",
  "detectionStatus",
  "detectionEvents",
  "remediationOverview"
]);

export const SECURITY_RESPONSE_LIMITS = Object.freeze({
  maximumStringLength: 512,
  maximumArrayLength: 500,
  maximumBodyBytes: 1024 * 1024,
  maximumAssetKeyLength: 200,
  maximumVulnerabilityLimit: 200,
  maximumVulnerabilityOffset: 1_000_000,
  maximumPage: 1_000_000,
  maximumPageSize: 200
});

export class SecurityError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "SecurityError";
    this.status = status;
    this.code = code;
  }
}

function fail(status, code, message) {
  throw new SecurityError(status, code, message);
}

function invalidParameters(message) {
  fail(400, "INVALID_PARAMETERS", message);
}

const FIXED_PATHS = Object.freeze({
  health: "/api/v1/health",
  plan: "/api/v1/plan",
  holds: "/api/v1/holds",
  posture: "/api/v1/posture",
  assets: "/api/v1/assets",
  issues: "/api/v1/issues",
  unknowns: "/api/v1/unknowns",
  exposure: "/api/v1/exposure",
  images: "/api/v1/images",
  incidents: "/api/v1/incidents",
  detectionStatus: "/api/v1/detection/status",
  detectionEvents: "/api/v1/detection/events",
  remediationOverview: "/api/v1/remediation/overview"
});
const PLAN_ITEM_ID = /^[0-9a-f]{16}$/u;
// The engine mints incident ids with randomUUID(): lower-case only.
export const INCIDENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const INCIDENT_STATES = new Set(["open", "closed", "accepted"]);
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/u;
// The engine's own accepted values for each filter.
const VULNERABILITY_FILTERS = Object.freeze({
  source: new Set(["wazuh", "grype"]),
  fix: new Set(["fix-available-not-applied", "no-fix-exists", "unknown"]),
  severity: new Set(["critical", "high", "medium", "low", "unknown"]),
  kev: new Set(["true", "false"])
});
// Query keys in the order they are written upstream.
const VULNERABILITY_KEYS = Object.freeze(["asset", "source", "kev", "fix", "severity", "limit", "offset"]);

function parameterRecord(parameters) {
  if (parameters === undefined || parameters === null) return {};
  if (typeof parameters !== "object" || Array.isArray(parameters)) {
    invalidParameters("Security route parameters must be an object.");
  }
  const prototype = Object.getPrototypeOf(parameters);
  if (prototype !== Object.prototype && prototype !== null) {
    invalidParameters("Security route parameters must be a plain object.");
  }
  return parameters;
}

// Present keys with a value; undefined counts as absent.
function presentKeys(parameters) {
  return Object.keys(parameters).filter((key) => parameters[key] !== undefined);
}

function onlyKeys(parameters, allowed) {
  for (const key of presentKeys(parameters)) {
    if (!allowed.includes(key)) invalidParameters("That parameter is not allowed for this security route.");
  }
}

function boundedText(value, label) {
  if (typeof value !== "string"
    || value.length < 1
    || value.length > SECURITY_RESPONSE_LIMITS.maximumAssetKeyLength
    || !value.isWellFormed()
    || CONTROL_CHARACTERS.test(value)) {
    invalidParameters(`Enter a valid ${label} of at most ${SECURITY_RESPONSE_LIMITS.maximumAssetKeyLength} characters.`);
  }
  return value;
}

function boundedInteger(value, minimum, maximum, label) {
  const number = typeof value === "string" && /^(?:0|[1-9][0-9]{0,15})$/u.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(number) || number < minimum || number > maximum) {
    invalidParameters(`The ${label} must be a whole number from ${minimum} to ${maximum}.`);
  }
  return number;
}

function vulnerabilityQuery(parameters) {
  onlyKeys(parameters, VULNERABILITY_KEYS);
  const query = new URLSearchParams();
  for (const key of VULNERABILITY_KEYS) {
    const value = parameters[key];
    if (value === undefined || value === null) continue;
    if (key === "asset") {
      query.set(key, boundedText(value, "asset key"));
    } else if (key === "limit") {
      query.set(key, String(boundedInteger(value, 1, SECURITY_RESPONSE_LIMITS.maximumVulnerabilityLimit, "limit")));
    } else if (key === "offset") {
      query.set(key, String(boundedInteger(value, 0, SECURITY_RESPONSE_LIMITS.maximumVulnerabilityOffset, "offset")));
    } else {
      const text = key === "kev" && typeof value === "boolean" ? String(value) : value;
      if (typeof text !== "string" || !VULNERABILITY_FILTERS[key].has(text)) {
        invalidParameters(`That ${key} filter is not one the engine accepts.`);
      }
      query.set(key, text);
    }
  }
  const text = query.toString();
  return text ? `/api/v1/vulnerabilities?${text}` : "/api/v1/vulnerabilities";
}

// Engine paging for list routes: page from 1, pageSize from 1 to 200.
const PAGED_ROUTES = new Set(["assets", "issues", "unknowns", "planItem"]);
const PAGING_KEYS = Object.freeze(["page", "pageSize"]);

function withPaging(path, parameters, leading = new URLSearchParams()) {
  const query = leading;
  if (parameters.page !== undefined && parameters.page !== null) {
    query.set("page", String(boundedInteger(parameters.page, 1, SECURITY_RESPONSE_LIMITS.maximumPage, "page")));
  }
  if (parameters.pageSize !== undefined && parameters.pageSize !== null) {
    query.set("pageSize", String(boundedInteger(parameters.pageSize, 1, SECURITY_RESPONSE_LIMITS.maximumPageSize, "page size")));
  }
  const text = query.toString();
  return text ? `${path}?${text}` : path;
}

/**
 * Authorises one engine read. Returns `{ routeId, path }`, where `path` is
 * the exact upstream path and query, or throws a SecurityError whose code is
 * METHOD_NOT_ALLOWED, ROUTE_NOT_ALLOWED or INVALID_PARAMETERS.
 */
export function authorizeSecurityRoute(routeId, method = "GET", parameters = {}) {
  if (method !== "GET") fail(405, "METHOD_NOT_ALLOWED", "Security engine routes are read-only.");
  if (typeof routeId !== "string" || !SECURITY_ROUTE_IDS.includes(routeId)) {
    fail(404, "ROUTE_NOT_ALLOWED", "That security engine route is not allowed.");
  }
  const record = parameterRecord(parameters);

  if (routeId === "planItem") {
    onlyKeys(record, ["id", ...PAGING_KEYS]);
    if (typeof record.id !== "string" || !PLAN_ITEM_ID.test(record.id)) {
      invalidParameters("A plan item id is 16 lower-case hexadecimal characters.");
    }
    return { routeId, path: withPaging(`/api/v1/plan/${record.id}`, record) };
  }
  if (routeId === "asset") {
    onlyKeys(record, ["key"]);
    const key = boundedText(record.key, "asset key");
    // "." and ".." would be folded into the parent path by URL parsing.
    if (key === "." || key === "..") invalidParameters("Enter a valid asset key.");
    return { routeId, path: `/api/v1/assets/${encodeURIComponent(key)}` };
  }
  if (routeId === "vulnerabilities") {
    return { routeId, path: vulnerabilityQuery(record) };
  }
  if (routeId === "incident") {
    onlyKeys(record, ["id"]);
    if (typeof record.id !== "string" || !INCIDENT_ID.test(record.id)) {
      invalidParameters("An incident id is a lower-case UUID.");
    }
    return { routeId, path: `/api/v1/incidents/${record.id}` };
  }
  if (routeId === "incidents") {
    onlyKeys(record, ["state", ...PAGING_KEYS]);
    const leading = new URLSearchParams();
    if (record.state !== undefined && record.state !== null) {
      if (typeof record.state !== "string" || !INCIDENT_STATES.has(record.state)) {
        invalidParameters("An incident state is open, closed or accepted.");
      }
      leading.set("state", record.state);
    }
    return { routeId, path: withPaging(FIXED_PATHS.incidents, record, leading) };
  }
  if (routeId === "detectionEvents") {
    onlyKeys(record, ["days", ...PAGING_KEYS]);
    const leading = new URLSearchParams();
    if (record.days !== undefined && record.days !== null) {
      leading.set("days", String(boundedInteger(record.days, 1, 7, "number of days")));
    }
    return { routeId, path: withPaging(FIXED_PATHS.detectionEvents, record, leading) };
  }
  if (PAGED_ROUTES.has(routeId)) {
    onlyKeys(record, PAGING_KEYS);
    return { routeId, path: withPaging(FIXED_PATHS[routeId], record) };
  }
  onlyKeys(record, []);
  return { routeId, path: FIXED_PATHS[routeId] };
}

// ---------------------------------------------------------------------------
// Response normalisation. Each route has a schema of the fields the engine
// documents; everything else is dropped. A field that is present with the
// wrong type becomes null (unknown), never a guessed default, and a field the
// engine sent as null stays null.

const STRING = "string";
const NUMBER = "number";
const BOOLEAN = "boolean";
const SCALAR = "scalar"; // string, number, boolean or null
const REDACTED = "redacted"; // free-text error that may quote a URL or key
// A shell command shown to copy and run as root: kept whole or dropped (null),
// never cut, since a shortened command pasted as root could do something else.
const COMMAND = "command";
// true, false or the engine's literal "unknown"; anything else is null.
const TRI = "tri";
const arrayOf = (item) => ({ array: item });
const objectOf = (fields) => ({ fields });

function cappedString(value) {
  const cleaned = value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ");
  if (cleaned.length <= SECURITY_RESPONSE_LIMITS.maximumStringLength) return cleaned;
  return Array.from(cleaned).slice(0, SECURITY_RESPONSE_LIMITS.maximumStringLength).join("");
}

function normalizeValue(value, schema) {
  if (value === null || value === undefined) return null;
  if (schema === STRING) return typeof value === "string" ? cappedString(value) : null;
  if (schema === NUMBER) return typeof value === "number" && Number.isFinite(value) ? value : null;
  if (schema === BOOLEAN) return typeof value === "boolean" ? value : null;
  if (schema === TRI) return typeof value === "boolean" || value === "unknown" ? value : null;
  if (schema === SCALAR) {
    if (typeof value === "string") return cappedString(value);
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    return typeof value === "boolean" ? value : null;
  }
  if (schema === COMMAND) {
    // Whole or nothing: a control character would change what runs, so it
    // drops the command rather than being rewritten.
    if (typeof value !== "string" || /[\u0000-\u001f\u007f-\u009f]/u.test(value)) return null;
    return Array.from(value).length <= SECURITY_RESPONSE_LIMITS.maximumStringLength ? value : null;
  }
  if (schema === REDACTED) {
    return typeof value === "string"
      ? redactLogText(value, SECURITY_RESPONSE_LIMITS.maximumStringLength)
      : null;
  }
  if (schema.array) {
    if (!Array.isArray(value)) return null;
    return value
      .slice(0, SECURITY_RESPONSE_LIMITS.maximumArrayLength)
      .map((item) => normalizeValue(item, schema.array));
  }
  if (typeof value !== "object" || Array.isArray(value)) return null;
  const out = {};
  for (const [key, fieldSchema] of Object.entries(schema.fields)) {
    if (Object.hasOwn(value, key)) out[key] = normalizeValue(value[key], fieldSchema);
    // A command the engine sent but Helmsman wouldn't show is marked, so the
    // page says it was dropped instead of giving a wrong reason.
    if (fieldSchema === COMMAND && typeof value[key] === "string" && out[key] === null) out[`${key}Dropped`] = true;
  }
  return out;
}

// The same schema language for the patch module (security-patch.mjs), so its
// answers are reduced by exactly the rules the reads use.
export const SECURITY_SCHEMA = Object.freeze({ STRING, NUMBER, BOOLEAN, TRI, arrayOf, objectOf });
export function normalizeSecuritySchema(value, schema) {
  return normalizeValue(value, schema);
}

const TARGET = objectOf({
  assetKey: STRING,
  assetName: STRING,
  container: STRING,
  imageRef: STRING,
  digest: STRING,
  hostname: STRING,
  checkId: STRING
});
const PLAN_COUNTS = objectOf({
  findings: NUMBER,
  flaws: NUMBER,
  packages: NUMBER,
  kev: NUMBER,
  kevUnknown: NUMBER,
  likely: NUMBER,
  fixUnknown: NUMBER
});
const PLAN_ITEM = objectOf({
  id: STRING,
  kind: STRING,
  tier: NUMBER,
  effort: STRING,
  target: TARGET,
  action: STRING,
  why: STRING,
  counts: PLAN_COUNTS,
  kevCves: arrayOf(STRING),
  evidenceAt: NUMBER,
  state: STRING,
  stateReason: STRING,
  firstSeenAt: NUMBER,
  lastSeenAt: NUMBER,
  escalatedAt: NUMBER,
  resolvedAt: NUMBER,
  resolution: STRING
});
const WAITING_ITEM = objectOf({
  id: STRING,
  target: TARGET,
  counts: PLAN_COUNTS,
  kevCves: arrayOf(STRING)
});
const POSTURE = objectOf({
  version: SCALAR,
  state: STRING,
  confirmed: NUMBER,
  pessimistic: NUMBER,
  incompleteReasons: arrayOf(STRING),
  deductions: arrayOf(objectOf({
    assetKey: STRING,
    assetName: STRING,
    scenario: STRING,
    reason: STRING,
    points: NUMBER,
    cves: arrayOf(STRING),
    findings: NUMBER
  })),
  unknowns: objectOf({
    urgencyUnknown: NUMBER,
    exposureUnknown: NUMBER,
    gateUnknown: NUMBER,
    heuristic: NUMBER
  }),
  coverage: objectOf({ inScope: NUMBER, withoutFreshCoverage: NUMBER }),
  rules: objectOf({ urgency: SCALAR, score: SCALAR }),
  exposureStatus: STRING,
  findingsStale: BOOLEAN,
  kevStale: BOOLEAN
});
const COLLECTION = objectOf({ status: STRING, lastSuccessAt: NUMBER, lastError: REDACTED });
const FINDING = objectOf({
  source: STRING,
  assetKey: STRING,
  assetName: STRING,
  container: STRING,
  image: STRING,
  cve: STRING,
  pkg: objectOf({ name: STRING, version: STRING, arch: STRING, type: STRING }),
  severity: STRING,
  cvss: NUMBER,
  fixState: STRING,
  fixedVersion: STRING,
  lowConfidence: BOOLEAN,
  detectedAt: NUMBER,
  firstSeenAt: NUMBER,
  lastConfirmedAt: NUMBER,
  kev: BOOLEAN,
  ransomware: BOOLEAN,
  epss: NUMBER,
  likely: BOOLEAN,
  threatDataStale: BOOLEAN,
  exposure: STRING,
  exposureBasis: STRING,
  possibleExposure: STRING,
  gate: STRING,
  via: STRING,
  urgent: BOOLEAN,
  possiblyUrgent: BOOLEAN,
  urgencyWhy: STRING,
  accepted: objectOf({ id: STRING, reason: STRING })
});
const PAGE = { page: NUMBER, pageSize: NUMBER, total: NUMBER };
const CHECK_BRIEF = {
  assetKey: STRING,
  assetName: STRING,
  checkId: STRING,
  reason: STRING,
  since: NUMBER,
  evaluatedAt: NUMBER
};
const STATE_COUNTS = objectOf({
  ok: NUMBER,
  issue: NUMBER,
  unknown: NUMBER,
  not_applicable: NUMBER,
  excluded: NUMBER
});
const FEED = objectOf({ fetchedAt: NUMBER, count: NUMBER });

const INCIDENT_FIELDS = {
  id: STRING,
  kind: STRING,
  title: STRING,
  assets: arrayOf(objectOf({ assetKey: STRING, assetName: STRING })),
  state: STRING,
  ping: BOOLEAN,
  openedAt: NUMBER,
  lastEventAt: NUMBER,
  closedAt: NUMBER,
  closeReason: STRING,
  unknownReason: STRING,
  notification: STRING,
  wayKey: STRING
};
const STATUS_ROW = objectOf({ name: STRING, state: STRING, reason: REDACTED, lastOkAt: NUMBER });
const NOTIFY_CHANNEL = objectOf({ configured: BOOLEAN, lastOkAt: NUMBER, lastError: REDACTED });

// GET /api/v1/detection/status `edge` (helmsman-security src/edge/cycle.mjs
// status(), src/api/public.mjs edgeStatus()).
const EDGE = objectOf({
  state: STRING,
  reason: REDACTED,
  crowdsec: objectOf({
    state: STRING,
    reason: REDACTED,
    lastOkAt: NUMBER,
    assetName: STRING,
    activeBans: arrayOf(objectOf({ value: STRING, scenario: STRING, duration: STRING, unblockCommand: COMMAND })),
    activeCount: NUMBER,
    lastTwoDays: NUMBER,
    byScenario: arrayOf(objectOf({ scenario: STRING, count: NUMBER })),
    communityCount: NUMBER
  }),
  allowlist: objectOf({ state: STRING, reason: REDACTED, missing: arrayOf(STRING), extra: arrayOf(STRING), checkedAt: NUMBER }),
  readiness: arrayOf(objectOf({ assetKey: STRING, assetName: STRING, state: STRING, reason: REDACTED })),
  readinessCheckedAt: NUMBER,
  activeBlocks: arrayOf(objectOf({
    source: STRING,
    tier: STRING,
    machines: arrayOf(objectOf({ assetKey: STRING, assetName: STRING, agentName: STRING })),
    requestedAt: NUMBER,
    expiresAt: NUMBER,
    unblockCommand: COMMAND
  }))
});

const RESPONSE_SCHEMAS = Object.freeze({
  health: objectOf({ ok: BOOLEAN, version: STRING, lastCycleAt: NUMBER, reason: STRING }),
  plan: objectOf({
    computedAt: NUMBER,
    stale: BOOLEAN,
    posture: POSTURE,
    counts: objectOf({ "fix-now": NUMBER, "this-week": NUMBER, routine: NUMBER, waiting: NUMBER }),
    byEffort: objectOf({ quick: NUMBER, work: NUMBER }),
    items: arrayOf(PLAN_ITEM),
    truncated: BOOLEAN,
    waiting: arrayOf(WAITING_ITEM),
    sinceLastWeek: objectOf({ new: arrayOf(PLAN_ITEM), escalated: arrayOf(PLAN_ITEM), resolved: arrayOf(PLAN_ITEM) }),
    meta: objectOf({
      urgencyRules: SCALAR,
      epssModelVersion: STRING,
      sources: objectOf({ findingsStale: BOOLEAN, kevStale: BOOLEAN, epssStale: BOOLEAN, exposureStatus: STRING })
    })
  }),
  planItem: objectOf({
    item: PLAN_ITEM,
    findings: objectOf({ items: arrayOf(FINDING), ...PAGE })
  }),
  holds: objectOf({
    items: arrayOf(objectOf({
      id: STRING,
      kind: STRING,
      assetKey: STRING,
      assetName: STRING,
      checkId: STRING,
      product: STRING,
      version: STRING,
      reason: STRING,
      expiresAt: NUMBER,
      expired: BOOLEAN,
      expiringSoon: BOOLEAN
    }))
  }),
  posture: POSTURE,
  assets: objectOf({
    items: arrayOf(objectOf({ assetKey: STRING, name: STRING, class: STRING, counts: STATE_COUNTS })),
    ...PAGE
  }),
  asset: objectOf({
    asset: objectOf({
      assetKey: STRING,
      class: STRING,
      name: STRING,
      sources: objectOf({
        pve: objectOf({ node: STRING, vmid: SCALAR, type: STRING }),
        wazuh: objectOf({ id: STRING }),
        docker: objectOf({ name: STRING }),
        network: objectOf({ ip: STRING })
      }),
      ambiguousReason: STRING,
      lastSeenAt: NUMBER
    }),
    checks: arrayOf(objectOf({
      assetKey: STRING,
      assetName: STRING,
      assetClass: STRING,
      checkId: STRING,
      state: STRING,
      reason: STRING,
      roaming: BOOLEAN,
      evaluatedAt: NUMBER,
      lastOkAt: NUMBER,
      stateSince: NUMBER
    })),
    software: arrayOf(objectOf({ name: STRING, version: STRING })),
    softwareTruncated: BOOLEAN,
    softwareCollectedAt: NUMBER,
    softwareStale: BOOLEAN,
    ports: objectOf({
      items: arrayOf(objectOf({ protocol: STRING, localIp: STRING, localPort: NUMBER, process: STRING, pid: NUMBER })),
      collectedAt: NUMBER,
      stale: BOOLEAN
    }),
    containers: objectOf({
      items: arrayOf(objectOf({
        name: STRING,
        image: STRING,
        imageId: STRING,
        state: STRING,
        status: STRING,
        ports: arrayOf(objectOf({ privatePort: NUMBER, publicPort: NUMBER, type: STRING, ip: STRING }))
      })),
      collectedAt: NUMBER,
      stale: BOOLEAN
    })
  }),
  issues: objectOf({ items: arrayOf(objectOf(CHECK_BRIEF)), ...PAGE }),
  unknowns: objectOf({ items: arrayOf(objectOf({ ...CHECK_BRIEF, roaming: BOOLEAN })), ...PAGE }),
  exposure: objectOf({
    configured: BOOLEAN,
    status: STRING,
    collectedAt: NUMBER,
    services: arrayOf(objectOf({
      hostname: STRING,
      path: STRING,
      paths: arrayOf(objectOf({ entry: STRING, reachable: SCALAR, gate: STRING, gateReason: STRING })),
      gate: STRING,
      gateReason: STRING,
      upstream: STRING,
      assetKey: STRING,
      assetName: STRING,
      container: STRING,
      process: STRING,
      listening: SCALAR,
      exposure: STRING,
      publicDns: BOOLEAN,
      jwtRequired: BOOLEAN,
      reason: STRING
    })),
    problems: arrayOf(objectOf({
      kind: STRING,
      origin: STRING,
      hostname: STRING,
      upstream: STRING,
      assetKey: STRING,
      assetName: STRING,
      reason: STRING
    })),
    sources: objectOf({ caddy: STRING, cloudflare: STRING, router: STRING, inventory: STRING }),
    machines: arrayOf(objectOf({
      assetKey: STRING,
      assetName: STRING,
      exposure: STRING,
      role: STRING,
      directForwards: arrayOf(objectOf({ wanPort: NUMBER, lanPort: NUMBER, protocol: STRING })),
      reason: STRING
    })),
    router: objectOf({ portForwards: NUMBER, upnp: BOOLEAN, dmz: BOOLEAN, ipv6Inbound: BOOLEAN }),
    declaredAddresses: arrayOf(objectOf({ assetKey: STRING, assetName: STRING, ips: arrayOf(STRING) }))
  }),
  images: objectOf({
    configured: BOOLEAN,
    collection: COLLECTION,
    db: objectOf({ built: STRING, status: STRING, stale: BOOLEAN, reason: STRING, collectedAt: NUMBER }),
    hosts: arrayOf(objectOf({
      assetKey: STRING,
      assetName: STRING,
      listing: STRING,
      collectedAt: NUMBER,
      images: arrayOf(objectOf({
        container: STRING,
        imageRef: STRING,
        repo: STRING,
        digest: STRING,
        status: STRING,
        reason: STRING,
        scannedAt: NUMBER,
        dbBuilt: STRING,
        findings: NUMBER,
        counts: objectOf({ total: NUMBER, critical: NUMBER, high: NUMBER, kev: NUMBER, kevUnknown: NUMBER })
      }))
    }))
  }),
  vulnerabilities: objectOf({
    items: arrayOf(FINDING),
    total: NUMBER,
    limit: NUMBER,
    offset: NUMBER,
    exposureStatus: STRING,
    collection: COLLECTION,
    images: objectOf({ status: STRING, lastSuccessAt: NUMBER, stale: BOOLEAN }),
    findingsStale: BOOLEAN,
    feeds: objectOf({ kev: FEED, epss: FEED }),
    kevStale: BOOLEAN,
    epssStale: BOOLEAN,
    threatDataStale: BOOLEAN
  }),
  incidents: objectOf({ items: arrayOf(objectOf(INCIDENT_FIELDS)), ...PAGE }),
  incident: objectOf({
    ...INCIDENT_FIELDS,
    timeline: arrayOf(objectOf({ at: NUMBER, kind: STRING, assetName: STRING, summary: STRING }))
  }),
  detectionStatus: objectOf({
    sources: arrayOf(STATUS_ROW),
    probes: arrayOf(STATUS_ROW),
    wireguard: objectOf({
      state: STRING,
      reason: REDACTED,
      peers: arrayOf(objectOf({ key: STRING, lastHandshakeAgoS: NUMBER })),
      lastOkAt: NUMBER
    }),
    router: objectOf({ state: STRING, reason: REDACTED }),
    routerVpn: objectOf({ state: STRING, reason: REDACTED }),
    notify: objectOf({ homeAssistant: NOTIFY_CHANNEL, discord: NOTIFY_CHANNEL }),
    edge: EDGE
  }),
  // Patching as Helmsman shows it (engine PR #44). `recent` has no `reason` on
  // purpose: it can carry runner output.
  remediationOverview: objectOf({
    needsYou: arrayOf(objectOf({ kind: STRING, text: STRING, detail: STRING, vmid: NUMBER, at: NUMBER, count: NUMBER, fixNow: NUMBER })),
    enabled: BOOLEAN,
    stop: objectOf({ any: BOOLEAN, engine: BOOLEAN, norco: TRI }),
    running: objectOf({ id: STRING, vmid: NUMBER, machine: STRING, state: STRING }),
    waiting: arrayOf(objectOf({
      vmid: NUMBER,
      machine: STRING,
      source: STRING,
      tier: STRING,
      apt: objectOf({ count: NUMBER, security: NUMBER, checkedAt: NUMBER, listsAt: NUMBER, listsOld: BOOLEAN }),
      justPatchedAt: NUMBER,
      nothingToPatch: BOOLEAN,
      nothingReason: STRING
    })),
    noResults: arrayOf(objectOf({ vmid: NUMBER, machine: STRING })),
    wazuhTrouble: objectOf({ title: STRING, lines: arrayOf(STRING), steps: arrayOf(STRING) }),
    aptCheck: objectOf({ enabled: BOOLEAN, running: BOOLEAN, lastAt: NUMBER, failing: NUMBER, runnerTooOld: BOOLEAN }),
    recent: arrayOf(objectOf({
      id: STRING,
      vmid: NUMBER,
      machine: STRING,
      outcome: STRING,
      state: STRING,
      createdAt: NUMBER,
      confirmedAt: NUMBER,
      endedAt: NUMBER,
      packageCount: NUMBER,
      origin: STRING
    })),
    patchFromHelmsman: BOOLEAN,
    adminUrl: STRING
  }),
  detectionEvents: objectOf({
    items: arrayOf(objectOf({
      id: STRING,
      at: NUMBER,
      kind: STRING,
      assetKey: STRING,
      assetName: STRING,
      summary: STRING,
      day: STRING,
      count: NUMBER
    })),
    ...PAGE
  })
});

/**
 * Reduces one engine response to the documented fields for `routeId`.
 * Strings are capped at 512 characters and arrays at 500 entries; a result
 * larger than 1 MiB once serialised is rejected with TOO_LARGE rather than
 * cut. Throws ROUTE_NOT_ALLOWED for an unknown route and UPSTREAM_ERROR when
 * the payload is not a JSON object.
 */
export function normalizeSecurityResponse(routeId, payload) {
  if (typeof routeId !== "string" || !SECURITY_ROUTE_IDS.includes(routeId)) {
    fail(404, "ROUTE_NOT_ALLOWED", "That security engine route is not allowed.");
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    fail(502, "UPSTREAM_ERROR", "The security engine returned an unexpected response.");
  }
  const normalized = normalizeValue(payload, RESPONSE_SCHEMAS[routeId]);

  // Software beyond the array cap is reported as cut, never as complete.
  if (routeId === "asset"
    && Array.isArray(payload.software)
    && payload.software.length > SECURITY_RESPONSE_LIMITS.maximumArrayLength) {
    normalized.softwareTruncated = true;
  }
  if (routeId === "plan"
    && Array.isArray(payload.items)
    && payload.items.length > SECURITY_RESPONSE_LIMITS.maximumArrayLength) {
    normalized.truncated = true;
  }

  // Edge lists beyond the array cap are reported as cut, never as complete.
  if (routeId === "detectionStatus" && normalized.edge && payload.edge && typeof payload.edge === "object") {
    const over = (list) => Array.isArray(list) && list.length > SECURITY_RESPONSE_LIMITS.maximumArrayLength;
    if (over(payload.edge.activeBlocks)) normalized.edge.activeBlocksTruncated = true;
    if (over(payload.edge.readiness)) normalized.edge.readinessTruncated = true;
    if (normalized.edge.crowdsec && over(payload.edge.crowdsec?.activeBans)) normalized.edge.crowdsec.activeBansTruncated = true;
  }

  if (Buffer.byteLength(JSON.stringify(normalized), "utf8") > SECURITY_RESPONSE_LIMITS.maximumBodyBytes) {
    fail(502, "TOO_LARGE", "The security engine response exceeded its safety limit.");
  }
  return normalized;
}
