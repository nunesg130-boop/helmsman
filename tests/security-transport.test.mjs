import assert from "node:assert/strict";
import { once } from "node:events";
import https from "node:https";
import test from "node:test";

import { PATCH_TIMEOUT_MS, performSecurityPatchRequest, performSecurityUpstreamRequest } from "../server/security-transport.mjs";
import { createSelfSignedTlsFixture } from "./helpers/self-signed-tls.mjs";

const TOKEN = "engine_read_token.0123456789";
const {
  key: KEY,
  certificate: CERTIFICATE,
  fingerprint: FINGERPRINT
} = createSelfSignedTlsFixture();
const WRONG_FINGERPRINT = "0".repeat(64);

async function fixtureServer(handler) {
  const requests = [];
  const server = https.createServer({ key: KEY, cert: CERTIFICATE }, (request, response) => {
    const entry = { method: request.method, url: request.url, headers: { ...request.headers }, body: "" };
    requests.push(entry);
    if (request.method === "GET") {
      handler(request, response);
      return;
    }
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      entry.body = Buffer.concat(chunks).toString("utf8");
      handler(request, response);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  return {
    requests,
    close: async () => {
      server.closeAllConnections?.();
      if (!server.listening) return;
      await new Promise((resolve) => server.close(resolve));
    },
    resolution: {
      target: {
        url: `https://localhost:${port}`,
        protocol: "https:",
        hostname: "localhost",
        port,
        basePath: "",
        authority: `localhost:${port}`
      },
      pinned: { address: "127.0.0.1", family: 4 },
      addresses: [{ address: "127.0.0.1", family: 4 }]
    }
  };
}

function json(response, status, body) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

// The engine side sees its connection closed promptly, not drained until the timeout.
async function waitForClose(done) {
  const deadline = Date.now() + 1_500;
  while (done.at === null && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.notEqual(done.at, null, "the upstream connection should be closed promptly");
}

function options(resolution, overrides = {}) {
  return {
    target: resolution.target.url,
    targetResolution: resolution,
    credentials: { token: Buffer.from(TOKEN) },
    fingerprint: FINGERPRINT,
    routeId: "health",
    parameters: {},
    ...overrides
  };
}

test("a correct pin plus token returns the normalised engine response", async (t) => {
  const fixture = await fixtureServer((_request, response) => {
    json(response, 200, { ok: true, version: "0.9.0", lastCycleAt: 1_789_000_000_000, internal: "dropped" });
  });
  t.after(fixture.close);

  const body = await performSecurityUpstreamRequest(options(fixture.resolution));
  assert.deepEqual(body, { ok: true, version: "0.9.0", lastCycleAt: 1_789_000_000_000 });
  assert.equal(fixture.requests.length, 1);
  assert.equal(fixture.requests[0].method, "GET");
  assert.equal(fixture.requests[0].url, "/api/v1/health");
  assert.equal(fixture.requests[0].headers.authorization, `Bearer ${TOKEN}`);

  // Fixed routes with validated parameters reach the engine as authorised.
  await performSecurityUpstreamRequest(options(fixture.resolution, {
    routeId: "vulnerabilities",
    parameters: { kev: true, limit: 10 }
  }));
  assert.equal(fixture.requests[1].url, "/api/v1/vulnerabilities?kev=true&limit=10");

  // Colon-separated, upper-case fingerprints are accepted as the same pin.
  const colons = FINGERPRINT.toUpperCase().match(/../gu).join(":");
  await performSecurityUpstreamRequest(options(fixture.resolution, { fingerprint: colons }));
  assert.equal(fixture.requests.length, 3);
});

test("a wrong pin gives TLS_PIN_MISMATCH and the token is never sent", async (t) => {
  const fixture = await fixtureServer((_request, response) => json(response, 200, { ok: true }));
  t.after(fixture.close);

  await assert.rejects(
    performSecurityUpstreamRequest(options(fixture.resolution, { fingerprint: WRONG_FINGERPRINT })),
    (error) => error?.code === "TLS_PIN_MISMATCH" && !String(error.message).includes(TOKEN)
  );
  assert.equal(fixture.requests.length, 0);

  // A missing or malformed pin is a configuration gap, not a sign of interception.
  for (const fingerprint of [undefined, null, "", "abc", "z".repeat(64)]) {
    await assert.rejects(
      performSecurityUpstreamRequest(options(fixture.resolution, { fingerprint })),
      (error) => error?.code === "PIN_NOT_CONFIGURED"
    );
  }
  assert.equal(fixture.requests.length, 0);
});

test("a 401 gives UNAUTHORIZED", async (t) => {
  const fixture = await fixtureServer((_request, response) => json(response, 401, { error: "unauthorized" }));
  t.after(fixture.close);
  await assert.rejects(
    performSecurityUpstreamRequest(options(fixture.resolution)),
    (error) => error?.code === "UNAUTHORIZED" && error.upstreamStatus === 401
  );

  // A missing or malformed token fails without reaching the engine.
  for (const credentials of [undefined, {}, { token: Buffer.alloc(0) }, { token: Buffer.from("has space") }, { token: Buffer.from("line\r\nX-Evil: 1") }]) {
    await assert.rejects(
      performSecurityUpstreamRequest(options(fixture.resolution, { credentials })),
      (error) => error?.code === "UNAUTHORIZED"
    );
  }
  assert.equal(fixture.requests.length, 1);
});

test("an oversized body gives TOO_LARGE", async (t) => {
  const streamed = await fixtureServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ reason: "x".repeat(1024 * 1024 + 10) }));
  });
  t.after(streamed.close);
  await assert.rejects(
    performSecurityUpstreamRequest(options(streamed.resolution)),
    (error) => error?.code === "TOO_LARGE"
  );

  const chunked = await fixtureServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.write("{\"reason\":\"");
    for (let index = 0; index < 20; index += 1) response.write("y".repeat(64 * 1024));
    response.end("\"}");
  });
  t.after(chunked.close);
  await assert.rejects(
    performSecurityUpstreamRequest(options(chunked.resolution)),
    (error) => error?.code === "TOO_LARGE"
  );

  // The engine's own "response too large" answer is reported the same way.
  const engineRefused = await fixtureServer((_request, response) => json(response, 507, { error: "response too large" }));
  t.after(engineRefused.close);
  await assert.rejects(
    performSecurityUpstreamRequest(options(engineRefused.resolution)),
    (error) => error?.code === "TOO_LARGE"
  );
});

