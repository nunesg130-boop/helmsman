import https from "node:https";

import { anySignal } from "./abort-signals.mjs";
import {
  SHA256_FINGERPRINT,
  appendTargetPath,
  guardVerifiedSocket,
  htmlResponse,
  openPinnedSocket,
  readBoundedBody,
  useVerifiedSocket,
  validatedTargetResolution
} from "./pinned-transport.mjs";
import {
  SECURITY_RESPONSE_LIMITS,
  SecurityError,
  authorizeSecurityRoute,
  normalizeSecurityResponse
} from "./security.mjs";
import { authorizePatchAction, normalizePatchResponse, patchRefusal } from "./security-patch.mjs";

// One read from the helmsman-security engine. HTTPS with a pinned leaf
// certificate only, a bearer token sent only after the pin has been checked,
// a fixed set of request headers (nothing from the browser is ever passed
// through), no redirects, no compression, and a body of at most 1 MiB.

const TIMEOUT_MS = 10_000;
// Patch actions wait longer than reads: a preview has norco refresh apt on
// the machine and simulate the upgrade (the engine allows its runner up to
// 22 minutes), so it routinely takes far more than 10 seconds.
export const PATCH_TIMEOUT_MS = Object.freeze({
  preview: 5 * 60_000,
  confirm: 60_000,
  cancel: 60_000,
  stop: 60_000,
  job: TIMEOUT_MS
});
const BEARER_TOKEN = /^[A-Za-z0-9\-._~+/]+=*$/u;
const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/u;
const MAXIMUM_TOKEN_BYTES = 4096;

function transportFailure(code, message, upstreamStatus) {
  const status = code === "INVALID_TARGET" || code === "PIN_NOT_CONFIGURED" ? 500 : 502;
  const error = new SecurityError(status, code, message);
  if (upstreamStatus !== undefined) error.upstreamStatus = upstreamStatus;
  return error;
}

const unreachable = () => transportFailure("UNREACHABLE", "The security engine could not be reached.");
const timedOut = () => transportFailure("UNREACHABLE", "The security engine did not answer in time.");

function wrapError(error) {
  if (error instanceof SecurityError) return error;
  if (error?.name === "AbortError" || error?.code === "ABORT_ERR") return timedOut();
  return unreachable();
}

const PINNED_SOCKET_ERRORS = Object.freeze({
  timeout: timedOut,
  certificateMissing: () => transportFailure("TLS_PIN_MISMATCH", "The security engine did not present a usable TLS certificate."),
  pinMismatch: () => transportFailure("TLS_PIN_MISMATCH", "The security engine's certificate fingerprint did not match the configured pin."),
  outsideValidity: () => transportFailure("TLS_PIN_MISMATCH", "The pinned security engine certificate is outside its validity period."),
  wrap: wrapError
});

function normalizedFingerprint(value) {
  if (typeof value !== "string") return null;
  const compact = value.replace(/:/gu, "").toLowerCase();
  return SHA256_FINGERPRINT.test(compact) ? compact : null;
}

function configuredUrl(target) {
  if (target === undefined || target === null) return null;
  if (typeof target === "string") return target;
  if (typeof target === "object" && typeof target.url === "string") return target.url;
  return undefined;
}

function resolvedTarget(target, targetResolution) {
  const resolved = validatedTargetResolution(targetResolution);
  if (!resolved || resolved.target.protocol !== "https:") {
    throw transportFailure("INVALID_TARGET", "The security engine address must be a validated HTTPS address.");
  }
  // When the caller names the configured address, the resolution must be for it.
  const url = configuredUrl(target);
  if (url !== null) {
    let same = false;
    try {
      same = url !== undefined && new URL(url).href === new URL(resolved.target.url).href;
    } catch {
      same = false;
    }
    if (!same) throw transportFailure("INVALID_TARGET", "The resolved address is not the configured security engine.");
  }
  return resolved;
}

function bearerHeader(credentials) {
  const raw = credentials?.token;
  const buffer = Buffer.isBuffer(raw) ? raw : typeof raw === "string" ? Buffer.from(raw, "utf8") : null;
  const invalid = () => transportFailure("UNAUTHORIZED", "The stored security engine token is missing or not usable.");
  if (!buffer || buffer.length < 1 || buffer.length > MAXIMUM_TOKEN_BYTES) throw invalid();
  const token = buffer.toString("utf8");
  if (Buffer.byteLength(token, "utf8") !== buffer.length || !BEARER_TOKEN.test(token)) throw invalid();
  return `Bearer ${token}`;
}

