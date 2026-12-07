# Helmsman Security: Edge protection card: design

Date: 2026-12-07. Status: approved by the owner 2026-12-07, with four changes folded in.
Repos: `helmsman` (this build, release **v1.24.0**; `main` is v1.23.0) and a small engine PR in `helmsman-security` that goes first.
Engine references (in `helmsman-security`): `docs/edge-protection.md` as on branch `docs/rollout-edge-gotchas` (PR #29, which adds "Checked at rollout"; treat it as current until it merges), `docs/rollout-edge.md` ("Unblocking by hand", "What to expect afterwards"), `src/edge/cycle.mjs` (`status()`), `src/edge/blocks.mjs`, `src/edge/bans.mjs`, `src/collectors/crowdsec.mjs`, `src/api/public.mjs`.

## 1. Intent

Edge protection is live: CrowdSec on the Caddy CT bans abusive internet addresses, and Wazuh active response blocks LAN addresses that brute-force SSH. The engine reads both and reports what it knows in `GET /api/v1/detection/status` → `edge`. Today that is visible only in `hs-report` / `hsblocks` over SSH on `helmsec`.

The owner's main use is a **weekly check: is the edge still holding?** Getting locked out is rare in this lab: WireGuard (.187) is in the `never` tier, Wazuh only blocks on SSH brute force, and CrowdSec never bans private addresses. So the card leads with states and what the engine can't see, not with a list of addresses. The rarer cases (a block that needs lifting early, or the owner's phone on cellular tripping a CrowdSec scenario) are handled on the Incidents page, where each block and ban has the exact command to lift it, ready to copy, and the page works on a phone.

Edge protection sends **no notifications**. A brute force that crosses phase 3's threshold pings as an incident, but a block from a smaller burst appears only as a low `edge_block` event. That makes the active-block count on the card the only at-a-glance signal for some blocks.

## 2. Goals, non-goals, anti-goals

**Goals**
- An **Edge protection** card on the Security Overview. Each part has its own state word: CrowdSec, the Wazuh allowlist, Wazuh readiness, and active blocks. Below them, a fixed line naming the gaps that change how to read those states.
- A **Blocks and bans** section on the Incidents page: every active Wazuh block and every CrowdSec ban the engine sends, each with its lift command, a Copy button and where to run it.
- An engine change that gives each CrowdSec ban its own lift command (owner chose approach B, §4).
- Helmy's `security_status` gains one line of edge counts and states.
- Demo fakes and tests.

**Non-goals**
- Anything that lifts, adds or changes a block or ban. Helmsman stays read-only toward the engine and every host. There is no button that runs a command; Copy only puts text on the clipboard.
- New notifications. The engine sends none for edge protection, and Helmsman doesn't add any.
- The Wazuh snippets and the "Consider for alertOnly" list. They stay on the engine's admin page.
- Covering what the engine can't see (HA's own bans, Cloudflare's protection, whether the firewall bouncer is running). Helmsman says it can't see these; it doesn't guess.

**Anti-goals** (a failure even if it technically works)
- **A green "protected" verdict.** There is no overall badge or headline state. Each row shows the engine's own state word, so one `unknown` can't hide behind a summary.
- **Wording that claims more than the engine knows.** CrowdSec bans are "decided", Wazuh blocks are "requested", lifts are "lifted" only after Wazuh reported it. Never "blocked", "applied" or "protected".
- **History shown as a live reading.** When CrowdSec is `unknown`, `lastTwoDays` and `byScenario` are stored history, and the card says so.
- **A cut-off command.** A lift command that has been shortened is worse than none: pasted as root, it does something unintended or fails silently. A command that doesn't fit is dropped and the row says so (§5.1).
- **A list that looks complete when it isn't.** Wherever the engine or Helmsman shortens a list, the page says "and N more" or "the list is cut short".
- **Helmy reading out addresses or machine names.** Helmy gets counts and states only.

## 3. Constraints

- Every read goes through the existing security connector: the route table and schemas in `server/security.mjs`, pinned HTTPS in `server/security-transport.mjs`, last-good caching in `server/security-cache.mjs`, and the owner-only `/api/v2/security/*` broker routes. **No new route**: `edge` is part of the `detectionStatus` response, which is already read, pinned in the cache and polled every 60 s.
- Today the `detectionStatus` schema **drops `edge`**: the normaliser keeps only the fields it names. Adding it is the first piece of work.
- Schema rules as before: undocumented fields are dropped, and a wrong-typed field becomes `null` (unknown), never a guessed default. Strings are capped at 512 characters and arrays at 500 entries. Free-text engine reasons use `REDACTED`.
- Render functions stay pure (responses in, escaped markup out), as in `src/ui/security.js` and `src/ui/security-incidents.js`.
- The look is Obsidian Glass through the existing `sec-*` classes, across Default, Glass Dark and Glass Light, plus high contrast. State colours always pair with their word. No emoji.
- **UI quality (owner instruction):** every UI file is run through `/slop-patterns:check-ui` (`check_design`) before the owner sees it. Each pattern it finds is fixed, unless the owner chose that style, and the fixes are listed with their pattern codes in the PR. The card must look like the rest of the Security workspace (same rows, chips and type scale), not like a new component kit: no gradient headline, no icon tile per row, no three-up stat cards, no new accent colour.
- Never put the owner's Home Assistant public hostname in code, tests, fixtures, the demo or docs. Use `ha.example.com`. Demo and fixture addresses come from documentation ranges (`192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24`) or obviously fake LAN addresses (`10.20.0.0/24`), and machine names are generic (`web`, `db`, `media`).
- No secrets in the repo. This build adds none: it uses the existing read-only engine token, which stays in 1Password and the container env.

## 4. Approaches considered

**Where things live (chosen: a card on Overview, detail on Incidents).** The weekly check starts on the Overview, so the card goes there. Addresses and commands go to Incidents, because the engine's docs already say the unblock command "will be on Helmsman's Incidents page", and blocks belong with the incidents they were part of. *Rejected:* everything on the card, which would make the Overview long and put root commands on the page meant for a glance. *Rejected:* everything on Incidents, which would hide the weekly states two taps away.

**How a CrowdSec ban gets its lift command (owner chose B):**
- A. Helmsman builds `cscli decisions delete --ip <address>` itself. No engine change, but the command's wording and its rules would live in two repos and could drift apart.
- **B. The engine adds `unblockCommand` to each ban (chosen)**, the same way it already does for Wazuh blocks. One place owns the wording and the rule for when no command can be given (an address range), and `hs-report` can print it too. The cost is a small engine PR, merged and pulled on `helmsec` before the Helmsman PR merges. This is the same order of work as the Incidents build.

## 5. Design

### 5.1 Engine PR (`helmsman-security`, goes first)

- `src/collectors/crowdsec.mjs` also keeps each local decision's `scope` (CrowdSec's `Ip`, `Range`, …).
- `src/edge/cycle.mjs`: each entry in `crowdsec.activeBans` gains `unblockCommand`. It is `cscli decisions delete --ip <value>` when the scope is `Ip` (any case) and `isIP(value)` is non-zero. Otherwise it is `null`. The address is checked before it reaches the string, as `unblockCommand` in `blocks.mjs` already does.
- `crowdsec` gains `assetName`: the name of the asset at `edge.crowdsec.assetKey`, or `null` when that asset isn't known. Helmsman uses it to say where to run the command, so it never has to hard-code "CT 105".
- Bans stored before this change have no `scope`. They get a command only if `value` is a plain IP. A missing scope on a plain IP is treated as `Ip`, because CrowdSec only ever writes a plain IP for that scope.
- `scripts/report-detection.mjs` prints the command under each ban, the way it does for blocks: `lift (as root on <assetName>): <command>`.
- `docs/edge-protection.md`: the API row lists the new fields, and "Unblocking by hand" mentions that Helmsman shows the command.
- Tests: Ip scope and plain IPv4 / IPv6 give the command; a range, an unknown scope, a value that isn't an IP, and a value with shell characters give `null`; `assetName` is `null` when the asset is unknown.
- At rollout, check once on CT 105 that the shown command lifts a test ban (`cscli decisions add --ip 203.0.113.9 --duration 5m`, then run the shown delete command), and that the engine's next read (within 5 min) drops it. A ban added with `cscli decisions add` has origin `cscli`. The collector counts `crowdsec` and `cscli` as local (`LOCAL_ORIGINS` in `src/collectors/crowdsec.mjs`, checked 2026-12-07), so the test ban appears in `activeBans` with its command. If a later change filters `cscli` out, check the lift with `cscli decisions list --ip 203.0.113.9` instead.
- **Where ban commands run:** always on the CrowdSec LAPI machine (CT 105, the asset at `edge.crowdsec.assetKey`), as root, even for a ban raised by another CrowdSec agent, because the decision lives in the LAPI's database. `assetName` names that machine and no other.

### 5.2 Connector schema (`server/security.mjs`)

`detectionStatus` gains `edge`, with the fields taken from the engine's `status()` and `edgeStatus()` (the builder confirms each one against the engine code):

```
edge: {
  state (STRING: "not_applicable" | "unknown"; absent when edge is configured and read), reason (REDACTED),
  crowdsec: { state, reason (REDACTED), lastOkAt, assetName,
              activeBans[]: { value, scenario, duration, unblockCommand },
              activeCount, lastTwoDays, byScenario[]: { scenario, count }, communityCount },
  allowlist: { state, reason (REDACTED), missing[] (STRING), extra[] (STRING), checkedAt },
  readiness[]: { assetKey, assetName, state, reason },
  readinessCheckedAt,
  activeBlocks[]: { source, tier, machines[]: { assetKey, assetName, agentName },
                    requestedAt, expiresAt, unblockCommand }
}
```

Two rules on top of the general ones:

- **Commands are never cut.** `unblockCommand` uses a new `COMMAND` schema type. It is kept whole if it fits within 512 characters, and becomes `null` if it doesn't. It is never shortened. The longest real command (an IPv6 address in the Wazuh form) is about 330 characters, so this only guards against an engine change. A test asserts that the longest IPv6 command survives byte for byte.
- **Cut lists are flagged.** If `activeBlocks`, `readiness` or `activeBans` arrives with more than 500 entries, the normalised response carries `edge.activeBlocksTruncated` / `edge.readinessTruncated` / `edge.crowdsec.activeBansTruncated`, like `plan.truncated`. (Only the ban list is capped by the engine, at 50, with `activeCount` as the real total. The other two have no engine cap and no total, so a flag is the only honest signal.)

### 5.3 Overview card

It sits on the Overview directly below the summary card (the incidents line and counts), above **Do next**. *(My call: the weekly check reads top-down, and the edge states are a "now" question like the incidents line. Do next stays one card further down.)* It renders from the pinned `detectionStatus` read, which the Overview already makes for the incidents line, so it shows even when the plan can't be read.

```
Edge protection                                   engine data 1 min ago
 CrowdSec at Caddy   Reporting    10 bans decided · community list 15,040
                                  41 decided today and yesterday
 Wazuh allowlist     Matches
 Wazuh readiness     Problem      9 can apply blocks · 1 can't · 3 excluded by choice
 Active blocks       2 requested ›
 The engine can't confirm these at the firewall: bans are decided and blocks
 requested, not checked. A machine that reboots drops its blocks without telling
 the engine. More in Known gaps (engine docs).
```

Rows and their state words reuse the Incidents page's table (Reporting / Problem / Can't see), plus a few row-specific words:

