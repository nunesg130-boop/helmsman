# Edge Protection Card Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show the engine's edge-protection status on Helmsman's Security Overview as a card, and list every active Wazuh block and CrowdSec ban on the Incidents page with its lift command ready to copy. Before that, a small engine change gives each CrowdSec ban its own lift command.

**Architecture:** Two repos, in order. The engine (`helmsman-security`) computes `unblockCommand` and `assetName` for CrowdSec bans at read time in `status()`. Helmsman keeps the `edge` part of the `detectionStatus` response, which it already reads, pins and polls. It renders that through pure functions in a new `src/ui/security-edge.js` and adds an edge line to Helmy's `security_status`. No new route, no write path, no secret.

**Tech Stack:** Node 24 ESM, `node:test`, plain DOM, existing `sec-*` CSS (Obsidian Glass).

**Spec:** `docs/superpowers/specs/2026-12-07-edge-protection-card-design.md` (this repo). Read it before every task.

## Global Constraints

- Helmsman stays read-only toward the engine and every host. No control runs a command. Copy only writes to the clipboard and makes no network request.
- Fixed wording: CrowdSec bans are "decided", Wazuh blocks are "requested", lifts are "lifted". The words "protected" and "applied" never appear in rendered markup, and "blocked" appears only inside the tier words "blocked everywhere". There is no overall verdict badge.
- History beside CrowdSec `unknown` reads "stored before the engine lost contact". A count of `null` renders as "unknown", never `0`.
- A lift command is shown whole or not at all: `COMMAND` schema, 512 characters, longer becomes `null`.
- Lists shortened by Helmsman (>500 entries) carry `activeBlocksTruncated` / `readinessTruncated` / `crowdsec.activeBansTruncated`. A ban list shortened by the engine shows "and N more" from `activeCount`.
- Helmy's edge line holds states and counts only: no addresses, machine or agent names, scenarios, commands or reasons.
- Fixtures and demo: hostnames `*.example.com` (HA is `ha.example.com`); addresses only from `192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24`, `10.20.0.0/24`; machine names generic (`web`, `db`, `media`, `kasm`).
- No secrets in either repo.
- UI: existing `sec-*` classes and Obsidian Glass tokens, three themes plus high contrast, state colour always paired with its word, no emoji. Every UI file goes through `check_design` (`/slop-patterns:check-ui`) until clean before the owner sees it.
- Helmsman version **1.24.0**. Branch `feat/edge-protection-card` (Helmsman), `feat/edge-ban-commands` (engine).
- Commits end with:
  ```
  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
  Claude-Session: https://claude.ai/code/session_014qq3h63vih7bb9UmLKHXDJ
  ```

## Review Focus