test("the browser's cookies or headers are never forwarded", async (t) => {
  const fixture = await fixtureServer((_request, response) => json(response, 200, { ok: true }));
  t.after(fixture.close);

  await performSecurityUpstreamRequest({
    ...options(fixture.resolution),
    // Anything a careless caller might pass through from the browser request.
    headers: { cookie: "helmsman_session=browser-secret", "x-forwarded-for": "203.0.113.9", authorization: "Bearer browser-token" },
    cookies: { helmsman_session: "browser-secret" },
    request: { headers: { cookie: "helmsman_session=browser-secret" } }
  });
  const [request] = fixture.requests;
  assert.deepEqual(Object.keys(request.headers).sort(), ["accept", "accept-encoding", "authorization", "connection", "host", "user-agent"]);
  assert.equal(request.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(request.headers.cookie, undefined);
  assert.equal(request.headers["x-forwarded-for"], undefined);
  assert.equal(request.headers["accept-encoding"], "identity");
  assert.equal(request.headers.host, fixture.resolution.target.authority);
});

test("engine failures, redirects, bad content and unreachable targets map to fixed codes", async (t) => {
  const redirect = await fixtureServer((_request, response) => {
    response.writeHead(302, { location: "https://example.invalid/steal" });
    response.end();
  });
  t.after(redirect.close);
  await assert.rejects(performSecurityUpstreamRequest(options(redirect.resolution)), (error) => error?.code === "UPSTREAM_ERROR");

  const failing = await fixtureServer((_request, response) => json(response, 500, { error: "internal error" }));
  t.after(failing.close);
  await assert.rejects(
    performSecurityUpstreamRequest(options(failing.resolution)),
    (error) => error?.code === "UPSTREAM_ERROR" && error.upstreamStatus === 500
  );

  const notFound = await fixtureServer((_request, response) => json(response, 404, { error: "not found" }));
  t.after(notFound.close);
  await assert.rejects(
    performSecurityUpstreamRequest(options(notFound.resolution, { routeId: "planItem", parameters: { id: "0123456789abcdef" } })),
    (error) => error?.code === "UPSTREAM_ERROR" && error.upstreamStatus === 404
  );

  const html = await fixtureServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end("<!doctype html><title>login</title>");
  });
  t.after(html.close);
  await assert.rejects(performSecurityUpstreamRequest(options(html.resolution)), (error) => error?.code === "UPSTREAM_ERROR");

  const malformed = await fixtureServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end("{not json");
  });
  t.after(malformed.close);
  await assert.rejects(performSecurityUpstreamRequest(options(malformed.resolution)), (error) => error?.code === "UPSTREAM_ERROR");

  const compressed = await fixtureServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" });
    response.end("{}");
  });
  t.after(compressed.close);
  await assert.rejects(performSecurityUpstreamRequest(options(compressed.resolution)), (error) => error?.code === "UPSTREAM_ERROR");

  const closed = await fixtureServer(() => {});
  const closedResolution = closed.resolution;
  await closed.close();
  await assert.rejects(performSecurityUpstreamRequest(options(closedResolution)), (error) => error?.code === "UNREACHABLE");

  const stalled = await fixtureServer(() => {});
  t.after(stalled.close);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 50);
  await assert.rejects(
    performSecurityUpstreamRequest(options(stalled.resolution, { signal: controller.signal })),
    (error) => error?.code === "UNREACHABLE"
  );
});

