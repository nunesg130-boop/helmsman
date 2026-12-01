import tls from "node:tls";
import { createHash, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";

// Building blocks shared by the connectors that talk to one fixed upstream
// over a DNS answer that was resolved and authorised beforehand (Loki, the
// helmsman-security engine). Every helper reports failures through the
// caller, so each connector keeps its own error codes and wording.

export const SHA256_FINGERPRINT = /^[a-f0-9]{64}$/u;

function normalizedHostname(value) {
  if (typeof value !== "string") return null;
  const unwrapped = value.startsWith("[") && value.endsWith("]")
    ? value.slice(1, -1)
    : value;
  return unwrapped.toLowerCase();
}

/**
 * Checks that a target resolution is internally consistent: the parsed URL
 * matches the stored parts, the authority and base path carry no control or
 * delimiter characters, and the pinned address is an IP of the stated
 * family. Returns `{ target, pinned }`, or null when anything is off.
 */
export function validatedTargetResolution(targetResolution) {
  const { target, pinned } = targetResolution || {};
  if (!target || !pinned || !["http:", "https:"].includes(target.protocol)) return null;
  const pinnedFamily = isIP(pinned.address);
  if (!pinnedFamily || pinnedFamily !== Number(pinned.family)) return null;

  let parsed;
  try {
    parsed = new URL(target.url);
  } catch {
    return null;
  }
  const parsedPort = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
  const parsedBasePath = parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/u, "");
  if (parsed.protocol !== target.protocol
    || parsed.username
    || parsed.password
    || parsed.search
    || parsed.hash
    || normalizedHostname(parsed.hostname) !== normalizedHostname(target.hostname)
    || parsedPort !== Number(target.port)
    || parsedBasePath !== target.basePath
    || parsed.host !== target.authority
    || typeof target.basePath !== "string"
    || target.basePath.length > 512
    || (target.basePath && !target.basePath.startsWith("/"))
    || /[\u0000- \u007f-\u009f\\]/u.test(target.basePath)
    || typeof target.authority !== "string"
    || /[\u0000- \u007f-\u009f/@?#\\]/u.test(target.authority)) {
    return null;
  }
  return { target, pinned };
}

/** A `lookup` that always answers with the authorised address. */
export function pinnedLookup(address, family) {
  return (_hostname, options, callback) => {
    if (options?.all) callback(null, [{ address, family }]);
    else callback(null, address, family);
  };
}

export function appendTargetPath(target, upstreamPathAndQuery) {
  return `${target.basePath}${upstreamPathAndQuery}` || "/";
}

export function clearChunks(chunks) {
  for (const chunk of chunks) {
    if (Buffer.isBuffer(chunk)) chunk.fill(0);
  }
  chunks.length = 0;
}

export function discardResponse(response) {
  response.on("data", (chunk) => {
    if (Buffer.isBuffer(chunk)) chunk.fill(0);
  });
  response.resume();
}

export function htmlResponse(contentType, body) {
  if (contentType === "text/html" || contentType === "application/xhtml+xml") return true;
  const prefix = body.subarray(0, Math.min(body.length, 512)).toString("utf8").trimStart().toLowerCase();
  return prefix.startsWith("<!doctype html")
    || prefix.startsWith("<html")
    || prefix.startsWith("<head")
    || prefix.startsWith("<body");
}

/**
 * Opens a TLS connection to the pinned address and resolves only once the
 * leaf certificate's SHA-256 matches `fingerprint` and is inside its validity
 * window. Nothing is sent before then, so credentials never reach an
 * unverified peer.
 *
 * `errors` builds the caller's errors:
 *   timeout()             the signal aborted
 *   certificateMissing()  no usable leaf certificate
 *   pinMismatch()         the leaf hash differs from the pin
 *   outsideValidity()     the pinned leaf is expired or not yet valid
 *   wrap(error)           every rejection passes through here last
 */
export async function openPinnedSocket({ target, pinned, fingerprint, signal, errors }) {
  const expected = Buffer.from(fingerprint, "hex");
  return new Promise((resolve, reject) => {
    let settled = false;
    const socket = tls.connect({
      host: pinned.address,
      port: target.port,
      family: pinned.family,
      servername: isIP(target.hostname) ? undefined : target.hostname,
      rejectUnauthorized: false,
      ALPNProtocols: ["http/1.1"]
    });
    const cleanup = () => signal?.removeEventListener("abort", onAbort);
    const finishReject = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(errors.wrap(error));
    };
    const onAbort = () => finishReject(errors.timeout());
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    socket.once("error", finishReject);
    socket.once("secureConnect", () => {
      if (settled) return;
      const certificate = socket.getPeerCertificate(true);
      if (!certificate || !Buffer.isBuffer(certificate.raw) || certificate.raw.length < 1) {
        finishReject(errors.certificateMissing());
        return;
      }
      const actual = createHash("sha256").update(certificate.raw).digest();
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
        finishReject(errors.pinMismatch());
        return;
      }
      const validFrom = Date.parse(certificate.valid_from);
      const validTo = Date.parse(certificate.valid_to);
      const now = Date.now();
      if (!Number.isFinite(validFrom) || !Number.isFinite(validTo) || now < validFrom || now > validTo) {
        finishReject(errors.outsideValidity());
        return;
      }
      settled = true;
      cleanup();
      resolve(socket);
    });
  });
}

