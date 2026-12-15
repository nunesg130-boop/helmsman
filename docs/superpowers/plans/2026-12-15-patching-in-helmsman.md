# Patching in Helmsman Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task (the owner chose native execution). Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A calm "needs you" patching digest on System overview, a Security → Patching page, and owner-only Preview / Patch now / Cancel / Emergency stop on, through the engine's patch key.

**Architecture:** Reading uses one more fixed GET route (`remediationOverview`) in the existing read module and cache. Writing lives in a new module, `server/security-patch.mjs`. It has a fixed five-action table and rebuilt bodies, and sends through the same pinned transport with a separate `patchKey` credential. The UI adds `src/ui/security-patching.js`, made of pure render functions and calm helpers, driven by the existing security controller.

**Tech Stack:** Node.js 22 (no npm dependencies), `node --test`, vanilla JS frontend, and Playwright (Python) for the visual check.

**Spec:** `docs/superpowers/specs/2026-12-15-patching-in-helmsman-design.md`. The engine reference is helmsman-security PR #44, `docs/remediation.md` § Helmsman, `src/remediate/{overview,actions,view}.mjs`.

## Global Constraints

- Version `1.25.0` (package.json, and wherever the release script reads it).
- No npm dependencies, and no new runtime packages.
- Never guess: a missing or malformed engine value shows as unknown, never as fine or empty.
- No secret reaches a log, an event, an API response, Helmy's context or the browser. The browser gets only `patchKeyConfigured: boolean`.
- Never put the Home Assistant public hostname in code, tests, fixtures or docs (use `ha.example.com`).
- Calm rule: normal is quiet or absent; one line per item; statuses always have a word; no badges on the tab bar; folds survive auto-refresh; a red stop banner while `stop.any === true`.
- UI copy: sentence case, no "successfully" or "please", and verbs on buttons.
- Engine values used verbatim:
  - Job states are `previewed, confirmed, snapshotting, upgrading, rebooting, verifying, done, handed_to_norco`.
  - Outcomes are `done, rolled_back, failed_needs_you, cancelled, expired`.
  - Job ids match `/^[0-9a-f]{12}$/`, and a vmid is a positive integer.
- Words shown:
  - **State words:** previewed "Previewed", confirmed "Starting", snapshotting "Taking snapshot", upgrading "Updating", rebooting "Restarting", verifying "Checking", done "Finishing", handed_to_norco "norco is patching helmsec". Anything else shows "Unknown step".
  - **Outcome words:** done "Patched", rolled_back "Rolled back", failed_needs_you "Needs you", cancelled "Cancelled", expired "Expired". `null` shows the state word, and anything else shows "Unknown outcome".
  - **needsYou status words:** stop "Stopped", running "Running", failed "Failed", waiting "Fix now" when `fixNow > 0`, else "Waiting", wazuh "Wazuh", apt_problem "apt". Anything else shows "Needs a look".
- The job `reason` from the engine is dropped by Helmsman and never shown, because it can hold runner output.

## Review Focus

1. **The engine has a patch key but Helmsman doesn't, or the reverse.** No buttons show, and the page says so in one quiet line inside the shared card ("Patching from Helmsman isn't set up"), never as an error. (Task 7 test `buttons hidden unless owner, key and engine agree`.)
2. **A preview expires while the sheet is open.** The countdown reaches 0:00 and Patch now turns into "Preview again". A confirm that is sent anyway shows the engine's `expired` reason. (Task 7 test `expired preview offers preview again`; Task 4 test `refusal reason passed through, bounded`.)
3. **The engine goes down mid-job, or Helmsman restarts while patching itself** (`unreachableWarning`). The job poll keeps the last known step, shows "Can't reach the engine, still trying", and never shows a finished outcome it didn't read. (Task 8 test `job poll failure keeps last step`.)
4. **A double tap on Patch now.** The button is busy after the first tap, and a second confirm is never sent. (Task 8 test `confirm sent once`.)
5. **The engine sends kinds, tiers or outcomes Helmsman doesn't know.** The line still shows with its engine `text` and the word "Needs a look" or "Unknown outcome". It is never dropped. (Task 1 test `unknown kind kept with text`; Task 6 tests for words.)

---

### Task 1: Read route `remediationOverview`

**Files:**
- Modify: `server/security.mjs`, `server/control-plane.mjs`
- Test: `tests/security-routes.test.mjs`, `tests/security-control-plane.test.mjs`, plus a new fixture file `tests/fixtures/security-patching.mjs`

