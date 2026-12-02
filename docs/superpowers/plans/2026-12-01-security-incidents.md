# Security Incidents section Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show the security engine's phase-3 incidents, detection status and low-priority events read-only in Helmsman's Security workspace (Overview line, new Incidents page, Helmy counts), after a small engine fix so every incident a merged ping covered records its send result.

**Architecture:** Two PRs. (1) `helmsman-security`: the outbox records a merged route ping on every incident it covers. (2) `helmsman` v1.23.0: four new routes in the fixed connector table (`server/security.mjs`), four owner-only browser routes in `server/control-plane.mjs` through the existing last-good cache, pure renderers in a new `src/ui/security-incidents.js`, controller/routing additions in `src/ui/security.js` and `src/app-v5.js`, a count-only block in Helmy's `security_status`, and demo fakes.

**Tech Stack:** Node.js ESM, `node:test`, vanilla JS UI with escaped-string renderers, `node:sqlite` (engine).

**Spec:** `docs/superpowers/specs/2026-12-01-security-incidents-design.md` (this repo). Engine references: `helmsman-security/docs/detection.md`, `helmsman-security/src/api/public.mjs`.

## Global Constraints

- Helmsman stays read-only toward the engine: GET only, fixed route ids, existing read-only token, no new secret, no detection notifications from Helmsman.
- Responses keep only documented fields; wrong-typed → `null`; engine free-text errors use the `REDACTED` schema.
- Unknown is shown as "unknown", never `0`. Cached data appears only under the existing outage banner with its last-good time.
- No all-clear wording unless the engine answered and every configured `detectionStatus.sources` row is `ok`.
- Helmsman shows exactly what the engine reports for `router` and `routerVpn`; no override.
- Helmy reports counts by engine `title` and machine counts only: never account names, routes, way keys, IPs or timeline lines.
- Obsidian Glass via existing `sec-*` classes in `src/ui/security.css`; sentence case; no exclamation marks; no emoji; state colour always paired with its word; works in Default, Glass Dark, Glass Light and high contrast.
- Run `/slop-patterns:check-ui` on the UI changes before showing them to the owner (owner instruction).
- Version **1.23.0**.
- Commits end with:
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` and `Claude-Session: https://claude.ai/code/session_014qq3h6ZGaKmT9Md1FLG65M`.

## Review Focus

1. **A `notification` value Helmsman doesn't know** (e.g. a future `"pending"`, or `null` after schema normalisation): the badge reads "Notification status unknown", never "Not sent". → Task 4 test.
2. **More than 200 open incidents** (`total > items.length`): the list and Overview line say the list is cut short ("200 of 214 shown"), counts use `total`. → Task 4 test.
3. **Detail for an incident that's gone** (engine answers 404 → `UPSTREAM_ERROR`, `upstreamStatus: 404`): the modal says "This incident is no longer listed by the engine." and doesn't show the engine-down banner. → Task 5 test.
4. **No detection sources configured** (`sources: []`): no all-clear; Incidents page says "No detection sources are configured in the engine." → Task 4 test.
5. **Open list answered but `detectionStatus` unavailable**: open rows show; zero-case wording becomes "No open incidents; detection status unknown ›", never "No open incidents ›". → Task 4 test.

---

## PR 1 — `helmsman-security` (branch `fix/merged-route-notification`)

### Task 1: Record a merged ping on every incident it covers

**Files:**
- Modify: `src/detection/cycle.mjs` (`recordAll`, ~line 80)
- Modify: `src/notify/outbox.mjs` (`idsOf`, `foldHeld`)
- Test: `tests/detection-cycle.test.mjs`, `tests/notify.test.mjs`
- Modify: `docs/detection.md`, three doc fixes in the same PR:
  - "When it notifies": one sentence that a merged message is recorded on every incident it covers.
  - The notification title table gains `new_port` → New listening port and `wireguard_down` → WireGuard down (both exist in `src/notify/message.mjs` `TITLES`; they only show in the tab and `hs-report`, since both are tab priority).
  - "Engine blind": replace "A source that has never succeeded counts from the time the engine started" with what `blind()` in `src/detection/blind.mjs` does: blindness counts from the later of the last successful read and the engine's start, so a restart gives every source a fresh blind period.
  This closes the to-do "`docs/detection.md` title table and blind-from-restart wording".