test("error and oversized responses are torn down instead of drained", async (t) => {
  const closed = [];
  const endless = (status, headers = {}) => fixtureServer((_request, response) => {
    const done = { at: null };
    closed.push(done);
    response.on("close", () => { done.at = Date.now(); });
    response.writeHead(status, { "content-type": "application/json", ...headers });
    const chunk = "z".repeat(16 * 1024);
    const timer = setInterval(() => {
      if (response.destroyed || response.writableEnded) clearInterval(timer);
      else response.write(chunk);
    }, 5);
    response.on("close", () => clearInterval(timer));
  });

  const failing = await endless(500);
  t.after(failing.close);
  let started = Date.now();
  await assert.rejects(
    performSecurityUpstreamRequest(options(failing.resolution)),
    (error) => error?.code === "UPSTREAM_ERROR" && error.upstreamStatus === 500
  );
  assert.ok(Date.now() - started < 2_000, "a 500 must not wait for its endless body");
  await waitForClose(closed[0]);

  const declared = await endless(200, { "content-length": String(50 * 1024 * 1024) });
  t.after(declared.close);
  started = Date.now();
  await assert.rejects(
    performSecurityUpstreamRequest(options(declared.resolution)),
    (error) => error?.code === "TOO_LARGE"
  );
  assert.ok(Date.now() - started < 2_000, "a declared oversized body must not be drained");
  await waitForClose(closed[1]);
});