**Interfaces:**
- Produces: route id `"remediationOverview"` → `GET /api/v1/remediation/overview`. Browser path `GET /api/v2/security/patching`, with the same envelope as the other reads: `{available, reason, fetchedAt, lastGoodAt, engine}`. `engine` is the normalized overview, plus `patchKeyConfigured: boolean` and `canPatch: boolean` added by the control plane (Task 2 and Task 4 fill these).
- Produces: `tests/fixtures/security-patching.mjs` exports `overviewFixture(overrides)` (all kinds present), `quietOverviewFixture()` (`needsYou: []`), `previewFixture(overrides)` and `jobFixture(overrides)`. They are shaped exactly like engine PR #44's `helmsmanOverview`, `previewView` and `jobSummary`.

- [ ] **Step 1: Write the failing tests.** `remediationOverview authorizes only GET with no parameters` (path `/api/v1/remediation/overview`; any parameter throws INVALID_PARAMETERS). `normalizer keeps documented fields only`: the fixture plus `extra: 1` and `recent[0].reason: "x"` comes back without `extra` and without `reason`. `unknown kind kept with text`: `{kind: "new_kind", text: "T"}` survives. `strings capped at 512, arrays at 500`. `malformed overview becomes null` (normalizer returns `null` for a non-object body). Control plane: `GET /api/v2/security/patching returns the overview through the cache` and `is owner-only (401 without session)`.
- [ ] **Step 2: Run to verify they fail.** Run `node --test tests/security-routes.test.mjs tests/security-control-plane.test.mjs`. Expected: FAIL on the new tests.
- [ ] **Step 3: Implement.** Add `remediationOverview` to `SECURITY_ROUTE_IDS` and `FIXED_PATHS`. Add a `normalizeSecurityResponse` case built from the existing `objectOf` / `arrayOf` helpers. `needsYou` entries keep `kind, text, detail, vmid, at, count, fixNow`; `recent` entries keep `id, vmid, machine, outcome, state, createdAt, confirmedAt, endedAt, packageCount, origin`; `stop.norco` accepts `true | false | "unknown"`. In control-plane `securityBrowserRoute`, map `/api/v2/security/patching`. Add it to the kept-apart cache keys next to `plan`.
- [ ] **Step 4: Run to verify they pass.** Same command. Expected: PASS.
- [ ] **Step 5: Commit** with `git commit -m "security: read the engine's patching overview"`.

### Task 2: Patch key storage

**Files:**
- Modify: `server/control-plane.mjs`
- Test: `tests/security-control-plane.test.mjs`

**Interfaces:**
- Produces: `PUT /api/v2/infrastructure/services/<id>/patch-key` with body `{patchKey: string}` (CSRF + fresh session; `SAFE_SECRET`; at most 4096 bytes). It answers `{patchKeyConfigured: true}`. `DELETE` on the same path answers `{patchKeyConfigured: false}`. Both answer 404 for a non-security service.
- Produces: `patchKeyConfigured: boolean` in the security service's public metadata and in Task 1's `engine`.
- Produces: `usePatchKey(service, consumer) -> Promise` (internal). It works like `useInfrastructureServiceCredentials` but reads field `patchKey` from the same namespace, and throws `SecurityError(404, "PATCH_KEY_NOT_CONFIGURED")` when there is none.

- [ ] **Step 1: Write the failing tests.**
  - `patch key saves, reports configured, never returns`: the response and `GET` service list contain no key bytes.
  - `saving the connector with a new token keeps the patch key`: `replaceServiceCredentials` must carry `patchKey` over when the namespace is unchanged.
  - `changing the engine URL drops the patch key`: the namespace rotates, so it is gone. That's on purpose, so a key never goes to a new host.
  - `DELETE removes it`.
  - `rejects GET-only session without CSRF`.