**Interfaces:**
- Produces: an outbox row's `message` may carry `incidentIds: string[]` for non-summary messages; `incident_id` stays the first id (backward-compatible for old rows). `idsOf(row)` returns `row.message.incidentIds` when it's a non-empty array, else the existing behaviour.

- [ ] **Step 1: Write the failing tests**

In `tests/detection-cycle.test.mjs`, after the existing "one tunnel with 6 ingress rules…" test:

```js
test("a merged route ping records sent on every incident it covers", async () => {
  // same setup as the 6-ingress test, channels ["discord"]
  // ...after afterCollect() adds 7 ways:
  await det.notifyTick();
  const open = det.incidents.list({ state: "open" }).items;
  assert.equal(open.length, 7);
  assert.deepEqual([...new Set(open.map((i) => i.notification))], ["sent"]);
});

test("a merged route ping that gives up records failed on every incident it covers", async () => {
  // makeSender returns { ok: false, error: "HTTP 500" }; advance clock past 30 min with notifyTick calls
  assert.deepEqual([...new Set(open.map((i) => i.notification))], ["failed"]);
});
```

In `tests/notify.test.mjs`: `"held rows with incidentIds fold every id into the summary"` — enqueue one held row with `message.incidentIds: ["a","b"]` and one plain row with `incident_id "c"`; after `foldHeld`, the summary's `incidentIds` deep-equals `["a","b","c"]`.

Existing test "one tunnel with 6 ingress rules…" must still pass unchanged (one row per channel).

- [ ] **Step 2: Run to verify they fail**

Run: `node --test tests/detection-cycle.test.mjs tests/notify.test.mjs`
Expected: the new tests FAIL (only one incident reads `sent`).

- [ ] **Step 3: Implement**

`recordAll`: collect per dedup key `{ channel, message, incidentIds[] }` while looping; enqueue after the loop with `outbox.enqueue(channel, incidentIds[0], { ...message, incidentIds }, now)` only when `incidentIds.length > 1` (single-incident messages unchanged). `idsOf`: prefer a non-empty `row.message.incidentIds`. `foldHeld`: for non-summary rows push `...(r.message.incidentIds ?? (r.incident_id ? [r.incident_id] : []))`. Check `src/notify/send.mjs` ignores the extra `incidentIds` field when building the outgoing body (it must never reach Discord/HA); add an assertion to an existing send test that the posted body has no `incidentIds`.

- [ ] **Step 4: Run the full suite**

Run: `npm test && npm run lint`
Expected: all pass.

- [ ] **Step 5: Commit, push, open PR**

```bash
git checkout -b fix/merged-route-notification
git add src/detection/cycle.mjs src/notify/outbox.mjs tests/detection-cycle.test.mjs tests/notify.test.mjs docs/detection.md
git commit -m "fix(notify): record a merged route ping on every incident it covers"
```
PR body names the to-do it closes. **Owner merges and runs** `cd /opt/helmsman-security && git pull && systemctl restart helmsman-security` on `helmsec` before PR 2 merges.

---

## PR 2 — `helmsman` (branch `feat/security-incidents`, already holds the design commit)

### Task 2: Connector routes and response schemas

**Files:**
- Modify: `server/security.mjs`
- Test: `tests/security-routes.test.mjs`

**Interfaces:**
- Produces: route ids `incidents`, `incident`, `detectionStatus`, `detectionEvents` in `SECURITY_ROUTE_IDS`; `authorizeSecurityRoute(routeId, "GET", params)` → `{ routeId, path }`; `normalizeSecurityResponse(routeId, payload)` schemas for each; exported `INCIDENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u`.

- [ ] **Step 1: Write the failing tests** (`tests/security-routes.test.mjs`)