test("routes and targets are validated before any connection is made", async (t) => {
  const fixture = await fixtureServer((_request, response) => json(response, 200, { ok: true }));
  t.after(fixture.close);

  await assert.rejects(
    performSecurityUpstreamRequest(options(fixture.resolution, { routeId: "summary" })),
    (error) => error?.code === "ROUTE_NOT_ALLOWED"
  );
  await assert.rejects(
    performSecurityUpstreamRequest(options(fixture.resolution, { routeId: "planItem", parameters: { id: "abc" } })),
    (error) => error?.code === "INVALID_PARAMETERS"
  );
  const http = { ...fixture.resolution, target: { ...fixture.resolution.target, protocol: "http:", url: fixture.resolution.target.url.replace("https:", "http:") } };
  await assert.rejects(
    performSecurityUpstreamRequest(options(http, { target: http.target.url })),
    (error) => error?.code === "INVALID_TARGET"
  );
  await assert.rejects(
    performSecurityUpstreamRequest(options({ ...fixture.resolution, pinned: { address: "rebinding.invalid", family: 4 } })),
    (error) => error?.code === "INVALID_TARGET"
  );
  await assert.rejects(
    performSecurityUpstreamRequest(options(fixture.resolution, { target: "https://other.example.test:9443" })),
    (error) => error?.code === "INVALID_TARGET"
  );
  assert.equal(fixture.requests.length, 0);
});

const PATCH_KEY = "engine_patch_key.9876543210";

function patchOptions(resolution, overrides = {}) {
  return {
    target: resolution.target.url,
    targetResolution: resolution,
    patchKey: Buffer.from(PATCH_KEY),
    fingerprint: FINGERPRINT,
    action: "preview",
    input: { vmid: 110 },
    ...overrides
  };
}

test("patch request uses the patch key, POST JSON, pinned", async (t) => {
  const fixture = await fixtureServer((_request, response) => json(response, 200, { job: { id: "dddddddddddd", reason: "x" }, view: { ok: true } }));
  t.after(fixture.close);
  const body = await performSecurityPatchRequest(patchOptions(fixture.resolution));
  assert.deepEqual(body, { job: { id: "dddddddddddd" }, view: { ok: true } });
  const [sent] = fixture.requests;
  assert.equal(sent.method, "POST");
  assert.equal(sent.url, "/api/v1/patch/preview");
  assert.equal(sent.headers.authorization, `Bearer ${PATCH_KEY}`);
  assert.equal(sent.headers["content-type"], "application/json");
  assert.equal(sent.body, JSON.stringify({ vmid: 110 }));
  assert.equal(Number(sent.headers["content-length"]), Buffer.byteLength(sent.body));

  await performSecurityPatchRequest(patchOptions(fixture.resolution, { action: "job", input: { jobId: "dddddddddddd" } }));
  assert.equal(fixture.requests[1].method, "GET");
  assert.equal(fixture.requests[1].url, "/api/v1/patch/job/dddddddddddd");
  assert.equal(fixture.requests[1].body, "");
});

test("a wrong pin never sends the patch key", async (t) => {
  const fixture = await fixtureServer((_request, response) => json(response, 200, {}));
  t.after(fixture.close);
  await assert.rejects(
    performSecurityPatchRequest(patchOptions(fixture.resolution, { fingerprint: WRONG_FINGERPRINT })),
    (error) => error?.code === "TLS_PIN_MISMATCH"
  );
  assert.equal(fixture.requests.length, 0);
});

test("read transport still refuses anything but its GET routes", async () => {
  await assert.rejects(
    performSecurityUpstreamRequest({ target: "https://x.test", routeId: "preview", fingerprint: FINGERPRINT }),
    (error) => error?.code === "ROUTE_NOT_ALLOWED"
  );
});

test("401 maps to PATCH_KEY_REFUSED and a bare 404 to PATCH_NOT_ENABLED", async (t) => {
  let status = 401;
  const fixture = await fixtureServer((_request, response) => json(response, status, { error: status === 401 ? "unauthorized" : "not found" }));
  t.after(fixture.close);
  await assert.rejects(performSecurityPatchRequest(patchOptions(fixture.resolution)), (error) => error?.code === "PATCH_KEY_REFUSED");
  status = 404;
  await assert.rejects(performSecurityPatchRequest(patchOptions(fixture.resolution)), (error) => error?.code === "PATCH_NOT_ENABLED");
});