| Row | Engine | Shown |
|---|---|---|
| CrowdSec | `ok` | **Reporting**, then `activeCount` "bans decided", `communityCount` "community list", and the `lastTwoDays` line |
| | `unknown` | **Can't see** + reason, with last read time from `lastOkAt`; the counts line reads "41 decided today and yesterday, stored before the engine lost contact". No active count (it is `null`). |
| | `not_applicable` | **Not set up** (neutral) |
| Allowlist | `ok` | **Matches** (success) |
| | `issue` | **Differs** (danger): "2 missing, 1 extra ›" (the addresses are listed on Incidents) |
| | `unknown` | **Can't see** + reason ("not checked yet", "no recent allowlist check", …) |
| Readiness | rows | Worst state as the word: any `issue` → **Problem**, else any `unknown` → **Can't see**, else **Ready**. The counts line counts `ok` / `issue` / `unknown` / `excluded`. With `readinessCheckedAt` null: **Not checked yet**. |
| Active blocks | list | "N requested ›" (none: "None requested"). If the detection source `alerts` isn't `ok`, the row adds "may be out of date: the alert reader isn't reporting". The list is only as current as that reader. |

Whole-card states:
- `edge.state === "not_applicable"`: the card says "Edge protection isn't set up in the engine." in one line, with no rows.
- `edge.state === "unknown"`: "Edge status: unknown. <reason>" in a warning tone, with no rows.
- `edge` missing (an older engine): "Edge status: unknown. The engine didn't send it."
- Engine unreachable with last-good data: the existing outage banner applies, and the card header reads "as of 22:04". With no last-good data: "Edge status: unknown", never zeros.