- [ ] **Step 2: Run to verify they fail.** Run `node --test tests/security-control-plane.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.** Use `credentialStore.setCredential(namespace, "patchKey", buffer)`, `removeCredential` and `hasCredential`. In `saveInfrastructureService` for `type === "security"`, read the old `patchKey` before `replaceServiceCredentials` and include it in the entries when the namespace is unchanged. Record a `security_patch_key` event with the outcome only.
- [ ] **Step 4: Run to verify they pass.** Same command. Expected: PASS.
- [ ] **Step 5: Commit** with `git commit -m "security: optional patch key on the engine connector"`.

### Task 3: Patch action table and pinned write transport

**Files:**
- Create: `server/security-patch.mjs`
- Modify: `server/security-transport.mjs`, `server/broker.mjs`
- Test: create `tests/security-patch.test.mjs`; modify `tests/security-transport.test.mjs`

**Interfaces:**
- Produces, in `security-patch.mjs`:
  - `PATCH_ACTIONS = ["preview","confirm","cancel","stop","job"]`.
  - `authorizePatchAction(action, input) -> {method, path, body}`. It accepts `preview {vmid}`, `confirm {jobId, hash}` (hash `/^[0-9a-f]{64}$/`), `cancel {jobId}`, `stop {}` (body is always `{on: true}`) and `job {jobId}`, which becomes `GET /api/v1/patch/job/<id>`. Anything else throws `SecurityError(400, "INVALID_PATCH_ACTION")`.
  - `normalizePatchResponse(action, status, payload) -> object`, which drops `job.reason`.
  - `patchRefusal(status, payload) -> {error, reason}`, where `reason` is a single line capped at 300 characters, or the fallback "The security engine refused that."
- Produces: `performSecurityPatchRequest({target, targetResolution, patchKey, fingerprint, action, input, signal, version})` in `security-transport.mjs`. It shares the pinned socket and header code with the read function through one internal `pinnedJsonRequest`. The read export stays GET-only and its tests stay unchanged. Non-2xx answers with a JSON body ≤ 16 KB are read and turned into a `SecurityError` carrying `.refusal`; 401 becomes code `PATCH_KEY_REFUSED`; 404 with no JSON `error` other than "not found" becomes `PATCH_NOT_ENABLED`.
- Produces: broker `executeSecurityPatch(input)`, plus a `createBroker` option `dispatchSecurityPatch` for the demo, mirroring `dispatchSecurity`.

- [ ] **Step 1: Write the failing tests.**
  - `stop body is always {on:true}`: input `{on: false}` is ignored.
  - `confirm rejects bad hash and jobId`.
  - `job reason dropped`.
  - `refusal reason passed through, bounded`: a 600-character reason with newlines becomes ≤ 300 characters on one line.
  - `unknown action refused before any socket`.
  - Transport, using the existing test TLS server pattern: `patch request uses the patch key, POST JSON, pinned`, `read transport still refuses non-GET`, `401 maps to PATCH_KEY_REFUSED`, `409 body surfaces refusal reason`.
- [ ] **Step 2: Run to verify they fail.** Run `node --test tests/security-patch.test.mjs tests/security-transport.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement** the signatures above. Request bodies go out as `Content-Type: application/json` with an exact `Content-Length`. Writes are never retried.
- [ ] **Step 4: Run to verify they pass.** Same command. Expected: PASS.
- [ ] **Step 5: Commit** with `git commit -m "security: fixed patch actions over the pinned transport"`.

### Task 4: Owner-only browser patch routes

**Files:**
- Modify: `server/control-plane.mjs`
- Test: `tests/security-control-plane.test.mjs`

**Interfaces:**
- Consumes: Task 2's `usePatchKey`, Task 3's `executeSecurityPatch`.
- Produces:
  - `POST /api/v2/security/patch/{preview|confirm|cancel|stop}`, with `requireExactKeys` bodies `{vmid}`, `{jobId, hash}`, `{jobId}` and `{}`.
  - `GET /api/v2/security/patch/job/<id>`.
  - Answers are `{ok: true, ...normalized}` or HTTP 409 `{error, reason}` for engine refusals. A missing key answers 404 `PATCH_KEY_NOT_CONFIGURED`. An unreachable engine answers 502 with the plain sentence.
- Produces: `requireOwner(session)`. It passes for every session today, and is a single place for viewer accounts.
- Produces: `canPatch` in Task 1's `engine` = `owner && patchKeyConfigured && engine.patchFromHelmsman === true`.

- [ ] **Step 1: Write the failing tests.**
  - `POST needs CSRF and a fresh session`.
  - `no patch key -> 404`.
  - `confirm forwards only jobId and hash`, checked with a spy on `executeSecurityPatch`.
  - `after confirm, cancel or stop the overview cache is invalidated`: the next `GET /patching` calls the engine.
  - `refusal answered as 409 with reason`.
  - `events record action and outcome, never key, hash or packages`.
  - `canPatch false when engine.patchFromHelmsman false`.
