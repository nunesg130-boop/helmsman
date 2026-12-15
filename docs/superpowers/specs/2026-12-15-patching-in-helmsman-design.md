# Patching in Helmsman: design

Date: 2026-12-15 · Target release: v1.25.0 · Engine dependency: helmsman-security PR #44
(`/api/v1/remediation/overview` and `/api/v1/patch/*`; the engine's reference is
`docs/remediation.md`, section "Helmsman").

## Why

The owner patches mostly from the phone. Today patching lives only on the engine's
admin page, which they rarely open. They want to see what needs them at a glance
and patch from Helmsman, within limits they have already weighed and accepted.

## Goals

1. **Overview digest.** A short "needs you" card on All systems → System overview,
   under the page title and above System health. It's one line per `needsYou` entry:
   a status word, the engine's own `text`, and a chevron. Each line opens
   Security → Patching. When `needsYou` is empty, or the engine can't be read, the
   card is not drawn at all.
2. **Security → Patching page**, with these parts in order:
   - A red banner while any stop is on (`stop.any`). It shows `detail` and a
     "Turn off on the admin page" link to `adminUrl`.
   - The header holds an **Emergency stop** button (owner + patch key only). It is
     hidden while a stop is already on.
   - `wazuhTrouble` shows as one yellow line that opens to its `lines` and `steps`.
   - The running job, if any. It is one line with a step word (Taking snapshot,
     Updating, Restarting, Checking), polled through `GET job/<id>` every few seconds
     while it runs. The job's `reason` is dropped by Helmsman (it can hold runner
     output); a "Needs you" outcome links to the admin page for the detail.
   - **Waiting**: one row per machine from `waiting`, showing the machine name and
     vmid, one short line (tier word, then the apt counts), and a **Preview** button.
     `nothingToPatch` rows show `nothingReason` and no button.
   - One shared card of folding rows: Recent patches (`recent`: confirmed jobs only and
     no `reason`, so Helmsman words each outcome: done → Patched, rolled_back → Rolled
     back, failed_needs_you → Needs you, cancelled → Cancelled, expired → Expired; "from
     Helmsman" on `origin: "helmsman"`), Didn't report (`noResults`), Daily apt check
     (`aptCheck`), and Settings and snapshots, which links to `adminUrl`. A row gets
     colour only when it needs something (for example "1 needs a look").
3. **Preview sheet.** Preview calls `POST preview {vmid}` and opens a sheet with the
   package list (the first few, then "+ N more" folded; new installs, removals and
   kept-back packages each as their own line), the checks (folded, with a word
   summary), every warning the engine gives (may restart; `unreachableWarning`, since
   Helmsman itself may go down while it runs; `dependsOn`; containers that won't
   restart by themselves), the engine's `rollbackWarning`, and a countdown to
   `expiresAt`.
   - **Patch now** exists only in this sheet, only when `view.ok` is true. It sends
     `confirm {jobId, hash}`. When `ok` is false, the sheet shows the failed checks
     and Cancel preview; `offerRemovePrevious` shows an admin-page link (removing
     snapshots is admin-only).
   - **Cancel preview** sends `cancel {jobId}`.
   - Every refusal shows the engine's `reason` sentence as is.
4. **Security Overview line.** One line in the top summary card, like the incidents
   line, drawn only when `needsYou` has entries. It opens Patching.
5. **Phone bottom bar, Security tab:** Overview · Incidents · Patching · In Depth ·
   More. More holds Logs and Settings, the same way the Media tab works. The
   desktop/top navigation simply gains Patching.

## The calm rule (applies to everything here)

- Normal states are quiet or absent: no "On" labels, and no banner unless something
  is off or stopped.
- One line per item: name, short line, one button. Details are one tap away.
- Rare parts share one card of folding rows. Temporary warnings are one yellow line.
- Every status carries a word, never a colour dot alone. No badges on the tab bar.
- Folds stay open across auto-refreshes, using the existing `expanded` set.
- Build it as small shared helpers in `security.css` and `security.js` (calm line,
  fold row, stop banner) so the later Helmsman-wide redesign can reuse them.

## Non-goals

- These stay on the admin page only, with links to `adminUrl`: emergency stop off,
  removing snapshots, patch settings, and running the apt check.
- No scheduled or automatic patching, and no patching of Docker images.
- No editing of engine settings from Helmsman.

## Anti-goals (a failure even if it works)

- Helmy gets the patch key, a patch tool, or anything beyond counts and states.
- Any button patches without a preview whose package list was on screen.
- A non-owner session, or a Helmsman with no patch key, sees patch buttons.
- The digest shows "all clear" filler or takes space when nothing needs the owner.
- Helmsman guesses: a missing value shows as unknown, never as fine.

## Constraints and how they're met

- **Read side.** A new read route `remediationOverview` →
  `GET /api/v1/remediation/overview` joins the fixed table in `server/security.mjs`,
  with a strict normalizer (lengths capped, unknown fields dropped, `needsYou.kind`
  limited to the six documented kinds). It goes through the existing last-good cache
  and is kept apart like `plan`, so the Overview digest always has a last answer.
- **Write side: a separate, narrow module.** The read module stays GET-only, as its
  header promises. A new `server/security-patch.mjs` holds a fixed table of exactly
  five actions: preview, confirm, cancel, stop-on and job. Bodies are rebuilt from
  validated fields: `vmid` is an integer, `jobId` and `hash` are pattern-checked,
  and stop sends only `{on: true}`. Nothing from the browser is passed through.
  Requests use the same pinned transport (the fingerprint is checked) with the patch
  key as the Bearer token. Writes are never cached and never retried.
- **Browser routes.** `POST /api/v2/security/patch/{preview,confirm,cancel,stop}` and
  `GET /api/v2/security/patch/job/<id>`. They need an authenticated session, CSRF,
  and the owner role. The owner check is an explicit `requireOwner(session)` helper
  that passes today (every session is the owner) and is where viewer accounts will
  plug in. The routes answer 404 when no patch key is saved.
- **Patch key.** A new optional field, "Patch key", on Observability → Security
  engine. It is write-only and encrypted like the token. A blank field keeps the
  saved key, with a "Remove patch key" action. The UI receives only `patchKeyConfigured`.
- **Buttons show only when all of these hold:** owner, `patchKeyConfigured`, and the
  engine's `patchFromHelmsman`. Engine refusals show `reason`: a 404 says "the engine
  has no patch key", and a 401 says "the saved patch key is wrong".
- **Helmy.** `security_status` adds patching counts and states (stop on/off, running
  yes/no, waiting count, failed count). It never shows package names or log text, and
  it gets no patch tool. A test asserts that the agent tool list has no patch
  capability and that the key never reaches agent context.
- **Discord** pings are the engine's job. Helmsman sends nothing extra.
- **Alert watcher.** No new Helmsman notifications. The engine already pings.
- **README security boundary** is rewritten honestly: Helmsman can start patches
  with an optional, owner-only patch key, within the engine's limits, and everything
  else stays read-only.
- **Demo.** The fake engine gains `remediation/overview` and `patch/*` with a small
  state machine (preview → confirm → running → done), plus `--patch-stopped`. The
  existing `--stale-security` and `--security-down` flags also cover patching.
- **Themes.** Default, dark glass and light glass are all checked at phone width.
- **No new dependencies.** Plain Node and vanilla JS.

## Approaches considered

- **A. Separate write module plus owner-gated routes (chosen).** It keeps the audited
  read path untouched and puts every write in one small file that is easy to review.
- B. Add POST support to the existing security module. Fewer files, but it breaks the
  "GET-only, fixed table" guarantee that the read module and its tests rely on.
- C. Link out to the admin page for patching. Safest, but it fails the main goal of
  patching from the phone.

Navigation: the owner chose **More** (option A) over opening Patching from the
Security Overview only.

## Left to the builder

- The exact poll interval while a job runs (suggested: 3 seconds, stopping when the
  job ends or the page hides).
- Icon choice for the Patching tab.
- The word for each `needsYou` kind's status label: Stopped, Running, Failed,
  Fix now / Waiting, Wazuh, apt.

## Rollout

1. Engine #44 merged → `git pull` and restart on helmsec.
2. Helmsman v1.25.0. The digest and Patching page work read-only with the existing token.
3. Admin page → Access → Allow Helmsman to patch → copy the key, shown once → paste
   it into Helmsman's connector "Patch key" field. Never into chat.
