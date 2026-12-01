# Helmsman Security tab Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An owner-only Security workspace in Helmsman shows the security engine's posture and ranked "Do next" list. It also covers done-marks confirmed by real scans, Home Assistant push alerts for new urgent items, and read-only access for Helmy.

**Architecture:**
- **Connector.** A new single-instance infrastructure service type, `security`, reads the helmsman-security engine. It uses an HTTPS GET-only API with a bearer token and a pinned certificate, following the Loki connector pattern.
- **Server.** The server proxies a fixed set of engine routes to the browser, keeps the owner's done-marks in its own file, and runs a small watcher that sends pushes through the agent's Home Assistant notify settings.
- **Browser.** The UI is a new module, `src/ui/security.js`, mounted as a fourth workspace.

**Tech Stack:** Node (Helmsman's existing server, no new dependencies), vanilla ES modules in the browser, `node --test`.

**Spec:** `docs/superpowers/specs/2026-11-30-security-tab-design.md` (copied from helmsman-security) (§5.2–5.7; §5.1 describes the engine data). The engine API is already shipped: `helmsman-security` PR #19 and #20.

## Global Constraints

- **Helmsman's connector boundaries apply** (`docs/ADDING-A-CONNECTOR.md`, `CONTRIBUTING.md`):
  - fixed upstream routes only, with bounded inputs and responses;
  - destination validation, redaction, least privilege;
  - token stored write-only and encrypted;
  - no generic proxy, no action routes.
- **Engine connection:** HTTPS only. TLS mode `pinned` is required, with a SHA-256 certificate fingerprint. Auth is `bearer` (the engine's read-only API token).
- **Engine routes Helmsman may call (GET only):**
  - `/api/v1/health`, `/api/v1/plan`, `/api/v1/plan/{16 hex}`, `/api/v1/holds`;
  - `/api/v1/posture`, `/api/v1/assets`, `/api/v1/assets/{key}`, `/api/v1/issues`, `/api/v1/unknowns`;
  - `/api/v1/exposure`, `/api/v1/images`;
  - `/api/v1/vulnerabilities` with query keys `asset`, `source`, `kev`, `fix`, `severity`, `limit`, `offset` only.
- **Owner only:** every `/api/v2/security/*` route calls `authenticate()`. Today every session is the owner. Add a code comment naming this as the gate that must check the owner role once viewer accounts exist.
- **Never guess, in the UI too:**
  - unknown shows as "unknown", never 0 or blank;
  - stale engine data shows a banner and is never presented as current;
  - a done-mark never counts as fixed.
- **Tier names on screen:** "Fix now", "This week", "Routine updates", "Waiting on a fix".
- **Effort labels:** "Quick", "Takes work".
- **Done-mark lapse:** 2 days (`172_800_000` ms).
- **Alerts:**
  - fire for new or escalated tier-1 items;
  - at most once per item id per 7 days;
  - the first poll after setup records a baseline silently;
  - engine-not-reporting fires after 45 minutes, with one recovery push;
  - security pushes have their own budget of 6 per hour, separate from the agent's.
- **UI:** existing components and all three themes (Default, Glass Dark, Glass Light). `npm test` and `npm run check:visual` must pass.
- **Version:** 1.21.0, everywhere 1.20.0 appears today (package.json, Dockerfile ARG, README header and release notes, GITHUB.md paths), following the existing release convention.
- **Commit trailers on every commit:**
  ```
  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
  Claude-Session: https://claude.ai/code/session_014qq3h471xA47WJUgpbcwCv
  ```

## Review Focus

1. **Engine unreachable or returning 401 mid-session.** The Overview shows the "not reporting" banner with the last good time and keeps the last plan, marked out of date, with no blank page. Pinned in Task 3.
2. **The engine's plan has never been computed** (`computedAt: null`). The UI shows "The engine hasn't built a plan yet. This is not 'nothing to do'.", never an empty "All clear". Pinned in Task 6.
3. **A done-mark on an item that later becomes `unverified` or changes tier.** The mark keeps its state by item id, and posture is unchanged. Pinned in Task 4.
4. **An HA notify call that fails** (HA down). No crash and no retry storm. The alert is retried on the next poll at most, still counted once per 7 days only when sent. Pinned in Task 5.
5. **Phone width (~380px).** No horizontal scroll, and the Do next lines wrap. Pinned in Task 6 (visual check at mobile width).

---

### Task 1: Pinned HTTPS transport shared with Loki, plus the security route table

**Files:**
- Create: `server/pinned-transport.mjs` (extracted from `server/loki-transport.mjs`: target-resolution validation, pinned lookup, pinned TLS socket with fingerprint check, bounded body read)
- Modify: `server/loki-transport.mjs` (use the extracted helpers; behaviour unchanged)
- Create: `server/security.mjs` (route table, query validation, response normalisation and caps)
- Create: `server/security-transport.mjs` (`performSecurityUpstreamRequest`)
- Test: `tests/security-routes.test.mjs`, `tests/security-transport.test.mjs`; all `tests/loki-*.test.mjs` stay green

**Interfaces:**
- Produces from `server/security.mjs`:
  - `SECURITY_ROUTE_IDS`: `health`, `plan`, `planItem`, `holds`, `posture`, `assets`, `asset`, `issues`, `unknowns`, `exposure`, `images`, `vulnerabilities`.
  - `authorizeSecurityRoute(routeId, method = "GET", parameters = {}) → { routeId, path }`. Rules:
    - it throws a `ControlPlaneError`-style object with a code for non-GET, an unknown id, or bad parameters;
    - `planItem.id` must match `/^[0-9a-f]{16}$/`;
    - `asset.key` is URI-encoded and limited to 200 characters;
    - `vulnerabilities` accepts only the allowed keys, with `limit` ≤ 200.
  - `normalizeSecurityResponse(routeId, payload) → object`. It keeps only the documented fields for each route. Strings are capped at 512 characters, arrays at 500, and the whole body at 1 MiB, with a reject above that.
- Produces from `server/security-transport.mjs`: `performSecurityUpstreamRequest({ target, targetResolution, credentials:{token}, fingerprint, routeId, parameters, signal }) → Promise<object>`. Its timeout is 10 s. Errors carry a `code`: `UNREACHABLE`, `TLS_PIN_MISMATCH`, `UNAUTHORIZED`, `UPSTREAM_ERROR` or `TOO_LARGE`.

- [ ] **Step 1: Write the failing tests.**
  - In `tests/security-routes.test.mjs`:
    - `test("only the fixed GET routes are allowed")`: POST is rejected, an unknown id is rejected, and `plan` returns `/api/v1/plan`.
    - `test("plan item ids must be 16 hex characters")`: `abc` is rejected, `0123456789abcdef` is allowed.
    - `test("vulnerability queries accept only known keys and a bounded limit")`.
    - `test("responses keep documented fields only and are capped")`.
  - In `tests/security-transport.test.mjs`, against a local HTTPS fixture server with a self-signed cert:
    - a correct pin plus token works;
    - a wrong pin gives `TLS_PIN_MISMATCH`;
    - a 401 gives `UNAUTHORIZED`;
    - an oversized body gives `TOO_LARGE`;
    - the browser's cookies or headers are never forwarded.
- [ ] **Step 2: Run them.** Command: `node --test tests/security-routes.test.mjs tests/security-transport.test.mjs`. Expected: FAIL (modules missing).
- [ ] **Step 3: Implement.** Extract the pinned helpers first and confirm the Loki tests still pass. Then build the security modules on top of them.
- [ ] **Step 4: Run them.** Command: `node --test tests/security-*.test.mjs tests/loki-*.test.mjs`. Expected: PASS.
- [ ] **Step 5: Commit.** Message: `feat(security): pinned transport shared with Loki; fixed engine route table`.

### Task 2: `security` connector type

**Files:**
- Modify:
  - `server/state.mjs` (add `"security"` to `INFRASTRUCTURE_SERVICE_TYPES`, at most one instance)
  - `server/control-plane.mjs` (`SERVICE_DEFINITIONS.security`; create and update validation: HTTPS, pinned fingerprint required, bearer token)
  - `server/broker.mjs` (`executeSecurityRead(input)` like `executeLokiRead`; a health probe)
  - `src/app-v5.js` (connection form entry, label, category)
  - `src/ui/operations-views.js` (name, role, icon entry)
  - `styles.css` (`.source-security`)
- Create: `server/security-probes.mjs` (health probe: `/api/v1/health` plus `/api/v1/plan` `stale`)
- Test: `tests/state-infrastructure-targets.test.mjs` (or `tests/infrastructure-service-control-plane.test.mjs`), `tests/security-probes.test.mjs`

**Interfaces:**
- Consumes: Task 1's `authorizeSecurityRoute`, `performSecurityUpstreamRequest`, `normalizeSecurityResponse`.
- Produces:
  - `SERVICE_DEFINITIONS.security` = `{ name: "Helmsman Security engine", role: "Security posture and fix plan", category: "observability", authMode: "bearer", credentialFields: ["token"] }`. The token hint reads: "The engine's read-only API token. Stored encrypted and sent only to the engine."
  - Broker `executeSecurityRead({ service, target, targetResolution, credentials, routeId, parameters }) → Promise<object>`, the normalised body.
  - Probe result `{ status: "healthy"|"degraded"|"failed", detail }`:
    - degraded when the engine's `/health.ok` is false or `/plan.stale` is true;
    - failed when the engine can't be reached or the pin is wrong.
- [ ] **Step 1: Write the failing tests.**
  - `test("a security connection needs HTTPS, a pinned fingerprint and a token")`.
  - `test("only one security connection can exist")`.
  - `test("the probe is degraded when the engine's plan is stale, failed when unreachable")`.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement**, following the Loki connector rows in `docs/ADDING-A-CONNECTOR.md` (the infrastructure connectors section). Add a source icon (`assets/services/security.svg`, an original simple shield glyph drawn for Helmsman, with the license noted as Helmsman's own in `THIRD_PARTY_NOTICES.md`), and register it in the Dockerfile and contract scripts as the guide lists.
- [ ] **Step 4: Run them.** Command: `npm test`. Expected: PASS.
- [ ] **Step 5: Commit.** Message: `feat(security): engine connector (pinned HTTPS, bearer token, health probe)`.

### Task 3: Browser-facing security API (owner only) with last-good cache

**Files:**
- Modify: `server/control-plane.mjs` (routes under `/api/v2/security/`)
- Create: `server/security-cache.mjs`
- Test: `tests/security-control-plane.test.mjs`

**Interfaces:**
- Consumes: `executeSecurityRead` (Task 2).
- Produces the browser routes. All are GET, all `authenticate(request, { requireCsrf: false })`, and every response wraps the engine body:
  - `GET /api/v2/security/plan` → `{ available, reason, fetchedAt, lastGoodAt, engine: <plan body>|null }`;
  - `GET /api/v2/security/plan/:id?page=&pageSize=` → `{ available, reason, engine }`;
  - `GET /api/v2/security/holds`;
  - `GET /api/v2/security/in-depth/:section`, where section ∈ `machines`, `machine/:key`, `routes`, `images`, `unknowns`, `vulnerabilities`.
- `createSecurityCache({ ttlMs = 60_000 }) → { get(key, loader) }`:
  - it serves a fresh value within the TTL;
  - on a loader failure it returns the last good value with `available: false`, `reason: <code>` and `lastGoodAt`;
  - with no last good value it returns `{ available: false, reason, engine: null }`.
- [ ] **Step 1: Write the failing tests.**
  - `test("security routes require a signed-in session")`: 401 without a session.
  - `test("non-GET is refused")`.
  - `test("engine unreachable: last good plan is returned with available:false and lastGoodAt")`.
  - `test("engine unreachable and nothing cached: available:false, engine:null")`.
  - `test("no security connection configured: available:false, reason NOT_CONFIGURED")`.
  - `test("plan item and in-depth routes pass validated parameters only")`.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.** Put an owner-gate comment at the shared helper.
- [ ] **Step 4: Run them.** Command: `npm test`. Expected: PASS.
- [ ] **Step 5: Commit.** Message: `feat(security): owner-only browser API with last-good cache`.

### Task 4: Done-marks store and reconciliation

**Files:**
- Create: `server/security-marks.mjs` (file `security-marks.json` beside `state.json`, same atomic-write pattern as `server/acknowledgements.mjs`)
- Modify: `server/control-plane.mjs`:
  - `POST /api/v2/security/marks` with body `{ itemId, evidenceAt }`, CSRF required;
  - `DELETE /api/v2/security/marks/:itemId`, CSRF required;
  - mark states merged into the `/plan` response as `marks`.
- Modify: `server/broker.mjs` (create and wire the store)
- Test: `tests/security-marks.test.mjs`

**Interfaces:**
- `createSecurityMarkStore({ dataDir, guard, clock }) → { add(itemId, evidenceAt), remove(itemId), reconcile(plan, now) → Map<itemId, MarkView> }`.
- **Limits:** 200 entries, `itemId` matching `/^[0-9a-f]{16}$/`, and the lapse in the Global Constraints.
- **MarkView** is `{ state, markedAt, message }`. The `state` values follow spec §5.4 exactly:

| state | when | message |
|---|---|---|
| `waiting` | the item is in the plan and its `evidenceAt` ≤ the mark's `evidenceAt` | "Done, waiting for a scan to confirm" |
| `confirmed` | the item is resolved in `plan.sinceLastWeek.resolved` with resolution `fixed`, or is absent; shown for 24 h, then the mark is dropped | "Confirmed fixed" |
| `contradicted` | the item is in the plan and its `evidenceAt` > the mark's `evidenceAt` | "Still present after you marked it done" |
| `updated-upstream` | as `contradicted`, but the kind is `image-pull` and `target.digest` changed since the mark | "Updated; waiting on the image maker" |
| `lapsed` | 2 days and no newer evidence; the mark is dropped and this shows once | "No scan confirmed this" |
| `other` | resolved with another resolution (`accepted`, `excluded`, `no longer running`, and so on) | the resolution text; the mark is dropped |

- The mark stores `{ itemId, markedAt, evidenceAt, kind, digest }`. Plan tiers and posture are never changed by marks.
- [ ] **Step 1: Write the failing tests:** one per table row, plus:
  - `test("a mark survives the item becoming unverified or changing tier")`;
  - `test("marks never change posture or counts")`;
  - `test("invalid item ids and over-limit adds are refused")`;
  - `test("the file is written atomically and reloaded")`.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them.** Command: `npm test`. Expected: PASS.
- [ ] **Step 5: Commit.** Message: `feat(security): done-marks confirmed or contradicted by real scans`.

### Task 5: Security watcher and push alerts

**Files:**
- Create: `server/security-watch.mjs` (state file `security-alerts.json`)
- Modify:
  - `server/agent.mjs`: export `notifySecurity(title, message) → {sent, reason}` on the agent API. It uses the same HA target and `sendTo`, with its own `RateWindow` of 6 per hour, and no `force`.
  - `server/broker.mjs` (start and stop the watcher with the agent)
- Test: `tests/security-watch.test.mjs`

**Interfaces:**
- `createSecurityWatcher({ readPlan: () => Promise<{available, engine, lastGoodAt}>, notify: (title, message) => Promise<{sent}>, store, clock, intervalMs = 300_000 }) → { start(), stop(), tick() }`.
- **Alert rules:**
  - **First successful read ever:** record the ids of tier-1 items as the baseline and send nothing.
  - **Later reads:** a tier-1 item alerts when its id isn't in the baseline, or when its `escalatedAt` is newer than the last value seen. It doesn't alert if that id was alerted within 7 days.
    - Push title: `Security: fix now`.
    - Push message: `<label>: <action>. <why>` plus `Exploited: <up to 3 KEV CVEs>`.
  - **Engine down:** when `available` is false or `engine.stale` is true for longer than 45 minutes, send one push: `Security engine not reporting since <time>`. When it reports again, send one push: `Security engine reporting again`.
  - **Failed sends:** a failed or rate-limited `notify` is not recorded as sent, so it is retried on the next tick.
  - **No notify target configured:** the watcher records `alertsOff: true`, which Task 6 shows.
- [ ] **Step 1: Write the failing tests:**
  - `test("first read is a silent baseline")`;
  - `test("a new tier-1 item alerts once")`;
  - `test("an escalated item alerts; the same id doesn't alert again within 7 days")`;
  - `test("tier 2 items never push")`;
  - `test("engine silent for 45 minutes pushes once, recovery pushes once")`;
  - `test("a failed notify is retried next tick and not counted")`;
  - `test("security pushes use their own budget, not the agent's")`.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them.** Command: `npm test`. Expected: PASS.
- [ ] **Step 5: Commit.** Message: `feat(security): push alerts for new or escalated fix-now items and engine silence`.

### Task 6: Security workspace UI

**Files:**
- Create: `src/ui/security.js` (rendering and events for the Security workspace), `src/ui/security.css`
- Modify:
  - `src/app-v5.js`: `WORKSPACES` gains `"security"`, with `SECURITY_ROUTES = new Set(["overview", "in-depth"])`. Mount it the way `network-map.js` is mounted, and add the switch-workspace handling.
  - `index.html`: a fourth workspace button in both switchers, labelled "Security", and a stylesheet link.
  - `Dockerfile`, `scripts/container-contract.mjs` and the release contracts: register the new files.
- Test:
  - `tests/security-ui.test.mjs`: unit tests of pure render helpers exported from `security.js`;
  - `scripts/operations-view-contract.mjs` / `runtime-v5-smoke.mjs` if they enumerate workspaces;
  - `npm run check:visual`.

**Interfaces:**
- Consumes the Task 3 routes and Task 4 marks (via `/plan`'s `marks`). Watcher status (`alertsOff`) comes from `/api/v2/security/plan` as `alerts: { off: boolean }`; add it in Task 5 or here.
- Produces `renderSecurityOverview(view) → string` and `renderSecurityInDepth(view, section) → string`. These are pure functions over the API responses, exported for tests. All text is HTML-escaped via the app's `escapeHtml`.
- **Overview content, in order:**
  1. A header with "engine data <age> ago", and an "Alerts are off (no Home Assistant notify set up)" note when `alertsOff`.
  2. A banner when `available:false` or `stale`: "Security engine not reporting since <time>. Everything below may be out of date."
  3. The count line: "<n> to fix now · <n> this week · <n> routine updates".
  4. The posture line: either "scored <confirmed> (worst case <pessimistic>)", or "Posture: incomplete. <first reason>".
  5. Do next: tiers 1–2 in full. Each row shows the label, action, an effort chip, why, a KEV count, and an "unverified" note when `state` is unverified.
  6. A collapsed "Routine updates (<n>)".
  7. "Done, waiting for a scan (<n>)".
  8. "Waiting on a fix (<n>)", collapsed.
  9. Since last week: new / got worse / resolved counts, with expandable lists.
  10. A hidden-but-counted line: findings in routine plus waiting, and excluded or accepted counts from `/holds`.
  11. Holds expiring within 7 days.
- **Item detail panel (tap a row):**
  - why it's on the list, the KEV CVE list, and paged findings from `/plan/:id` (20 per page);
  - a "Mark done" button, or the mark's state message with an "Undo" option.
- **In Depth sections:** Machines (each with its items, check states and vulnerability counts, and a tap to see filtered findings), Public routes, Container images, Unknowns, and Exclusions & accepted risks (read-only, with the note "Edit these in the engine's admin page for now"). Unknown values render as "unknown".
- **Never computed:** the Overview shows only "The engine hasn't built a plan yet. This is not 'nothing to do'."
- [ ] **Step 1: Write the failing tests** in `tests/security-ui.test.mjs`:
  - `test("overview shows the count line and tiers 1–2 in full, routine collapsed")`;
  - `test("never-computed plan shows the not-nothing-to-do message, never 'all clear'")`;
  - `test("stale or unavailable engine shows the banner with the last good time")`;
  - `test("unknown counts render as 'unknown', not 0")`;
  - `test("mark states render their messages")`;
  - `test("all engine text is escaped")`.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.** Use existing components and classes (cards, chips, collapsible sections from `operations.css`). Add theme variables for all three themes in `security.css`. Lay out the phone width first, so rows wrap with no horizontal scroll at 380px.
- [ ] **Step 4: Run.** Command: `npm test && npm run check:visual`. Then run `npm run demo` and check the Security workspace at desktop and 380px width in all three themes (Task 7 provides the demo engine; if Task 7 hasn't run yet, use the unit tests and run the visual check after Task 7).
- [ ] **Step 5: Commit.** Message: `feat(security): Security workspace — overview and in-depth`.

### Task 7: Helmy tool, demo engine, docs and version

**Files:**
- Modify:
  - `server/agent-tools.mjs`: definition `security_status`, flagged `security: true`, `run: (_s, context, args) => context.security.status(args)`.
  - `server/agent.mjs`: `toolContext.security` when a security connection exists, built from a `readSecurity` option passed by the broker.
  - `scripts/demo.mjs`: a fake engine (HTTPS with the demo's existing pinned pattern) serving `/api/v1/*` with every tier, both efforts, an unverified item, a waiting group, holds (one expiring soon), and a switch for a stale plan.
  - `tests/demo.test.mjs`: the security connection comes up healthy in demo.
  - `README.md` (connectors list, boundary text, v1.21.0 notes), `SECURITY.md` (the read-only boundary), version 1.21.0 per the Global Constraints.
- Test: `tests/agent.test.mjs` (or a new `tests/agent-security-tool.test.mjs`), `tests/demo.test.mjs`

**Interfaces:**
- `security_status` arguments: `{ id?: string }`.
  - Without an id it returns text: the posture line, the count line, then up to 10 Do-next items as `- [<tier name>] <label>: <action> (<effort>) — <why>`, each with its id.
  - With an id it returns that item's why, KEV CVEs and the first 20 findings as `CVE package version (fix state)`.
  - When the engine is unavailable it returns "The security engine isn't reporting (since <time>); I can't say what's current."
  - The tool has no actions, and `propose_action` is unchanged.
- [ ] **Step 1: Write the failing tests:**
  - `test("security_status lists posture, counts and the top items with ids")`;
  - `test("security_status with an id gives that item's findings")`;
  - `test("security_status says so when the engine isn't reporting")`;
  - `test("the tool is offered only when a security connection exists")`;
  - `demo: "the security connection is healthy in demo"`.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Command: `npm test && npm run check:visual`. Expected: PASS. Then do the demo walk-through from Task 6, step 4.
- [ ] **Step 5: Commit.** Message: `feat(security): Helmy security_status tool, demo engine, docs, v1.21.0`.