The gaps line is fixed text. It names only the three gaps that change how to read the rows above it. The full list stays in the engine docs, so Helmsman doesn't keep a second copy that drifts. It is plain text, not a link to the engine repo.

### 5.4 Incidents page: Blocks and bans

A new section between **Open** and **Detection**, using `sec-card` / `sec-row`:

```
BLOCKS AND BANS
 Wazuh blocks requested (2)
  10.20.0.77   blocked everywhere      requested 14:02 · until 15:02
   on: db, media, web
   [ cd /var/ossec && echo '{…}' | active-response/bin/firewall-drop ]  [Copy]
   Run as root on each machine listed. On a VM without SSH, run it from the
   node; see Unblocking by hand in the engine docs. After a reboot the block
   is gone, but run it anyway: it clears the entry here.
  10.20.0.31   this machine only       requested 13:40 · at least 1 h, end unknown
   on: kasm
   [ … ]  [Copy]

 CrowdSec bans decided (10) ›            (collapsed)
  203.0.113.7   http-probing   about 3 h 52 min left at the last read
   [ cscli decisions delete --ip 203.0.113.7 ]  [Copy]
  198.51.100.0/24  http-probing  no command: not a single address
  Run as root on <assetName>. and 5 more not sent by the engine:
  cscli decisions list on <assetName> shows them all.
  Community-list bans (15,040) aren't listed here. To find one:
  cscli decisions list --ip <address> on <assetName>.

 Wazuh allowlist differs: missing 10.20.0.4 · extra 10.20.0.0/24   (only when issue)
 Readiness: can't apply blocks: web (iptables not installed)       (only rows not ok)
```