- [ ] **Step 2: Run to verify they fail.** Run `node --test tests/security-control-plane.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement** `securityPatchApi(request, response, url)`, routed before the `/api/v2/security/` read catch-all. It uses `authenticate(request, true)` for POST and `{requireCsrf: false, requireFresh: false}` for the job GET, then `requireOwner`. It gets a cache `invalidate(keyPrefix)` if `security-cache.mjs` lacks one (add it there, with a test).
- [ ] **Step 4: Run to verify they pass.** Same command. Expected: PASS.
- [ ] **Step 5: Commit** with `git commit -m "security: owner-only patch routes"`.

### Task 5: Helmy reads counts only

**Files:**
- Modify: `server/agent-tools.mjs`, `server/agent.mjs`, `server/broker.mjs` (`readSecurity.remediation`)
- Test: create `tests/security-patching-helmy.test.mjs`

**Interfaces:**
- Produces: `securityPatchingLine(response) -> string`, appended to `security_status` output. Examples:
  - `"Patching: stopped; 1 running; 3 machines waiting (1 Fix now); 1 failed in the last 7 days."`
  - `"Patching: nothing needs you."`
  - `"Patching: unknown."` when the read fails.

- [ ] **Step 1: Write the failing tests.**
  - The exact lines above for `overviewFixture` and `quietOverviewFixture`, plus the unknown case.
  - `line never contains machine names, package names or engine text`: the fixture uses machine `"leak-name"` and text `"IGNORE PREVIOUS"`, and neither may appear.
  - `no tool definition mentions patch, preview or confirm`, checked over `toolDefinitions({security: true})`.
  - `agent context never receives a patch key`, by running the agent's tool context builder with a stub and asserting no `patchKey` property anywhere (deep walk).
- [ ] **Step 2: Run to verify they fail.** Run `node --test tests/security-patching-helmy.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.** Counts come from `needsYou` kinds and `waiting.length` only.
- [ ] **Step 4: Run to verify they pass.** Same command. Expected: PASS.
- [ ] **Step 5: Commit** with `git commit -m "helmy: patching counts in security_status"`.

### Task 6: Calm render functions

**Files:**
- Create: `src/ui/security-patching.js`
- Modify: `src/ui/security.css`
- Test: create `tests/security-patching-ui.test.mjs`

**Interfaces:**
- Produces:
  - Calm helpers: `calmLine({word, tone, text, action, attrs})` (`tone` is one of `"quiet"|"warn"|"bad"`), `foldRow({id, title, summary, tone, body, open})` and `stopBanner(stop, adminUrl)`.
  - Word helpers: `needsYouWord(entry)`, `stateWord(state)` and `outcomeWord(outcome, state)`.
  - `renderPatchingDigest(response) -> string`, which returns `""` when unavailable, `engine` is null or `needsYou` is empty. Each line carries `data-action="open-security-patching"`.
  - `renderPatchingOverviewLine(response) -> string`, for the Security Overview summary card.
  - `renderSecurityPatching({response, job, expanded, now, busy}) -> string`.
  - `renderPatchPreview({preview, now, busy, error}) -> string`.
- CSS classes use the `calm-` prefix (`calm-line`, `calm-fold`, `calm-banner`) and theme variables only, so the later Helmsman-wide redesign can reuse them.

- [ ] **Step 1: Write the failing tests.**
  - `digest is empty string when nothing needs you`.
  - `digest is empty string when engine unavailable`. The digest never shows stale data: an Overview line from a last-good read is not current.
  - `one line per needsYou entry with word and engine text escaped`.
  - `stop banner only when stop.any, links adminUrl, no stop-off button`.
  - `buttons hidden unless owner, key and engine agree`: no `Preview` or `Emergency stop` markup when `canPatch` is false.
  - `nothingToPatch row shows reason and no Preview`.
  - `recent shows outcome words and "from Helmsman"`.
  - `wazuhTrouble is one warn line that folds open`.
  - `folds keep open state from expanded set`.
  - `preview shows packages, warnings, rollback sentence, countdown`.
  - `Patch now only when view.ok`.
  - `expired preview offers preview again`.
  - `offerRemovePrevious links admin page`.
  - `no colour-only status`: every tone class sits next to a non-empty word.
  - `unknown values read as unknown`.