// Error bodies read on patch refusals: the engine's `{error, reason}` only.
const MAXIMUM_REFUSAL_BYTES = 16 * 1024;

/**
 * One request over a freshly verified pinned connection. `authorization`
 * is called only after the leaf certificate's hash and validity window are
 * verified, so a secret is never prepared for an unverified peer. Answers
 * `{status, payload}` for 2xx; a non-2xx answer either rejects with the
 * read path's fixed codes or, with `refusals`, resolves `{status, payload}`
 * where payload is the parsed JSON error body or null.
 */
async function pinnedJsonRequest({
  target,
  targetResolution,
  fingerprint,
  signal,
  version,
  method,
  path,
  body = null,
  authorization: authorize,
  refusals = false,
  timeoutMs = TIMEOUT_MS
}) {
  const { target: resolved, pinned } = resolvedTarget(target, targetResolution);
  const pin = normalizedFingerprint(fingerprint);
  if (!pin) {
    throw transportFailure("PIN_NOT_CONFIGURED", "The security engine needs a SHA-256 certificate fingerprint to pin.");
  }
  const timeout = AbortSignal.timeout(timeoutMs);
  const requestSignal = signal ? anySignal([timeout, signal]) : timeout;

  const verifiedSocket = await openPinnedSocket({
    target: resolved,
    pinned,
    fingerprint: pin,
    signal: requestSignal,
    errors: PINNED_SOCKET_ERRORS
  });

  let authorization;
  try {
    // Reached only after the leaf hash and validity window were verified.
    authorization = authorize();
  } catch (error) {
    verifiedSocket.destroy();
    throw error;
  }
  const userAgent = typeof version === "string" && VERSION.test(version) ? `Helmsman/${version}` : "Helmsman";
  const payloadBytes = body === null ? null : Buffer.from(JSON.stringify(body), "utf8");
  const requestOptions = useVerifiedSocket({
    protocol: "https:",
    hostname: resolved.hostname,
    port: resolved.port,
    method,
    path: appendTargetPath(resolved, path),
    headers: {
      Host: resolved.authority,
      Accept: "application/json",
      "Accept-Encoding": "identity",
      Authorization: authorization,
      "User-Agent": userAgent,
      Connection: "close",
      ...(payloadBytes ? { "Content-Type": "application/json", "Content-Length": String(payloadBytes.length) } : {})
    },
    signal: requestSignal
  }, verifiedSocket);

  const raw = await new Promise((resolve, reject) => {
    let settled = false;
    const finishReject = (error) => {
      if (settled) return;
      settled = true;
      reject(wrapError(error));
    };
    const readJson = (response, limit, onBody) => {
      readBoundedBody(response, limit).then((bytes) => {
        if (settled) {
          bytes.fill(0);
          return;
        }
        const contentType = String(response.headers["content-type"] || "")
          .split(";", 1)[0]
          .trim()
          .toLowerCase();
        onBody(contentType === "application/json" && !htmlResponse(contentType, bytes) ? bytes : null, bytes);
      }, (failure) => {
        finishReject(failure.reason === "too-large"
          ? transportFailure("TOO_LARGE", "The security engine response exceeded its safety limit.")
          : transportFailure("UNREACHABLE", "The security engine response ended unexpectedly."));
      });
    };
    const upstream = https.request(requestOptions, (response) => {
      const status = Number(response.statusCode || 502);
      if (status < 200 || status >= 300) {
        if (refusals && status >= 400 && status < 600) {
          readJson(response, MAXIMUM_REFUSAL_BYTES, (json, bytes) => {
            settled = true;
            resolve({ status, bytes: json, discard: json ? null : bytes });
          });
          return;
        }
        // The body is never read: close the connection instead of draining it.
        response.destroy();
        if (status === 401 || status === 403) {
          finishReject(transportFailure("UNAUTHORIZED", "The security engine refused the API token.", status));
        } else if (status === 413 || status === 507) {
          finishReject(transportFailure("TOO_LARGE", "The security engine response exceeded its safety limit.", status));
        } else {
          finishReject(transportFailure("UPSTREAM_ERROR", status >= 300 && status < 400
            ? "The security engine redirected the API request."
            : `The security engine answered with HTTP ${status}.`, status));
        }
        return;
      }
      const contentEncoding = String(response.headers["content-encoding"] || "").trim().toLowerCase();
      if (contentEncoding && contentEncoding !== "identity") {
        response.destroy();
        finishReject(transportFailure("UPSTREAM_ERROR", "The security engine returned a compressed response."));
        return;
      }
      readJson(response, SECURITY_RESPONSE_LIMITS.maximumBodyBytes, (json, bytes) => {
        if (!json) {
          bytes.fill(0);
          finishReject(transportFailure("UPSTREAM_ERROR", "The security engine did not return JSON."));
          return;
        }
        settled = true;
        resolve({ status, bytes: json });
      });
    });
    upstream.on("error", finishReject);
    guardVerifiedSocket(upstream, verifiedSocket, () => {
      finishReject(transportFailure("TLS_PIN_MISMATCH", "The request did not use the pinned connection."));
    });
    upstream.end(payloadBytes || undefined);
  });

  raw.discard?.fill(0);
  if (!raw.bytes) return { status: raw.status, payload: null };
  let payload;
  try {
    payload = JSON.parse(raw.bytes.toString("utf8"));
  } catch {
    if (raw.status >= 200 && raw.status < 300) {
      throw transportFailure("UPSTREAM_ERROR", "The security engine returned malformed JSON.");
    }
    payload = null;
  } finally {
    raw.bytes.fill(0);
  }
  return { status: raw.status, payload };
}