test("409 body surfaces the refusal reason", async (t) => {
  const fixture = await fixtureServer((_request, response) => json(response, 409, { error: "busy", reason: "A patch is already running." }));
  t.after(fixture.close);
  await assert.rejects(performSecurityPatchRequest(patchOptions(fixture.resolution)), (error) => {
    assert.equal(error.code, "PATCH_REFUSED");
    assert.equal(error.status, 409);
    assert.deepEqual(error.refusal, { error: "busy", reason: "A patch is already running." });
    return true;
  });
});

test("a 403 admin_only and a 404 not_found with a reason are refusals, not key errors", async (t) => {
  let answer = [403, { error: "admin_only", reason: "That can only be done on the admin page." }];
  const fixture = await fixtureServer((_request, response) => json(response, ...answer));
  t.after(fixture.close);
  await assert.rejects(performSecurityPatchRequest(patchOptions(fixture.resolution, { action: "stop", input: {} })), (error) => error.code === "PATCH_REFUSED" && error.refusal.error === "admin_only");
  answer = [404, { error: "not_found", reason: "No such preview." }];
  await assert.rejects(performSecurityPatchRequest(patchOptions(fixture.resolution, { action: "cancel", input: { jobId: "dddddddddddd" } })), (error) => error.code === "PATCH_REFUSED" && error.refusal.reason === "No such preview.");
});

test("an invalid patch action fails before any connection", async (t) => {
  const fixture = await fixtureServer((_request, response) => json(response, 200, {}));
  t.after(fixture.close);
  await assert.rejects(performSecurityPatchRequest(patchOptions(fixture.resolution, { action: "settings" })), (error) => error?.code === "INVALID_PATCH_ACTION");
  await assert.rejects(performSecurityPatchRequest(patchOptions(fixture.resolution, { patchKey: Buffer.from("has space") })), (error) => error?.code === "PATCH_KEY_REFUSED" || error?.code === "UNAUTHORIZED");
  assert.equal(fixture.requests.length, 0);
});

test("a preview may take minutes: patch actions get their own longer wait", () => {
  assert.ok(PATCH_TIMEOUT_MS.preview >= 5 * 60_000, "a preview runs apt on the machine and can take minutes");
  assert.ok(PATCH_TIMEOUT_MS.confirm >= 30_000);
  assert.equal(PATCH_TIMEOUT_MS.job, 10_000, "following a job stays a quick read");
});

test("a preview the engine answers after 11 s still succeeds", { timeout: 60_000 }, async (t) => {
  const fixture = await fixtureServer((_request, response) => setTimeout(() => json(response, 200, { job: { id: "dddddddddddd" }, view: { ok: true } }), 11_000));
  t.after(fixture.close);
  const body = await performSecurityPatchRequest(patchOptions(fixture.resolution));
  assert.equal(body.view.ok, true);
});

test("the engine's 502 with its own sentence is passed on as a refusal", async (t) => {
  const fixture = await fixtureServer((_request, response) => json(response, 502, { error: "unreachable", reason: "Couldn't reach norco." }));
  t.after(fixture.close);
  await assert.rejects(performSecurityPatchRequest(patchOptions(fixture.resolution)), (error) => {
    assert.equal(error.code, "PATCH_REFUSED");
    assert.equal(error.refusal.reason, "Couldn't reach norco.");
    return true;
  });
});

test("a 5xx without the engine's own JSON is still an engine error", async (t) => {
  const fixture = await fixtureServer((_request, response) => { response.writeHead(500, { "content-type": "text/plain" }); response.end("boom"); });
  t.after(fixture.close);
  await assert.rejects(performSecurityPatchRequest(patchOptions(fixture.resolution)), (error) => error.code === "UPSTREAM_ERROR");
});