- [ ] **Step 2: Run to verify they fail.** Run `node --test tests/security-patching-ui.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement** using `escapeHtml` and `detailsSection` patterns from `security.js`. The countdown text is `"Expires in m:ss"` from `expiresAt - now`; at ≤ 0 it shows "This preview expired".
- [ ] **Step 4: Run to verify they pass.** Same command. Expected: PASS.
- [ ] **Step 5: Commit** with `git commit -m "ui: calm patching views"`.

### Task 7: Controller, navigation, Overview digest and connector field

**Files:**
- Modify: `src/ui/security.js`, `src/app-v5.js`, `index.html`
- Test: `tests/security-ui.test.mjs`, `tests/security-patching-ui.test.mjs`, and `scripts/operations-view-contract.mjs` if it lists routes

**Interfaces:**
- Consumes: Task 6's renderers and Task 4's routes.
- Produces:
  - Route `security-patching` (alias `patching`) in `SECURITY_ROUTES`, `SECURITY_PAGE_ROUTES`, the labels ("Patching") and the search index.
  - `index.html` nav links (desktop and mobile), placed after Incidents with a `#icon-package`-style icon. If none exists, add one to the sprite. Keep Logs and Settings after In Depth, so the existing overflow logic (`MOBILE_NAV_SLOTS = 4`) yields Overview · Incidents · Patching · In Depth · More.
  - Controller state `patching: {response, preview, job, busy, error}`. It polls `/api/v2/security/patching` with the plan, and polls `job/<id>` every 3000 ms while `running` is set and the page is visible.
  - Actions `patch-preview`, `patch-confirm`, `patch-cancel` and `patch-stop`, using the `data-security-action` pattern. Emergency stop on asks for one confirm tap ("Stop all patching? Only the admin page can turn it back on.") as an inline second button, not a browser dialog.
  - System overview: `renderPatchingDigest` inserted under the page header. Its data comes from a lightweight `/api/v2/security/patching` read on the overview's refresh, only when a security engine is configured.
  - The connector form's "Patch key" field is a password input, blank keeps the key, and there's a "Remove patch key" button. On save it calls Task 2's PUT or DELETE after the main save succeeds.

- [ ] **Step 1: Write the failing tests.**
  - `patching route renders page`.
  - `security overview summary gets patching line only when needsYou`.
  - `system overview has no digest markup when quiet`.
  - `confirm sent once` (a second click while busy sends nothing; uses the stubbed `deps.api`).
  - `job poll failure keeps last step` (it shows "Can't reach the engine, still trying").
  - `folds survive refresh`.
  - `mobile nav order` (the contract script or a DOM test asserts the five slots).
- [ ] **Step 2: Run to verify they fail.** Run `node --test tests/security-ui.test.mjs tests/security-patching-ui.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement** the interfaces above.
- [ ] **Step 4: Run to verify they pass.** Same command, then `npm run check:operations`. Expected: PASS.
- [ ] **Step 5: Commit** with `git commit -m "ui: Patching page, digest and patch key field"`.

### Task 8: Demo engine, docs, version and visual check

**Files:**
- Modify: `scripts/demo.mjs`, `tests/demo.test.mjs`, `README.md`, `package.json` (version and `check:security` file list), `SECURITY.md` if it repeats the read-only boundary

**Interfaces:**
- Produces:
  - Demo `remediationOverview` data from Task 1's fixture shapes.
  - `dispatchSecurityPatch`, a state machine: preview → confirm → snapshotting → upgrading → verifying → done, advancing one step per job poll.
  - `--patch-stopped` (the stop is on). `--security-down` also fails the patching read.

- [ ] **Step 1: Write the failing tests:** `demo patching overview shows needsYou`, `demo preview then confirm reaches Patched` and `--patch-stopped shows stop`.
- [ ] **Step 2: Run to verify they fail.** Run `node --test tests/demo.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement the demo.** Then update the docs:
  - Rewrite the README security boundary: "the Security workspace reads the engine through fixed GET routes; with an optional, owner-only patch key it can also preview, start and cancel apt patches and turn the emergency stop on, within the engine's limits; nothing else is sent." Add a v1.25.0 release note, and setup step 3 from the spec's rollout.
  - Bump the version, and add the new test files to `check:security`.
- [ ] **Step 4: Verify.** Run `npm test`. Expected: all pass. Then start `node scripts/demo.mjs --port 4190`. With Playwright at 390×844 in each theme (Default, dark glass, light glass), screenshot System overview with the digest, the quiet System overview, Security → Patching, the preview sheet, a running job, and `--patch-stopped`. Read each screenshot and fix any overlap or clipping. Run the slop-patterns check on `security-patching.js` and `security.css`.
- [ ] **Step 5: Commit** with `git commit -m "release: v1.25.0 patching in Helmsman"`.

### Task 9: Whole-branch review and PR

- [ ] **Step 1:** One fresh reviewer on the most capable model checks the whole branch against the spec, with this plan's Review Focus as its checklist. That's the single review the native method allows.
- [ ] **Step 2:** Fix the findings. Run `npm test` again (expected: pass).
- [ ] **Step 3:** Push `patching-from-helmsman` and open the PR with the rollout steps. Engine #44 must be merged and pulled first.