- **Blocks** are shown expanded, newest first in the engine's order. Each one shows the address, a tier word (`everywhere` → "blocked everywhere", `local` → "this machine only", anything else → the engine's word), and **every** machine, never "and N more": the owner has to run the command on each one. It also shows the requested time, and the expiry from `expiresAt` or "at least 1 h, end unknown" when that is null. Then comes the command, a Copy button, and the run-where note. With `unblockCommand` null: "No command: the address isn't a single IP. See Unblocking by hand in the engine docs."
- **Bans** are collapsed by default (the weekly check doesn't need them; the cellular-lockout case does). Each row shows the address, the scenario with its `crowdsecurity/` prefix dropped for display, and the time left from `duration` as "about … left at the last read" (the engine's value is up to 5 min old). Then the command with Copy. Where to run it comes from `crowdsec.assetName`, or "the CrowdSec machine" when that is null. Every ban command runs on that one machine (the LAPI, §5.1), whichever agent raised the ban. "and N more" appears when `activeCount` > the bans shown. A fixed note says that community-list bans (`communityCount`) aren't listed, and that `cscli decisions list --ip <address>` on that machine finds one.
- **Blocks' run-where note** reads: "Run as root on each machine listed. On a VM without SSH, run it from the node; see Unblocking by hand in the engine docs." VM consoles can't paste, so the node route (`qm guest exec` / `pct exec`) is the one that works there.
- **Allowlist and readiness detail** appear only when something is wrong: the missing and extra addresses, and the readiness rows that aren't `ok` or `excluded`, each with its reason.
- **Empty and unknown states**: "No Wazuh blocks requested." only when the `alerts` detection source is `ok`, otherwise "None that the engine can see: the alert reader isn't reporting." "No CrowdSec bans decided." only when CrowdSec is `ok`; when it is `unknown`: "Can't see CrowdSec's bans right now."
- The page already polls `detectionStatus` every 60 s while visible, so the section refreshes with no new poll.

**Copy.** No Copy button exists in Helmsman yet; this adds one:
- The command is always shown in full in a selectable `<pre><code>` block. It wraps instead of scrolling sideways, so it is readable at 360 px.
- Copy uses `navigator.clipboard.writeText` with the text of the command block next to it. It never copies from a data attribute, so what's copied is exactly what's shown.
- After a copy, the button reads "Copied" for 2 s. Where the clipboard API isn't available (plain HTTP on the LAN, an older browser), or it refuses, the button selects the command text and reads "Selected: copy it".
- The button only touches the clipboard. Its handler goes through the controller's existing `data-security-action` dispatch, and it makes no network request.