1. **Hostile text in engine strings** (a ban `value` such as `1.2.3.4; rm -rf /` or `<img src=x onerror=…>`, a scenario holding HTML). Expected: the engine gives no command, and Helmsman escapes everything. Covered by tests in Task E1 and Task H3.
2. **An expiry that has passed with no lift alert yet** (Wazuh's timeout ran out, or the agent rebooted). Expected: the block stays listed, reading "end time passed, no lift reported", and is never hidden. Covered by a test in Task H3.
3. **A block whose `machines` is empty or `null`.** Expected: "on: unknown machines", with the command still shown, because running it does no harm. Covered by a test in Task H3.
4. **A partly wrong-typed `edge`** (`crowdsec: null`, `readiness: "x"`, `allowlist` missing) from an older or newer engine. Expected: each broken part reads "Can't see" or "unknown" and the rest renders. Covered by tests in Task H1 and Task H2.
5. **Engine unreachable with last-good data.** Expected: the card shows "as of <time>", the Incidents section is still shown with a note that the commands come from data as of that time, and Copy still works. Covered by tests in Task H2 and Task H3.

---

## Part 1: engine (`helmsman-security`, branch `feat/edge-ban-commands` from `main`)

Merge engine PR #29 (docs) first, so `docs/edge-protection.md` on `main` holds "Checked at rollout".

### Task E1: Ban lift commands and the LAPI machine name

**Files:**
- Modify: `src/collectors/crowdsec.mjs` (keep `scope`)
- Modify: `src/edge/bans.mjs` (add `banUnblockCommand`)
- Modify: `src/edge/cycle.mjs` (store `scope`; `crowdsecStatus` adds `unblockCommand` per ban and `assetName`)
- Test: `tests/edge-bans.test.mjs`, `tests/edge-cycle.test.mjs`

**Interfaces:**
- Produces: `banUnblockCommand({ value, scope }) -> string | null` exported from `src/edge/bans.mjs`.
- Produces: `status().crowdsec.activeBans[]` = `{ value, scenario, duration, unblockCommand }`, and `status().crowdsec.assetName: string | null`.

- [ ] **Step 1: Write the failing tests**

In `tests/edge-bans.test.mjs`:
```js
test("banUnblockCommand: a single IP in Ip scope (any case) or no scope gets the cscli delete form", () => {
  assert.equal(banUnblockCommand({ value: "203.0.113.7", scope: "Ip" }), "cscli decisions delete --ip 203.0.113.7");
  assert.equal(banUnblockCommand({ value: "203.0.113.7", scope: "ip" }), "cscli decisions delete --ip 203.0.113.7");
  assert.equal(banUnblockCommand({ value: "2001:db8::1" }), "cscli decisions delete --ip 2001:db8::1");
});
test("banUnblockCommand: ranges, other scopes, non-IPs and shell text give null", () => {
  for (const d of [{ value: "198.51.100.0/24", scope: "Range" }, { value: "203.0.113.7", scope: "Country" },
    { value: "example.com", scope: "Ip" }, { value: "1.2.3.4; rm -rf /", scope: "Ip" }, { value: null, scope: "Ip" }])
    assert.equal(banUnblockCommand(d), null);
});
```
In `tests/edge-cycle.test.mjs`, a new test after "a CrowdSec read is stored, counted…" (same fake setup): a fake read with local decisions `{ id: "1", value: "203.0.113.7", scope: "Ip", … }` and `{ id: "2", value: "198.51.100.0/24", scope: "Range", … }`. Then `edge.status().crowdsec.activeBans[0].unblockCommand === "cscli decisions delete --ip 203.0.113.7"` and `[1].unblockCommand === null`. Also: with an `assets` row `pve:guest:105` named `caddy`, `crowdsec.assetName === "caddy"`; without that row, `null`. A second test: a stored `crowdsec` part written without `scope` (insert the detail JSON directly) still yields the command for a plain IP.

- [ ] **Step 2: Run the tests and see them fail**

Run: `node --test tests/edge-bans.test.mjs tests/edge-cycle.test.mjs`
Expected: FAIL. `banUnblockCommand` is not exported, and `unblockCommand` is undefined.

- [ ] **Step 3: Implement**

- `crowdsec.mjs`: add `scope: d.scope` to each local decision.
- `bans.mjs`: `banUnblockCommand` returns the string only when `scope` is missing or equals `ip` case-insensitively, `value` is a string, and `isIP(value) !== 0`.
- `cycle.mjs`: `crowdsecTick` stores `scope` in each `activeBans` entry. `crowdsecStatus` maps each stored ban to `{ value, scenario, duration, unblockCommand: banUnblockCommand(ban) }`, computed at read time so bans stored before this change get a command too. `assetName` comes from `SELECT name FROM assets WHERE tenant_id = ? AND asset_key = ?` with `edge.crowdsec.assetKey`, `null` when there is no row. Include `assetName` in every `crowdsecStatus` return except `not_applicable`.

- [ ] **Step 4: Run the tests and see them pass**

Run: `npm test`
Expected: PASS, with no other test changed.

- [ ] **Step 5: Commit** `feat(edge): lift command per CrowdSec ban and the LAPI machine name`

### Task E2: `hs-report` line and docs

**Files:**
- Modify: `scripts/report-detection.mjs` (`renderEdge`)
- Modify: `docs/edge-protection.md` (API row, "Where ban commands run"), `docs/rollout-edge.md` ("Unblocking by hand", "Other kinds of ban")
- Test: `tests/report-edge.test.mjs`

**Interfaces:**
- Consumes: `crowdsec.activeBans[].unblockCommand` and `crowdsec.assetName` from E1.

- [ ] **Step 1: Write the failing test** `"each ban prints its lift command and where to run it"`. With two bans (one with a command, one `null`) and `assetName: "caddy"`, the output contains `ban | 203.0.113.7 | http-probing`, then `  lift (as root on caddy): cscli decisions delete --ip 203.0.113.7`, then for the range `  lift command unknown (not a single address)`. With `assetName: null`, the line reads `as root on the CrowdSec machine`.
- [ ] **Step 2: Run it and see it fail.** Run: `node --test tests/report-edge.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.** In `renderEdge`, after the `crowdsec |` line, add one `ban |` line per `activeBans` entry followed by its lift line, as the test fixes. In the docs: the `/api/v1/detection/status` row lists `activeBans[].unblockCommand` and `crowdsec.assetName`. Add "Ban commands always run on the CrowdSec LAPI machine (`edge.crowdsec.assetKey`), as root, whichever agent raised the ban." In `rollout-edge.md` "Other kinds of ban", add that `hs-report` and Helmsman's Incidents page show the command, and `cscli decisions list --ip <address>` finds a community-list ban.
- [ ] **Step 4: Run the tests and see them pass.** Run: `npm test && npm run lint`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(edge): hs-report prints ban lift commands; docs`. Push, open the PR, and say in its body that Helmsman's edge card depends on it.

**After merge (owner, on `helmsec`):** `git pull`, restart the engine. Then on CT 105, run `cscli decisions add --ip 203.0.113.9 --duration 5m`. Within 5 min, `hsget /api/v1/detection/status edge.crowdsec.activeBans` shows it with its command. Run that command. Within 5 min the ban is gone (if `cscli` bans ever stop being listed, check with `cscli decisions list --ip 203.0.113.9`).

---

## Part 2: Helmsman (branch `feat/edge-protection-card`, already holding the spec)

### Task H1: Keep `edge` in the connector

**Files:**
- Modify: `server/security.mjs` (`COMMAND` schema type, `EDGE` schema inside `detectionStatus`, truncation flags in `normalizeSecurityResponse`)
- Create: `tests/security-edge.test.mjs`
- Modify: `package.json` (`check:security` gains `tests/security-edge.test.mjs`, and later `tests/security-edge-ui.test.mjs` and `tests/security-edge-helmy.test.mjs`)

**Interfaces:**
- Produces: the normalised `detectionStatus` with `edge` exactly as the spec's §5.2 tree, plus the optional booleans `edge.activeBlocksTruncated`, `edge.readinessTruncated`, `edge.crowdsec.activeBansTruncated` (present only when `true`). Also `crowdsec.activeBans[].unblockCommand` and `crowdsec.assetName` from E1.

- [ ] **Step 1: Write the failing tests** in `tests/security-edge.test.mjs`, using `normalizeSecurityResponse("detectionStatus", payload)`:
  - `"edge and every documented field are kept"`: a full fixture (the engine's shape, documentation addresses) survives deep-equal, minus one undocumented field added at each level, which is dropped.
  - `"wrong-typed edge parts become null, the rest stays"`: with `crowdsec: "x"`, `readiness: 5`, `allowlist` absent, the result has `crowdsec === null` and `readiness === null`, and `activeBlocks` intact.
  - `"edge reasons are redacted"`: a `crowdsec.reason` holding a URL with `user:secret` credentials (built by concatenation, as `tests/security-routes.test.mjs` does, so the repo never holds a literal credential URL) contains no `secret`.
  - `"a lift command is kept whole or dropped, never cut"`: the Wazuh command for `ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff` comes back byte for byte. A 513-character `unblockCommand` comes back `null`. The same holds for a ban's command.
  - `"truncation flags appear at 501 entries, not at 500"`, for each of the three lists.
  - `"an engine without edge normalises without edge"`: `"edge" in result === false`.
- [ ] **Step 2: Run them and see them fail.** Run: `node --test tests/security-edge.test.mjs`. Expected: FAIL, `edge` undefined.
- [ ] **Step 3: Implement.** Add `const COMMAND = "command";`. In `normalizeValue`, a string of at most `maximumStringLength` characters (after the same control-character clean) is returned as is, and anything else becomes `null`. Add the `EDGE` schema exactly as spec §5.2 (`missing` and `extra` as `arrayOf(STRING)`, every `reason` `REDACTED`, both `unblockCommand` fields `COMMAND`) as `edge` in `detectionStatus`. In `normalizeSecurityResponse`, for `detectionStatus`, set the three flags when the raw arrays are longer than `maximumArrayLength`, the same way `plan.truncated` is set.
- [ ] **Step 4: Run the tests and see them pass.** Run: `npm run check:security`. Expected: PASS, including the existing `tests/security-routes.test.mjs` size-cap tests.
- [ ] **Step 5: Commit** `feat(security): keep the engine's edge status in detectionStatus`

### Task H2: Overview card

**Files:**
- Create: `src/ui/security-edge.js`
- Modify: `src/ui/security.js` (`renderSecurityOverview` takes `view.edgeCard` markup and places it after the summary card and before Do next, also in the no-engine branch beside `incidentsCard`; the controller at the `renderIncidentsOverviewLine` call builds `edgeCard` from `incidents.status`)
- Modify: `src/ui/security.css` (only if the rows need it)
- Create: `tests/security-edge-ui.test.mjs`

**Interfaces:**
- Consumes: the H1 shape, through the cache wrapper `{ available, engine, lastGoodAt, reason }`. `edge` is `status.engine.edge`, and the alerts source is `status.engine.sources.find((s) => s?.name === "alerts")`.
- Produces, from `src/ui/security-edge.js`:
  - `edgeOf(statusResponse) -> { known: boolean, edge: object | null, alertsOk: boolean, asOf: number | null }`. `asOf` is `lastGoodAt` when `available !== true`, else `null`.
  - `renderEdgeCard({ status, now }) -> string`, a `<section class="sec-card" data-security-section="edge">`.
  - `edgeRowWord(part, value) -> { word: string, tone: "success" | "danger" | "warning" | "neutral" }` for `part` ∈ `crowdsec | allowlist | readiness`.
  - `EDGE_GAPS_TEXT`: the fixed gaps sentence from spec §5.3.

- [ ] **Step 1: Write the failing tests** in `tests/security-edge-ui.test.mjs`:
  - `"row words follow the spec table"`. CrowdSec `ok`/`unknown`/`not_applicable` → Reporting/Can't see/Not set up. Allowlist `ok`/`issue`/`unknown` → Matches/Differs/Can't see. Readiness: any `issue` → Problem; else any `unknown` → Can't see; else Ready; `readinessCheckedAt: null` → Not checked yet. Each with the tone given in the spec.
  - `"CrowdSec ok shows counts; unknown shows history wording and no active count"`. `ok` with 10/41/15040 contains `10 bans decided`, `community list 15,040`, `41 decided today and yesterday`. `unknown` (`activeCount: null`, `lastTwoDays: 41`) contains `41 decided today and yesterday, stored before the engine lost contact` and not `bans decided`.
  - `"allowlist issue shows missing and extra counts"`: `2 missing, 1 extra`.
  - `"readiness counts line"`: `9 can apply blocks · 1 can't · 3 excluded by choice` (with any `unknown` rows: `· 2 can't see`).
  - `"active blocks: count, link, and the alert-reader caveat"`. `2 requested` with `data-security-action="go-incidents"`. With `alerts` not `ok`, it adds `may be out of date: the alert reader isn't reporting`. With none: `None requested`.
  - `"whole-card states"`. `edge.state` `not_applicable` → `Edge protection isn't set up in the engine.`. `unknown` with a reason → `Edge status: unknown. <reason>`. `edge` missing → `Edge status: unknown. The engine didn't send it.`. No last-good data → `Edge status: unknown` and no digit `0` count.
  - `"last-good data reads as of"`: `available: false` with `lastGoodAt` → header contains `as of` plus `securityClock(lastGoodAt, now)`.
  - `"Review Focus 4: a partly broken edge renders what it can"`: `crowdsec: null` → the CrowdSec row reads Can't see, and the allowlist row still renders.
  - `"no forbidden words"`: across every fixture above, rendered markup never matches `/\bprotected\b|\bapplied\b/i`, and `/\bblocked\b/` only inside `blocked everywhere`.
  - `"engine strings are escaped"`: a `reason` of `<b>x</b>` appears as `&lt;b&gt;`.
  - `"the gaps line is present on a rendered card"`: contains `EDGE_GAPS_TEXT`.
  - In the existing `tests/security-ui.test.mjs`: `"the edge card sits after the summary and before Do next"`, by index of `data-security-section="edge"` versus `sec-summary` and `do-next`.
- [ ] **Step 2: Run them and see them fail.** Run: `node --test tests/security-edge-ui.test.mjs tests/security-ui.test.mjs`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement** `src/ui/security-edge.js`, reusing `escapeHtml`, `chip`, `securityClock` and `securityAge` from `security.js` (import, don't copy). The layout is as sketched in spec §5.3: one `sec-row` per part, the word as a `chip`, details in the row's `<span>`. Then wire it into `security.js` as above.
- [ ] **Step 4: Run the tests and see them pass.** Run: `npm run check:security`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(security): edge protection card on the Overview`

### Task H3: Incidents page, Blocks and bans

**Files:**
- Modify: `src/ui/security-edge.js` (add the section renderer and helpers)
- Modify: `src/ui/security-incidents.js` (`renderSecurityIncidents` places `renderEdgeIncidentsSection(view.status, now, { covered, expanded })` between the open card and `detectionCard`; `SECTION_IDS` gains `bans: "incidents-bans"`)
- Modify: `src/ui/security.css` (`.sec-command`: `white-space: pre-wrap; overflow-wrap: anywhere;` and a mono font token, no horizontal scroll at 360 px)
- Test: `tests/security-edge-ui.test.mjs`

**Interfaces:**
- Consumes: `edgeOf` (H2), `detailsSection` and `rows` from `security.js`.
- Produces: `renderEdgeIncidentsSection(statusResponse, now, { covered = false, expanded = new Set() } = {}) -> string`. Also `banTimeLeft(duration: string) -> string`, which turns `"3h52m10.5s"` into `"about 3 h 52 min"`, `"45m3s"` into `"about 45 min"`, and anything unparsable into itself. Also `commandBlock(command: string | null, emptyText: string) -> string`, which renders `<pre class="sec-command"><code>…</code></pre>` plus `<button type="button" class="button button--small" data-security-action="copy-command">Copy</button>`, or `emptyText` with no button when `command` is null.

- [ ] **Step 1: Write the failing tests**:
  - `"a block lists every machine, its tier word, times and command"`: 12 machines all appear (no `more`). `everywhere` → `blocked everywhere`, `local` → `this machine only`. `expiresAt` set → `until <clock>`, `null` → `at least 1 h, end unknown`. The run-where note equals `Run as root on each machine listed. On a VM without SSH, run it from the node; see Unblocking by hand in the engine docs.`, plus the reboot sentence.
  - `"Review Focus 2: an expiry in the past stays listed"`: `expiresAt = now - 60_000` → `end time passed, no lift reported`.
  - `"Review Focus 3: machines empty or null"`: `on: unknown machines`, and the command is still shown.
  - `"a null command explains itself and has no Copy button"`: `No command: the address isn't a single IP. See Unblocking by hand in the engine docs.`
  - `"bans are collapsed by default and open when expanded has incidents-bans"`: `<details` without `open`, then with it.
  - `"a ban row shows the scenario without crowdsecurity/, time left, its command and where to run it"`: `http-probing`, `about 3 h 52 min left at the last read`, and `Run as root on caddy.` Every ban command runs on that machine. With `assetName: null`: `the CrowdSec machine`.
  - `"ban list: and N more, and the community-list note"`: `activeCount: 8` with 3 shown → `and 5 more not sent by the engine`. The section always contains `Community-list bans (15,040) aren't listed here` and `cscli decisions list --ip &lt;address&gt; on caddy`.
  - `"truncation flags show the cut note"`: `activeBlocksTruncated: true` → `The list is cut short`.
  - `"allowlist and readiness detail only when not ok"`: `issue` lists the missing and extra addresses. Readiness lists only `issue`/`unknown` rows with reasons. All `ok` → neither appears.
  - `"empty and unknown wordings"`: `No Wazuh blocks requested.` only with `alerts` `ok`, else `None that the engine can see: the alert reader isn't reporting.`. `No CrowdSec bans decided.` only with CrowdSec `ok`, else `Can't see CrowdSec's bans right now.`.
  - `"Review Focus 5: last-good data keeps the section with a dated note"`: `available: false` → `Commands below come from engine data as of <clock>.`, and the Copy buttons are still present.
  - `"Review Focus 1: hostile text is escaped"`: a command `x <img src=x onerror=alert(1)>` and a scenario `<b>` render only as `&lt;img` / `&lt;b&gt;`.
  - `"banTimeLeft parses CrowdSec durations"`: the three cases in Interfaces.
  - In `tests/security-incidents-ui.test.mjs`: `"Blocks and bans sits between Open and Detection"`.
- [ ] **Step 2: Run them and see them fail.** Run: `node --test tests/security-edge-ui.test.mjs tests/security-incidents-ui.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement** per spec §5.4 and the tests. Copy text is fixed by the tests.
- [ ] **Step 4: Run the tests and see them pass.** Run: `npm run check:security`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(security): blocks and bans with lift commands on the Incidents page`

### Task H4: Copy

**Files:**
- Modify: `src/ui/security-edge.js` (add `copyCommand`)
- Modify: `src/ui/security.js` (controller click dispatch near line 1141: `else if (action === "copy-command") void copyCommand(target, { clipboard: deps.clipboard ?? globalThis.navigator?.clipboard, document: doc(), setTimeout: deps.setTimeout })`)
- Test: `tests/security-edge-ui.test.mjs`

**Interfaces:**
- Produces: `copyCommand(button, { clipboard, document, setTimeout = globalThis.setTimeout }) -> Promise<"copied" | "selected">`. It reads `button.previousElementSibling.textContent` (the `<pre>` from `commandBlock`). On success the button text becomes `Copied` and goes back to `Copy` after 2000 ms. With no clipboard, or when `writeText` rejects, it selects the `<pre>` text through `document.createRange()` / `getSelection()`, and the button reads `Selected: copy it`.

- [ ] **Step 1: Write the failing tests** with fake button, `pre`, clipboard and document objects:
  - `"copies exactly the shown command"`: `writeText` gets the `pre`'s `textContent`, the result is `"copied"`, the label is `Copied`, then `Copy` after the faked 2000 ms timer.
  - `"falls back to selecting when the clipboard is missing or rejects"`: both cases → `"selected"`, the range is selected on the `pre`, and the label is `Selected: copy it`.
  - `"never touches the network"`: `globalThis.fetch` is replaced with a function that throws, and it is never called.
  - `"the controller routes copy-command to copyCommand"`: through `createSecurityController` with a fake document and a click on `[data-security-action="copy-command"]`, the fake clipboard receives the text.
- [ ] **Step 2: Run them and see them fail.** Run: `node --test tests/security-edge-ui.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement** `copyCommand` and the dispatch line.
- [ ] **Step 4: Run the tests and see them pass.** Run: `npm run check:security`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(security): copy a lift command, with a select fallback`

### Task H5: Helmy's edge line

**Files:**
- Modify: `server/agent-tools.mjs` (add `securityEdgeLine`; `securityStatusText` appends it after the incidents lines, using the `detectionStatus` read `securityIncidentLines` already makes, so make that function return the status alongside its lines, or read once and pass it to both; no second engine read)
- Create: `tests/security-edge-helmy.test.mjs`

**Interfaces:**
- Produces: `securityEdgeLine(statusResponse) -> string`, exported for tests.

- [ ] **Step 1: Write the failing tests**:
  - `"ok edge gives the spec line"`: exactly `Edge: CrowdSec reporting, 10 bans decided (41 today and yesterday); Wazuh allowlist matches; 9 machines can apply blocks, 1 can't, 3 excluded; 2 blocks requested.`
  - `"CrowdSec unknown reads as history"`: contains `CrowdSec can't see (41 decided today and yesterday, stored earlier)`.
  - `"not set up, unknown and a failed read"`: `Edge: not set up.`, `Edge: unknown.`, `Edge: unknown.`
  - `"no addresses, names, scenarios or commands leak"`: with a fixture full of `203.0.113.7`, `10.20.0.77`, `web`, `kasm`, `caddy`, `crowdsecurity/http-probing`, `ha.example.com` and both commands, the output contains none of them, and matches neither `/\d+\.\d+\.\d+\.\d+/` nor `/cscli|firewall-drop/`.
  - `"the tool description mentions edge protection states"`.
- [ ] **Step 2: Run them and see them fail.** Run: `node --test tests/security-edge-helmy.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.** Add "and edge protection states" to the `security_status` description.
- [ ] **Step 4: Run the tests and see them pass.** Run: `npm run check:security`. Expected: PASS, including the existing Helmy security tests.
- [ ] **Step 5: Commit** `feat(helmy): edge protection states in security_status`

### Task H6: Demo

**Files:**
- Modify: `scripts/demo.mjs` (`securityDetectionStatus(now, computedAt, options)` gains `edge`; parse `--edge-unknown`; add the usage line)
- Test: `tests/demo.test.mjs`

**Interfaces:**
- Consumes: the engine shape from H1.

- [ ] **Step 1: Write the failing tests**:
  - `"demo detection status carries edge per the spec"`: CrowdSec `ok`, 3 bans, `activeCount` 8, one range ban with `unblockCommand: null`; allowlist `ok`; readiness with one `issue` and one `excluded`; two blocks (one `everywhere` on three machines with `expiresAt`, one `local` with `expiresAt: null`).
  - `"--edge-unknown makes CrowdSec and the alerts source unknown"`.
  - `"demo edge uses only placeholder addresses and names"`: every IP in the demo's `edge` JSON is inside the four ranges in Global Constraints, and every hostname ends in `.example.com`.
- [ ] **Step 2: Run them and see them fail.** Run: `node --test tests/demo.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.** Commands in the demo are built with the same strings the engine produces (Wazuh form from the spec; `cscli decisions delete --ip …`).
- [ ] **Step 4: Run the tests and see them pass.** Run: `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(demo): edge protection status, and --edge-unknown`

### Task H7: Visual check, release notes, PR

**Files:**
- Modify: `package.json` (`"version": "1.24.0"`), `README.md` (title line `# Helmsman v1.24.0`, a new `## v1.24.0` section above `## v1.23.0` in the same style, and the version in the overview paragraph that names v1.23.0). There is no CHANGELOG file.

- [ ] **Step 1: Run the slop check.** Call `check_design` with the full current `src/ui/security-edge.js`, `src/ui/security.css`, and the rendered markup of the card and the section (from the demo). Fix each returned pattern, unless the owner chose that style, then re-run until it comes back clean. Keep the list of pattern codes and fixes for the PR body, credited to Slop Patterns by Precious Studio (sloppatterns.com).
- [ ] **Step 2: Visual pass.** Run `npm run demo` and `npm run demo -- --edge-unknown`, then `--security-down`. Screenshot the Overview card and the Incidents section in Default, Glass Dark, Glass Light and high contrast, at 360 px and 1280 px. Expected: no horizontal scroll at 360 px, every state word readable in every theme, commands wrapping inside their block. Then `npm run check:visual`. Expected: PASS.
- [ ] **Step 3: Full check.** Run: `npm test`. Expected: PASS.
- [ ] **Step 4: Hygiene.** Run `git diff main --stat`, and `git grep -nE '[a-z0-9-]+\.jellofin\.com' -- tests scripts docs src server`. Expected: no name that isn't already on `main`. Also `git grep -nE '192\.168\.' -- tests scripts`. Expected: nothing new.
- [ ] **Step 5: Commit** `chore: v1.24.0`, then push with `git -c push.negotiate=true push -u origin feat/edge-protection-card`. Open the PR with: a summary; "depends on helmsman-security #<E PR>"; the slop-check fixes with codes; the checklist line "no real hostnames or lab addresses in fixtures, demo or docs"; and the post-merge step "update Helmsman; open Security → Incidents and confirm the live blocks and bans match `hsblocks` on helmsec". End the body with the PR attribution lines from the session.