/**
 * One read-only request to the helmsman-security engine, over pinned HTTPS.
 *
 * Fails with a SecurityError whose code is UNREACHABLE (connection errors and
 * timeouts), TLS_PIN_MISMATCH, UNAUTHORIZED, UPSTREAM_ERROR or TOO_LARGE;
 * HTTP failures also carry `upstreamStatus`. Configuration that can never
 * work fails before any connection with ROUTE_NOT_ALLOWED, METHOD_NOT_ALLOWED,
 * INVALID_PARAMETERS, INVALID_TARGET or PIN_NOT_CONFIGURED.
 *
 * Only the named options are read: there is no way to pass headers, cookies
 * or a method through from the browser's request.
 */
export async function performSecurityUpstreamRequest({
  target,
  targetResolution,
  credentials,
  fingerprint,
  routeId,
  parameters,
  signal,
  version
} = {}) {
  const route = authorizeSecurityRoute(routeId, "GET", parameters);
  const { payload } = await pinnedJsonRequest({
    target,
    targetResolution,
    fingerprint,
    signal,
    version,
    method: "GET",
    path: route.path,
    authorization: () => bearerHeader(credentials)
  });
  return normalizeSecurityResponse(routeId, payload);
}

function patchKeyHeader(patchKey) {
  try {
    return bearerHeader({ token: patchKey });
  } catch {
    throw transportFailure("PATCH_KEY_REFUSED", "The saved patch key is missing or not usable.");
  }
}

/**
 * One patch action (security-patch.mjs's fixed table) with the engine's
 * patch key, over the same pinned HTTPS. Never retried. Besides the read
 * path's codes it fails with PATCH_KEY_REFUSED (401, or a key that can't be
 * sent), PATCH_NOT_ENABLED (a bare 404: the engine has no patch key), or
 * PATCH_REFUSED with `.refusal = {error, reason}` for the engine's plain
 * refusals (busy, expired, stopped, admin_only...).
 */
export async function performSecurityPatchRequest({
  target,
  targetResolution,
  patchKey,
  fingerprint,
  action,
  input,
  signal,
  version
} = {}) {
  const request = authorizePatchAction(action, input);
  const { status, payload } = await pinnedJsonRequest({
    target,
    targetResolution,
    fingerprint,
    signal,
    version,
    method: request.method,
    path: request.path,
    body: request.body,
    authorization: () => patchKeyHeader(patchKey),
    refusals: true,
    timeoutMs: PATCH_TIMEOUT_MS[request.action]
  });
  if (status >= 200 && status < 300) return normalizePatchResponse(action, payload);
  if (status === 401) {
    throw transportFailure("PATCH_KEY_REFUSED", "The security engine refused the saved patch key.", status);
  }
  // A 5xx is the engine's own refusal only when it says so in its own words
  // ({error, reason}: norco couldn't make the preview); anything else is an
  // engine fault.
  if (status >= 500 && !(payload && typeof payload.error === "string" && typeof payload.reason === "string")) {
    throw transportFailure("UPSTREAM_ERROR", `The security engine answered with HTTP ${status}.`, status);
  }
  const refusal = patchRefusal(payload);
  if (status === 404 && (refusal.error === null || payload?.error === "not found")) {
    throw transportFailure("PATCH_NOT_ENABLED", "The security engine has no patch key, so it doesn't take patches from Helmsman.", status);
  }
  const error = new SecurityError(409, "PATCH_REFUSED", refusal.reason);
  error.upstreamStatus = status;
  error.refusal = refusal;
  throw error;
}