### 5.5 Helmy (`security_status`)

One line after the incidents block, from the same `detectionStatus` read:

```
Edge: CrowdSec reporting, 10 bans decided (41 today and yesterday); Wazuh allowlist matches; 9 machines can apply blocks, 1 can't, 3 excluded; 2 blocks requested.
```

- Only states, counts and fixed words. No addresses, machine names, agent names, scenarios, commands, or reasons beyond the fixed state words.
- CrowdSec `unknown`: "CrowdSec can't see (41 decided today and yesterday, stored earlier)". Edge `not_applicable`: "Edge: not set up." Edge unknown or the read failed: "Edge: unknown."
- No new parameter and no action. The tool description gains "and edge protection states".

### 5.6 Demo (`scripts/demo.mjs`)

The fake `detectionStatus` gains an `edge` with: CrowdSec `ok` (3 bans shown, `activeCount` 8, one ban a range with a `null` command); allowlist `ok`; readiness with one `issue` and one `excluded`; two blocks (one `everywhere` on three machines with an expiry, one `local` with no expiry). Addresses and names follow §3. `--stale-security` and `--security-down` apply as before. A new `--edge-unknown` flag sets CrowdSec to `unknown` and the alerts source to `unknown`, so the history wording and "may be out of date" can be seen.

### 5.7 Tests

- **Connector:** `edge` and every field above are kept. Undocumented fields are dropped, and wrong types become `null`. `reason` fields are redacted. `COMMAND` keeps an IPv6-length command byte for byte and turns an over-long one into `null`, never a prefix. Each of the three truncation flags is set at 501 entries and absent at 500. A response without `edge` normalises with `edge` absent (older engine).
- **Overview card (pure render):** every row and state word in §5.3. The history wording beside CrowdSec `unknown`, with no active count shown. "Not checked yet" readiness. "may be out of date" when `alerts` isn't `ok`. `not_applicable`, unknown and missing `edge`. "as of" with last-good data and "unknown" (never `0`) without it. No markup ever contains "protected", "blocked" (outside the tier word "blocked everywhere") or "applied". Engine strings are escaped.
- **Incidents section:** all machines are listed for a block with 12 machines. The expiry and no-expiry wordings. A `null` command shows its explanation and no Copy button. Bans are collapsed by default. Scenario prefix display. "and N more" from `activeCount`. Allowlist and readiness detail only when not ok. Every empty and unknown wording.
- **Copy:** the handler copies the adjacent code block's text exactly. It falls back to selecting the text when `navigator.clipboard` is missing or rejects. It makes no `fetch`.
- **Helmy:** the edge line for `ok`, `unknown`, `not_applicable` and a failed read. With fixtures full of addresses, machine names, scenarios, commands and `ha.example.com`, none of them appears in the output.
- **Hygiene:** every hostname in the new fixtures and demo data is `*.example.com`, and the edge fixtures use only the address ranges in §3. *(My call: an automated check for the real HA name would have to hold that name, or something that reveals it, in the repo, so it's a PR checklist line instead: "no real hostnames or lab addresses in fixtures, demo or docs".)*
- **Visual:** the Overview card and the Incidents section in all three themes plus high contrast, at 360 px and desktop width, through the demo. Then `/slop-patterns:check-ui` until clean, with the fixes listed in the PR.

## 6. Delivery

1. Merge engine PR #29 (docs only), so `main` holds "Checked at rollout".
2. **Engine PR** (§5.1). Merge it, `git pull` and restart on `helmsec`, then run the one-time `cscli` check from §5.1.
3. **Helmsman PR** on branch `feat/edge-protection-card`: schema, card, Incidents section, Copy, Helmy line, demo, tests, README and CHANGELOG lines, version **1.24.0**. Before merging, check the page against the live engine. Afterwards, update Helmsman as usual.

## 7. Left to the builder

- The exact CSS within `sec-*` and the Obsidian Glass tokens. The new parts are only the command block and the Copy button.
- Whether the card's renderer lives in `security.js` or a new `src/ui/security-edge.js`. The latter is likely, since `security.js` is already 1,247 lines.
- Formatting CrowdSec's `duration` strings (`3h52m10.5s`) into "about 3 h 52 min". When the string doesn't parse, show it as sent.
- Exact copy for the fixed sentences, within the content rules (sentence case, no exclamation marks, fixed state words).