```js
test("incidents route builds fixed paths and refuses anything else", () => {
  assert.equal(authorizeSecurityRoute("incidents", "GET", {}).path, "/api/v1/incidents");
  assert.equal(authorizeSecurityRoute("incidents", "GET", { state: "open", page: 1, pageSize: 200 }).path,
    "/api/v1/incidents?state=open&page=1&pageSize=200");
  for (const bad of [{ state: "all" }, { pageSize: 201 }, { page: 0 }, { since: "1" }]) {
    assert.throws(() => authorizeSecurityRoute("incidents", "GET", bad), { code: "INVALID_PARAMETERS" });
  }
});
test("incident route accepts only a lower-case UUID", () => {
  const id = "0b8f6c1e-3c2a-4d1b-9e2f-0123456789ab";
  assert.equal(authorizeSecurityRoute("incident", "GET", { id }).path, `/api/v1/incidents/${id}`);
  for (const bad of ["..", ".", id.toUpperCase(), `${id}/x`, "", "a".repeat(36)]) {
    assert.throws(() => authorizeSecurityRoute("incident", "GET", { id: bad }), { code: "INVALID_PARAMETERS" });
  }
});
test("detection routes", () => {
  assert.equal(authorizeSecurityRoute("detectionStatus", "GET", {}).path, "/api/v1/detection/status");
  assert.throws(() => authorizeSecurityRoute("detectionStatus", "GET", { x: "1" }), { code: "INVALID_PARAMETERS" });
  assert.equal(authorizeSecurityRoute("detectionEvents", "GET", { days: 7, page: 1, pageSize: 100 }).path,
    "/api/v1/detection/events?days=7&page=1&pageSize=100");
  for (const days of [0, 8, "x"]) assert.throws(() => authorizeSecurityRoute("detectionEvents", "GET", { days }), { code: "INVALID_PARAMETERS" });
  assert.throws(() => authorizeSecurityRoute("incidents", "POST", {}), { code: "METHOD_NOT_ALLOWED" });
});
test("incident schemas keep documented fields only", () => {
  const out = normalizeSecurityResponse("incident", { id: "x", kind: "login_burst", title: "Many failed logins", secret: "s",
    assets: [{ assetKey: "k", assetName: "n", ip: "1.2.3.4" }], ping: "yes", timeline: [{ at: 1, kind: "auth_fail", assetName: "n", summary: "failed login", raw: "log" }] });
  assert.equal(out.secret, undefined); assert.equal(out.assets[0].ip, undefined);
  assert.equal(out.ping, null); assert.equal(out.timeline[0].raw, undefined);
});
test("detection status redacts free-text errors and keeps only known channels", () => {
  const out = normalizeSecurityResponse("detectionStatus", {
    sources: [{ name: "alerts", state: "issue", reason: "GET https://" + "u:p@host/x failed", lastOkAt: 1 }],
    notify: { discord: { configured: true, lastOkAt: 1, lastError: "https://discord.com/api/webhooks/1/abc" }, slack: { configured: true } }
  });
  assert.doesNotMatch(out.sources[0].reason, /u:p/u);
  assert.doesNotMatch(out.notify.discord.lastError, /webhooks\/1\/abc/u);
  assert.equal(out.notify.slack, undefined);
});
```

Plus a size-cap test mirroring the existing one for `plan` (600 items → capped at 500).

- [ ] **Step 2: Run to verify they fail** — `node --test tests/security-routes.test.mjs` → FAIL (route not allowed).

- [ ] **Step 3: Implement** in `server/security.mjs`: route ids; parameter sets (`state` ∈ {open, closed, accepted}; `days` 1–7 via `boundedInteger`; paging via `withPaging`, extended so query keys are written in the order `state`/`days`, `page`, `pageSize`); `incident` path built only from a value matching `INCIDENT_ID`; schemas per spec §5.1, with `reason` and `lastError` as `REDACTED`, `notify` as `objectOf({ homeAssistant: CHANNEL, discord: CHANNEL })`, `wireguard.peers` as `arrayOf(objectOf({...}))` with the engine's peer field names confirmed from `helmsman-security/src/detection/wireguard.mjs`, `detectionEvents` items including `day` and `count`.