/**
 * Makes `requestOptions` send the request over exactly `verifiedSocket`.
 * Node ignores createConnection when an agent is set, and agent: false makes
 * a fresh agent, which would open a second, unpinned connection and leave
 * the verified one open forever. Without an agent the request is sent over
 * exactly this socket.
 */
export function useVerifiedSocket(requestOptions, verifiedSocket) {
  delete requestOptions.agent;
  requestOptions.createConnection = () => verifiedSocket;
  requestOptions.rejectUnauthorized = false;
  return requestOptions;
}

/**
 * Fails closed if the request is ever sent over any other connection, and
 * closes the pinned connection once the exchange is over.
 */
export function guardVerifiedSocket(request, verifiedSocket, onWrongSocket) {
  request.once("socket", (socket) => {
    if (socket === verifiedSocket) return;
    socket.destroy();
    request.destroy();
    onWrongSocket();
  });
  request.once("close", () => verifiedSocket.destroy());
}

/**
 * Reads at most `maximum` bytes of `response`. Resolves with the body, or
 * rejects with `{ reason: "too-large" }` (declared or streamed size over the
 * limit) or `{ reason: "failed" }` (the response errored or closed early).
 * Buffered chunks are zeroed on every failure.
 */
export function readBoundedBody(response, maximum) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const chunks = [];
    const fail = (reason) => {
      if (settled) return;
      settled = true;
      clearChunks(chunks);
      reject({ reason });
    };
    const rawLength = response.headers["content-length"];
    if (rawLength !== undefined
      && (!/^\d+$/u.test(String(rawLength)) || Number(rawLength) > maximum)) {
      // Nothing of it will be used: close it now rather than drain it.
      response.destroy();
      fail("too-large");
      return;
    }
    let total = 0;
    response.on("data", (chunk) => {
      if (settled) {
        if (Buffer.isBuffer(chunk)) chunk.fill(0);
        return;
      }
      total += chunk.length;
      if (total > maximum) {
        response.destroy();
        fail("too-large");
        return;
      }
      chunks.push(chunk);
    });
    response.on("error", () => fail("failed"));
    response.on("close", () => {
      if (!response.complete) fail("failed");
    });
    response.on("end", () => {
      if (settled) return;
      settled = true;
      const body = Buffer.concat(chunks, total);
      chunks.length = 0;
      resolve(body);
    });
  });
}
