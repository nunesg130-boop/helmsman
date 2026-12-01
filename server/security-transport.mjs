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

// One read from the helmsman-security engine. HTTPS with a pinned leaf
// certificate only, a bearer token sent only after the pin has been checked,
// a fixed set of request headers (nothing from the browser is ever passed
// through), no redirects, no compression, and a body of at most 1 MiB.

const TIMEOUT_MS = 10_000;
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

/**
 * Performs one authorised, read-only engine request and resolves with the
 * normalised body. Errors are SecurityErrors whose code is UNREACHABLE,
 * TLS_PIN_MISMATCH, UNAUTHORIZED, UPSTREAM_ERROR or TOO_LARGE; HTTP failures
 * also carry `upstreamStatus`. Configuration that can never work fails before
 * any connection with ROUTE_NOT_ALLOWED, METHOD_NOT_ALLOWED,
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
  const { target: resolved, pinned } = resolvedTarget(target, targetResolution);
  const pin = normalizedFingerprint(fingerprint);
  if (!pin) {
    throw transportFailure("PIN_NOT_CONFIGURED", "The security engine needs a SHA-256 certificate fingerprint to pin.");
  }
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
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
    authorization = bearerHeader(credentials);
  } catch (error) {
    verifiedSocket.destroy();
    throw error;
  }
  const userAgent = typeof version === "string" && VERSION.test(version) ? `Helmsman/${version}` : "Helmsman";
  const requestOptions = useVerifiedSocket({
    protocol: "https:",
    hostname: resolved.hostname,
    port: resolved.port,
    method: "GET",
    path: appendTargetPath(resolved, route.path),
    headers: {
      Host: resolved.authority,
      Accept: "application/json",
      "Accept-Encoding": "identity",
      Authorization: authorization,
      "User-Agent": userAgent,
      Connection: "close"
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
    const upstream = https.request(requestOptions, (response) => {
      const status = Number(response.statusCode || 502);
      if (status < 200 || status >= 300) {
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
      readBoundedBody(response, SECURITY_RESPONSE_LIMITS.maximumBodyBytes).then((body) => {
        if (settled) {
          body.fill(0);
          return;
        }
        const contentType = String(response.headers["content-type"] || "")
          .split(";", 1)[0]
          .trim()
          .toLowerCase();
        if (contentType !== "application/json" || htmlResponse(contentType, body)) {
          body.fill(0);
          finishReject(transportFailure("UPSTREAM_ERROR", "The security engine did not return JSON."));
          return;
        }
        settled = true;
        resolve(body);
      }, (failure) => {
        finishReject(failure.reason === "too-large"
          ? transportFailure("TOO_LARGE", "The security engine response exceeded its safety limit.")
          : transportFailure("UNREACHABLE", "The security engine response ended unexpectedly."));
      });
    });
    upstream.on("error", finishReject);
    guardVerifiedSocket(upstream, verifiedSocket, () => {
      finishReject(transportFailure("TLS_PIN_MISMATCH", "The request did not use the pinned connection."));
    });
    upstream.end();
  });

  let payload;
  try {
    payload = JSON.parse(raw.toString("utf8"));
  } catch {
    throw transportFailure("UPSTREAM_ERROR", "The security engine returned malformed JSON.");
  } finally {
    raw.fill(0);
  }
  return normalizeSecurityResponse(routeId, payload);
}