- [ ] **Step 4: Run** — `node --test tests/security-routes.test.mjs tests/security-transport.test.mjs` → PASS.

- [ ] **Step 5: Commit** — `feat(security): connector routes for incidents and detection`

### Task 3: Owner-only browser routes and pinned cache keys

**Files:**
- Modify: `server/control-plane.mjs` (`securityBrowserRoute` ~4286, `loadSecurityRoute` ~4370)
- Test: `tests/security-control-plane.test.mjs`

**Interfaces:**
- Consumes: Task 2 route ids.
- Produces browser paths: `GET /api/v2/security/incidents?state=&page=&pageSize=`, `GET /api/v2/security/incidents/<uuid>`, `GET /api/v2/security/detection/status`, `GET /api/v2/security/detection/events?days=&page=&pageSize=`. Exported constant `SECURITY_OPEN_INCIDENTS_PATH = "/api/v2/security/incidents?state=open&page=1&pageSize=200"` (put it in `server/security.mjs` so UI and server share it). `readSecurityRoute("incidents", { state: "open", page: 1, pageSize: 200 })` and `readSecurityRoute("detectionStatus")` work for Helmy.

- [ ] **Step 1: Write the failing tests**, following the existing "security routes require a signed-in session" / "engine unreachable: last good plan…" tests:
  - `"incident and detection routes require a session and refuse non-GET"` → 401 without session, 405 for POST.
  - `"an unknown subpath under incidents or detection is 404"` (`/api/v2/security/detection/other`, `/api/v2/security/incidents/x/y`).
  - `"the open-incidents read and detection status stay cached past browsing eviction"`: fill > 256 other cache keys, then engine down → both still return `available: false` with their last good body.
  - `"an upstream 404 for an incident detail comes back as UPSTREAM_ERROR with upstreamStatus 404"`.

- [ ] **Step 2: Run** — `node --test tests/security-control-plane.test.mjs` → FAIL.

- [ ] **Step 3: Implement**: extend `securityBrowserRoute` with the four paths (incident id passed as `pathParameters.id`; validation stays in `authorizeSecurityRoute`). In `loadSecurityRoute`, `pinned` is true for `plan`, `holds`, `detectionStatus`, and for `incidents` when `authorized.path === "/api/v1/incidents?state=open&page=1&pageSize=200"`.

- [ ] **Step 4: Run** — `node --test tests/security-control-plane.test.mjs tests/security-routes.test.mjs` → PASS.

- [ ] **Step 5: Commit** — `feat(security): owner-only browser routes for incidents and detection`

### Task 4: Pure renderers for the Incidents page, detail and Overview line

**Files:**
- Create: `src/ui/security-incidents.js`
- Modify: `src/ui/security.js` (export the helpers it needs: `outageBanner`, `securityClock`, `securityAge`, `escapeHtml` re-export, `detailsSection`)
- Modify: `src/ui/security.css` (only new `sec-*` rules the page needs; reuse existing tones)
- Test: create `tests/security-incidents-ui.test.mjs`; add it to `check:security` in `package.json`

**Interfaces:**
- Produces:
  - `detectionHealth(statusResponse) → { known: boolean, blind: Array<{name,lastOkAt,reason}>, problem: Array<{name,reason}>, allReporting: boolean, anyChannel: boolean|null }` — `known` false when the response is unavailable or has no engine; `allReporting` true only when `known`, `sources.length > 0`, and every source `ok`.
  - `notificationBadge(incident, health) → { label, tone }`
  - `closeReasonText(closeReason) → string`
  - `wayKeyText(wayKey) → string`
  - `renderIncidentsOverviewLine({ open, status, now }) → string`
  - `renderSecurityIncidents({ open, status, accepted, closed, events, expanded, now }) → string`
  - `renderIncidentDetail({ detail, now }) → string`
  - Constant `SOURCE_LABELS = { alerts: "Wazuh alerts", dns: "DNS", cloudflare: "Cloudflare", caddy: "Caddy" }`, `PROBE_LABELS = { "dns.answers": "DNS answers", "dns.blocking": "Pi-hole blocks" }`. The keys use **dots**, exactly as the engine's `DNS_PROBES` in `src/api/public.mjs` names them. `dns_answers` / `dns_blocking` with underscores are the incident *kinds*, not probe names, and must not be used here. A probe name not in the table shows the name as sent.

Copy fixed by the spec (use verbatim):

| Case | Text |
|---|---|
| badge `sent` | Notified (success) |
| badge `failed` | Notification failed (danger) |
| badge `ping:false` | Tab only (neutral) |
| badge `ping:true`,`none`, no channel configured | Not sent: no channel set up (warning) |
| badge `ping:true`,`none`, a channel configured | Not sent yet (info) |
| badge anything else | Notification status unknown (neutral) |
| close `quiet` | Closed: no new alerts for the quiet period |
| close `cleared` | Closed: cleared |
| close `route gone` | Closed: route gone |
| close `confirmed by owner` | Closed: you confirmed it |
| close `accepted: <r>` | Accepted: <r> |
| close other | the engine's text |
| state `ok` | Reporting |
| state `issue` | Problem: <reason> |
| source/probe/WireGuard `unknown` | Can't see: <reason> |
| router/routerVpn `unknown` | Unknown: <reason> |
| blind banner with lastOkAt | The engine can't see <label> since <clock>. An empty list here doesn't mean nothing happened. |
| blind banner without lastOkAt | The engine hasn't seen <label> since it started. An empty list here doesn't mean nothing happened. |
| empty, all reporting | No open incidents. All detection sources are reporting. |
| empty, blind/problem | No open incidents that the engine can see. |
| empty, no sources | No detection sources are configured in the engine. |
| Overview, open | <n> open incident(s), <m> notified › |
| Overview, none, all reporting | No open incidents › |
| Overview, none, blind/problem | No open incidents the engine can see › |
| Overview, none, status unknown | No open incidents; detection status unknown › |
| Overview, last-good only | <n> open incidents as of <clock> › |
| Overview, nothing ever | Incidents: unknown › |
| admin note | Accept and "I added this" are done on the engine's admin page. |
| detail, route open | Confirm it on the engine's admin page with **I added this**. |
| detail, other open | You can accept it on the engine's admin page. |
| detail, cap | Older timeline entries aren't shown. (when `timeline.length >= 200`) |
| detail gone (404) | This incident is no longer listed by the engine. |

- [ ] **Step 1: Write the failing tests** — one test per row group above, plus:
  - `"every engine string is escaped"` (title, assetName, summary, accepted reason containing `<img onerror>`).
  - `"accepted: test shows as Accepted: test"`.
  - `"timeline shows newest first"` (engine sends oldest-first).
  - `"router and router VPN unknown are shown as the engine reports and never block the all-clear"`.
  - `"a probe or WireGuard unknown shows Can't see on its row and raises no banner"`.
  - `"probe rows are labelled from dns.answers and dns.blocking"`: a status with `probes: [{ name: "dns.answers", state: "ok" }, { name: "dns.blocking", state: "issue", reason: "failing" }]` renders "DNS answers" Reporting and "Pi-hole blocks" Problem: failing.
  - `"WireGuard peers show their short key and handshake age"`: peers are `{ key, lastHandshakeAgoS }`; `key` is the engine's last 8 characters and is shown as sent.
  - `"an issue source blocks the all-clear but raises no banner"`.
  - Review Focus 1, 2, 4, 5 tests (unknown notification value; `total: 214, items.length: 200` → "200 of 214 shown" and Overview count 214; `sources: []`; status unavailable).
  - `"unavailable with last-good: outage banner + rows; nothing ever: banner alone, no list"`.
  - `"notification channel row: not set up / last sent <clock> / last error shown when present"`.
  - `"low-priority events grouped by day; file changes as N file changes on <machine>"`.

- [ ] **Step 2: Run** — `node --test tests/security-incidents-ui.test.mjs` → FAIL (module missing).

- [ ] **Step 3: Implement** the functions in `src/ui/security-incidents.js`, using `sec-card`, `sec-row`, `sec-banner`, `chip(label, tone)` patterns from `security.js`. Machines: first `assetName`, then "and N more". Times through `securityClock`. `wayKeyText`: `tunnel:<id>` → "Cloudflare tunnel <id>", `tunnel-route:<id>:<host>:<path>` → "Tunnel route <host><path>", `caddy:<host>:<path>` → "Caddy <host><path>", else the key as sent.

- [ ] **Step 4: Run** — `node --test tests/security-incidents-ui.test.mjs tests/security-ui.test.mjs` → PASS.

- [ ] **Step 5: Commit** — `feat(security): incidents page, detail and overview renderers`

### Task 5: Controller, routing, navigation and search

**Files:**
- Modify: `src/ui/security.js` (`createSecurityController`)
- Modify: `src/app-v5.js` (`SECURITY_ROUTES` ~147, route labels ~281, route resolution ~663, active-page check ~8029, search index ~8535, page dispatch ~8818)
- Modify: `index.html` (desktop and mobile `workspace-security-only` nav items: add Incidents between Overview and In Depth, icon `shield` or an existing sprite icon)
- Modify: `scripts/runtime-v5-smoke.mjs` (route lists at ~208 and ~1122 include `security-incidents`; fake API answers the four new paths)
- Test: `tests/security-ui.test.mjs`, `scripts/runtime-v5-smoke.mjs`

**Interfaces:**
- Consumes: Task 3 paths and `SECURITY_OPEN_INCIDENTS_PATH`; Task 4 renderers.
- Produces: controller state `incidents: { open, status, accepted, closed, closedPage, events }`; route `"security-incidents"`; Overview render receives `incidentsLine` markup from `renderIncidentsOverviewLine`.

- [ ] **Step 1: Write the failing tests**
  - `tests/security-ui.test.mjs`: `"the overview loads open incidents and status with the plan and shows the incidents line"`; `"the incidents page polls open incidents and status every SECURITY_POLL_MS and stops when hidden"`; `"collapsed sections load only when opened; Closed shows more in pages of 50"`; `"opening an incident loads its detail; a 404 shows the no-longer-listed text, not the outage banner"` (Review Focus 3); `"a poll refresh keeps an open detail modal open"`.
  - `scripts/runtime-v5-smoke.mjs`: `security-incidents` appears in desktop and mobile Security nav; `#security-incidents` from Media switches to Security; `#incidents` in Security resolves to `security-incidents`; `#incidents` in Infrastructure stays Infrastructure's Incident center; `#incidents` in Media stays Health; search entry `{ workspace: "security", route: "security-incidents", title: "Security incidents", area: "Security", terms: "detection alerts logins" }` exists.

- [ ] **Step 2: Run** — `node --test tests/security-ui.test.mjs && node scripts/runtime-v5-smoke.mjs` → FAIL.

- [ ] **Step 3: Implement**: add `"security-incidents"` to `SECURITY_ROUTES` and label "Incidents"; Security route resolution maps `incidents` → `security-incidents` (a `SECURITY_ROUTE_ALIASES` table, like Media's); `loadPlan` also reads `SECURITY_OPEN_INCIDENTS_PATH` and `/api/v2/security/detection/status` in the same `Promise.all`, keeping last answers on failure the same way; `render()` dispatches the third route; click handlers `data-security-action="open-incident" | "incidents-more" | "go-incidents"`; incident detail uses the existing modal.

- [ ] **Step 4: Run** — `node --test tests/security-ui.test.mjs && npm run check:operations` → PASS.

- [ ] **Step 5: Visual check, then `/slop-patterns:check-ui`**
  Run `npm run demo`, open the Incidents page and Overview at 390 px and 1440 px in Default, Glass Dark, Glass Light and high contrast (webapp-testing skill / Playwright screenshots). Then invoke `/slop-patterns:check-ui` on the changed UI and fix what it reports. Expected: no overlap, every state colour paired with its word, no emoji, sentence case.

- [ ] **Step 6: Commit** — `feat(security): Incidents page in the Security workspace`

### Task 6: Helmy counts

**Files:**
- Modify: `server/agent-tools.mjs` (`security_status` description ~1822, `securityStatusText` ~1900)
- Modify: `server/broker.mjs` (`readSecurity` ~3701)
- Test: `tests/agent.test.mjs` (security_status section ~1861)

**Interfaces:**
- Consumes: `readSecurityRoute("incidents", { state: "open", page: 1, pageSize: 200 })`, `readSecurityRoute("detectionStatus")`; Task 4 `detectionHealth`.
- Produces: `readSecurity.incidents()` and `readSecurity.detectionStatus()` in the broker; context `security.incidents()` / `security.detectionStatus()`.

- [ ] **Step 1: Write the failing tests**
  - `"security_status adds open incidents by kind"` → output contains `Incidents: 2 open (1 notified): 1 Many failed logins, 1 New listening port.`
  - `"security_status names a blind source"` → `Detection: Caddy can't see (no successful read for 41 min).` (reason text as the engine sent it, redacted)
  - `"security_status all clear"` → `Incidents: none open; all detection sources reporting.`
  - `"security_status unknown when either read fails or is last-good only"` → `Incidents: unknown (the engine didn't answer since <clock>).` and no cached count.
  - `"security_status never prints accounts, routes or way keys"` — fixtures with `wayKey: "caddy:vault.example.com:/"`, timeline account `root`, asset names allowed; assert output lacks `vault.example.com`, `root`, `wayKey`.
  - Item-detail mode (`id` passed) output unchanged.

- [ ] **Step 2: Run** — `node --test tests/agent.test.mjs` → FAIL.

- [ ] **Step 3: Implement**: append the block only in list mode; description becomes "…findings, and open security incidents. Read only."

- [ ] **Step 4: Run** — `node --test tests/agent.test.mjs` → PASS.

- [ ] **Step 5: Commit** — `feat(agent): security_status reports open incidents as counts`

### Task 7: Demo engine fakes

**Files:**
- Modify: `scripts/demo.mjs` (`securityEngine` switch ~797)
- Test: `tests/demo.test.mjs`

**Interfaces:**
- Consumes: Task 2 schemas (the demo's answers pass through `normalizeSecurityResponse`).

- [ ] **Step 1: Write the failing test** — `"the demo security engine answers incidents, detail, detection status and events"`: open list has 3 items (a `sent` login burst on 2 machines, a `ping:false` new-port incident with `unknownReason`, a route incident with `wayKey`); `state=accepted` has 1 with `closeReason: "accepted: testing a new service"`; `state=closed` has items with `quiet`, `cleared`, `route gone`, `confirmed by owner`; detection status has `caddy` `unknown` with `lastOkAt`, WireGuard `ok` with peers, router/routerVpn `unknown`, `discord` configured, `homeAssistant` not; events include a file-change row with `count`; `--security-down` serves last-good under the banner. All names use the demo's `.helmsman-demo.test` style, no real hosts.

- [ ] **Step 2: Run** — `node --test tests/demo.test.mjs` → FAIL.

- [ ] **Step 3: Implement** the four cases with UUID ids generated deterministically.

- [ ] **Step 4: Run** — `node --test tests/demo.test.mjs` → PASS.

- [ ] **Step 5: Commit** — `feat(demo): fake incidents and detection status`

### Task 8: Release 1.23.0

**Files:**
- Modify: `package.json` (`version`), any version constant the contracts check (`grep -rn "1.22.0" --exclude-dir=node_modules`), `README.md` (Security section: one paragraph on Incidents, that it's read-only and Accept / I added this live on the engine's admin page)
- Modify: `docs/superpowers/specs/2026-12-01-security-incidents-design.md` status line → "approved, built in v1.23.0"

- [ ] **Step 1: Bump and document.**
- [ ] **Step 2: Full check** — `npm test` (runs check:security, check:operations, check:container, check:public). Expected: all pass. Then `npm run check:visual` if Playwright is available.
- [ ] **Step 3: Commit, push, open PR** — `v1.23.0: Security Incidents section`. PR body: summary, the engine PR dependency ("merge after helmsman-security fix/merged-route-notification is live"), test results, screenshots from Task 5, and the 🤖 attribution line.
