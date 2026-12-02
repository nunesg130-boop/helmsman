# Helmsman Security: Incidents section: design

Date: 2026-12-01. Status: approved, built in v1.23.0.
Repo: `helmsman` (this build). Release: **v1.23.0** (current `main` is v1.22.0).
Engine side: `helmsman-security` PR #22 (merged, live). Engine references: `docs/superpowers/specs/2026-12-01-security-phase3-design.md` §5.5 and §5.2–5.4, `docs/detection.md`, and the Security tab design `docs/superpowers/specs/2026-11-30-security-tab-design.md` (all in `helmsman-security`; the tab design is also in this repo).

## 1. Intent

Phase 3 made the engine notice when something is **happening**: an attack-looking login, a new public way in, DNS or Pi-hole failing, or the engine itself going blind. Its Discord pings deliberately carry only the event type, the machine and the time, followed by "See the Security tab". This build makes that sentence true. When a ping arrives, the owner opens Helmsman's Security workspace, sees right away that something is open, and can read what happened, on which machine, when, whether it notified, and whether the engine can currently see everything it needs to.

Today, the only way to see that detail is `hs-report` over SSH on the engine LXC.

## 2. Goals, non-goals, anti-goals

**Goals**
- Read the engine's phase-3 views through Helmsman's existing pinned, read-only connector: `incidents`, `incidents/{id}` (timeline), `detection/status` and `detection/events`. *(Builder-check call: `/api/v1/summary` is not added. Its `openPing` counts incidents that reached ping level, including ones whose send failed or is still retrying, so it can't say how many were actually notified. The open list gives both the count and each incident's notification status.)*
- A new **Incidents** page in the Security workspace, beside Overview and In Depth.
- A line on the Overview that says how many incidents are open and how many notified, linking to the Incidents page.
- Helmy's `security_status` says how many incidents are open and of what kind, and whether any detection source is blind.
- Demo-mode fakes and tests.

**Non-goals**
- Any write to the engine. **Accept** and **I added this** stay on the engine's admin page (`https://security.jellofin.com`).
- Detection notifications from Helmsman. The engine sends them. Helmsman's existing pushes (new tier-1 plan items, "engine not reporting") stay exactly as they are; the "engine not reporting" push remains the backstop for the one case the engine can't report itself.
- Working around engine gaps. The engine reports the router and the router's own VPN as `unknown` (the router VPN even though the ER605's WireGuard server was deleted). Helmsman shows exactly that. The fix is the engine's planned "declared off" follow-up, not a Helmsman override.
- Hiding detail from the owner. The engine's timeline lines can name accounts and routes, and the Security workspace is owner-only, so they're shown as the engine sends them. Helmsman is publicly reachable through the `helmsman.jellofin.com` tunnel; putting that behind Cloudflare Access belongs to the edge-protection project, not this build.

**Anti-goals** (a failure even if it technically works)
- **Silence that looks like safety.** An empty incident list while the alert reader is blind, or while the engine can't be reached, must never read as "all quiet". "No open incidents" appears only when the engine answered, its data is current, and every configured source is reporting. Otherwise the page says what it can't see.
- **Cached data presented as current.** As with the rest of the Security workspace, stale or unreachable means a banner with the time of the last good data.
- **A new write path or secret in Helmsman.** Only GET, only fixed routes, only the existing read-only token.
- **Helmy reading out timelines.** Helmy gives counts and kinds, not account names, routes or event lines.

## 3. Constraints

- Everything goes through the existing security connector: `server/security.mjs` (route table, parameter validation, response schemas), `server/security-transport.mjs` (pinned HTTPS, bearer token after the pin check, 1 MiB body cap, no redirects), `server/security-cache.mjs` (last-good cache with `available`/`reason`/`fetchedAt`/`lastGoodAt`), and the owner-only `/api/v2/security/*` broker routes.
- Responses are reduced to documented fields; a wrong-typed field becomes `null` (unknown), never a guessed default. Free-text error fields from the engine use the `REDACTED` schema (they may quote a URL).
- The look is Obsidian Glass (the owner's design-system artifact), applied through the existing `src/ui/security.css` classes (`sec-*`), across the three themes (Default, Glass Dark, Glass Light) and high-contrast mode. State colours always pair with their word. No emoji.
- `/slop-patterns:check-ui` is run on the UI changes before they're shown to the owner (owner instruction).
- Render functions stay pure (responses in, escaped markup out), as in `src/ui/security.js`.

## 4. Approaches considered

Where the incidents live (owner chose **A**):

- **A. Its own page (chosen):** Security becomes **Overview · Incidents · In Depth**. The Overview gets one line at the top ("2 open incidents, 1 notified ›"), so a ping lands one tap away from the detail. The Incidents page has room for timelines, source and probe status, recently closed incidents and the low-priority events. It also keeps "happening now" apart from "weak, fix this week".
- B. A block at the top of Overview, with probe status and events as a new In Depth section. Fewer pages, but the Overview mixes the two questions and grows long.
- C. Only a new In Depth section. The least work, but buried two taps from where a ping sends the owner.

## 5. Design

### 5.1 Connector routes (`server/security.mjs`)

Four new route ids join `SECURITY_ROUTE_IDS`. All are GET only, and parameters outside each route's own list are refused before a request is built.

| Route id | Upstream path | Parameters |
|---|---|---|
| `incidents` | `/api/v1/incidents` | `state` ∈ {`open`, `closed`, `accepted`} (optional), `page` 1…1 000 000, `pageSize` 1…200 |
| `incident` | `/api/v1/incidents/{id}` | `id`: a validated incident id (see below) |
| `detectionStatus` | `/api/v1/detection/status` | none |
| `detectionEvents` | `/api/v1/detection/events` | `days` 1…7 (optional), `page`, `pageSize` |

**Incident id.** The engine uses `randomUUID()`, so the id must match a lower-case UUID (`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`). Nothing else is accepted.

**Response schemas** (fields kept, from the engine's `src/api/public.mjs`):

- `incidents`: `items[]` of `id`, `kind`, `title`, `assets[]` (`assetKey`, `assetName`), `state`, `ping`, `openedAt`, `lastEventAt`, `closedAt`, `closeReason`, `unknownReason`, `notification`, `wayKey`; plus `page`, `pageSize`, `total`.
- `incident`: the same fields plus `timeline[]` of `at`, `kind`, `assetName`, `summary`. The engine sends the newest 200 entries oldest-first; Helmsman shows them newest-first.
- `detectionStatus`: `sources[]` and `probes[]` of `name`, `state`, `reason` (REDACTED: it can quote an error), `lastOkAt`; `wireguard` (`state`, `reason`, `peers[]` of the engine's peer fields, `lastOkAt`); `router` and `routerVpn` (`state`, `reason`); `notify` as a fixed set of channel keys (`homeAssistant`, `discord`), each `configured`, `lastOkAt`, `lastError` (REDACTED).
- `detectionEvents`: the engine's paginated list; each item `id`, `at`, `kind`, `assetKey`, `assetName`, `summary`, or for file changes `kind`, `assetName`, `day`, `count`.

The builder confirms each schema against the engine's code (not only this table), and adds the response-size tests the existing routes have.

### 5.2 Caching and freshness

- All four go through the security cache like the other routes, with the same 60 s TTL and the same `available: false` + `lastGoodAt` behaviour on failure.
- The open-incidents read (`incidents?state=open&pageSize=200`) and `detectionStatus` are **pinned** cache keys like the plan.
- **Engine unreachable, last-good data cached** *(builder-check call, same rule as the rest of the workspace)*: the last-good data is shown under the existing outage banner ("Security engine not reporting since 22:04. Everything below may be out of date."). The Overview line reads "2 open incidents as of 22:04 ›". It never shows a bare count as if current. With no last-good data at all: "Incidents: unknown ›", and the Incidents page shows the banner alone. Helmy says "Incidents: unknown (the engine didn't answer since 22:04)" and never repeats a cached count.
- **Blind**, as the engine defines it (`docs/detection.md`, "Engine blind"): a configured row in `detectionStatus.sources` (alerts, dns, cloudflare, caddy) whose state is `unknown`. These are the sources pings depend on. *(Builder-check call.)*
  - A blind source raises the blind banner and blocks every all-clear wording.
  - A source in `issue` (its last read failed, but it's still within its blind limit) shows as **Problem** on its row and also blocks the all-clear wording, but raises no banner.
  - DNS probe rows and WireGuard in `unknown` show **Can't see** on their own rows. They don't raise the banner: probe blindness is already covered by the `dns` source row, and WireGuard is tab-only in the engine.
  - Helmsman doesn't compute its own staleness for detection; it uses the engine's states.

### 5.3 Incidents page (`#incidents`, Security workspace)

Route *(builder-check call)*: `incidents` is already a real Infrastructure route (Infrastructure's **Incident center** for service outages) and a Media alias for Health. The Security page uses the hash route `security-incidents`, which only Security owns, so a link to it switches to the Security workspace. Following the existing per-workspace pattern, `#incidents` while in Security is an alias for `security-incidents`; in Infrastructure and Media it keeps its current meaning. The nav label inside Security is **Incidents**; its search-index entry is titled **Security incidents** (area Security, terms "detection alerts logins") so it can't be confused with Infrastructure's.

Layout, top to bottom (all within existing `sec-card` / `sec-row` patterns):

```
SECURITY
Incidents                                       engine data 1 min ago
[banner if the engine is unreachable/stale, or if any source is blind]

OPEN (2)
 ● Many failed logins     wireguard      opened 22:04   Notified
 ● New listening port     docker-apps    opened 19:10   Tab only
     ⚠ unknown: alert reader not reporting; can't confirm it's quiet

DETECTION
 Wazuh alerts   Reporting       DNS answers     Reporting
 Cloudflare     Reporting       Pi-hole blocks  Reporting
 Caddy          Can't see (no successful read for 41 min)
 WireGuard      Reporting · 3 peers
 Router         Unknown: the router can't be read
 Router VPN     Unknown: the router's own WireGuard can't be read
 Notifications  Discord: last sent 22:05 · Home Assistant: not set up

ACCEPTED (1) ›
CLOSED ›
LOW-PRIORITY EVENTS (7 days) ›
Accept and "I added this" are done on the engine's admin page.
```

**Open incidents.** Newest activity first (the engine's order). Each row: title (the engine's `title`), machine names (first one, then "and N more"), opened time, and a notification badge: **Notified** (`sent`), **Notification failed** (`failed`, danger tone), **Tab only** (`ping: false`), **Not sent: no channel set up** (`ping: true`, `none`, and `detectionStatus.notify` shows no channel configured), or **Not sent yet** (`ping: true`, `none`, a channel is configured: the engine is still retrying, for up to 30 min). The last two badges are only true once the engine fix in §6 has shipped (merged route pings recorded on every incident they cover); Helmsman doesn't work around the bug. Channel names appear only in the detail timeline, so list rows never need one detail read per incident on each poll. *(Builder-check call.)* An incident with `unknownReason` shows that reason under the row with a warning tone. A route incident shows its `wayKey` in plain words ("Cloudflare tunnel …", "Tunnel route host/path", "Caddy host/path").

**Incident detail.** Tapping a row opens the same modal pattern as a plan item. It shows the title, state, machines, opened, last event and closed times, the close reason, the unknown reason, the notification status, and the timeline (newest first, `at` + machine + `summary`, exactly the engine's words). If the engine returned its timeline cap (200 entries), a note says older entries aren't shown. For route incidents it adds "Confirm it on the engine's admin page with **I added this**". For other open incidents it adds "You can accept it on the engine's admin page". This is a sentence, not a link that performs an action. *(Builder's call: a plain external link to the admin page's base URL is acceptable if Helmsman already knows the address; it must not be built from engine data.)*

**Close reasons.** The engine sends exactly `quiet`, `cleared`, `route gone`, `confirmed by owner`, or `accepted: <the owner's typed reason>`. They're shown as:

| Engine `closeReason` | Shown as |
|---|---|
| `quiet` | Closed: no new alerts for the quiet period (Helmsman doesn't know the engine's `quietCloseHours`, so it names no number) |
| `cleared` | Closed: cleared |
| `route gone` | Closed: route gone |
| `confirmed by owner` | Closed: you confirmed it |
| `accepted: <reason>` | Accepted: <reason>. The owner's own text is shown, escaped and capped, never dropped |
| anything else | the engine's text as sent, escaped |

**Detection status.** One row per source, probe, WireGuard, router, router VPN and notification channel, each with a fixed state word and its colour:

| Engine state | Shown as |
|---|---|
| `ok` | **Reporting** (success) |
| `issue` | **Problem** + reason (danger) |
| `unknown` (source) | **Can't see** + reason (warning) |
| `unknown` (router, router VPN) | **Unknown** + reason (neutral) |
| `not_applicable` | not shown |

Notification channels: `configured: false` shows "not set up". Otherwise the row shows the last successful send time, and the last error if it's newer than the last success.

**Blind banner.** If any configured **source** is `unknown`, a banner sits above the open list: "The engine can't see Wazuh alerts since 21:12. An empty list here doesn't mean nothing happened." When the source has no `lastOkAt` (no successful read yet, for example just after an engine restart), the time is replaced: "The engine hasn't seen Wazuh alerts since it started." With the engine unreachable, the existing outage banner is used instead.

**Empty states** (never just "none"):
- Engine answered, nothing open, every source reporting: "No open incidents. All detection sources are reporting."
- Nothing open but a source blind: "No open incidents that the engine can see." plus the banner.
- Engine unreachable and no last-good data: the outage banner alone. No list.

**Accepted**, **Closed** and **Low-priority events** are collapsed sections that load only when opened, as the In Depth sections do.
- *Accepted*: `state=accepted`, same rows.
- *Closed*: `state=closed`, 50 per page in the engine's order (newest activity first), each with its closed time and close reason; **Show more** loads the next page. No 7-day cut-off: the engine has no time filter and sorts by last activity, so a cut-off would hide long-open incidents that closed today. *(Builder-check call.)*
- *Low-priority events*: `detectionEvents?days=7`, grouped by day. Each row shows time, machine and the engine's summary. File changes show as "N file changes on <machine>".

**Polling.** While the Incidents page is visible, the open list and detection status refresh on the existing 60 s security poll, which already stops when the tab is hidden.

### 5.4 Overview line

At the top of the Overview's summary card, above the count line, from the pinned open-incidents read and `detectionStatus`:

- Open incidents: "**2 open incidents**, 1 notified ›". "Notified" counts `notification === "sent"`. Danger tone if any open incident has `ping: true`, warning otherwise. Tapping it opens Incidents.
- None open, every source `ok`: "No open incidents ›".
- None open, a source blind or in `issue`: "No open incidents the engine can see ›" (warning tone).
- Engine unreachable: the last-good rule in §5.2.

### 5.5 Helmy (`security_status`)

The tool's text gains one block, built from the open-incidents list and detection status:

```
Incidents: 2 open (1 notified): 1 Many failed logins, 1 New listening port.
Detection: Caddy readings can't see (no successful read for 41 min).
```

- Counts by the engine's `title`, plus the machine count. No account names, routes, timelines, IPs or way keys.
- If nothing is open and every source reports: "Incidents: none open; all detection sources reporting."
- If either read fails: "Incidents: unknown (the engine didn't answer)." The rest of the tool output is unchanged.
- The tool description gains "and open security incidents". It gets no new parameter and no action. `propose_action` gains nothing.

### 5.6 Demo (`scripts/demo.mjs`)

The fake engine answers the four routes with:
- three open incidents: a notified login burst on two machines, a tab-only new-port incident with an `unknownReason`, and a route incident with a `wayKey`;
- one accepted incident and several closed ones across the last week (each close reason);
- detection status with one blind source (Caddy), WireGuard `ok` with peers, router and router VPN `unknown`, Discord configured and Home Assistant not;
- low-priority events, including file-change counts.

The existing `--stale-security` and `--security-down` flags apply to these routes too. Nothing in the demo uses real names or addresses.

### 5.7 Tests

- **Connector:** each new route accepts its valid parameters and refuses unknown keys, wrong `state` values, out-of-range `days`/`page`/`pageSize`, bad incident ids, `.`/`..`, and any method but GET. Schemas drop undocumented fields and null wrong-typed ones. REDACTED fields are redacted. Size caps hold.
- **Owner-only:** the new broker routes refuse non-owner sessions, as the existing security routes do.
- **Rendering (pure functions):** every notification badge, including **Not sent: no channel set up** vs **Not sent yet**; every close reason in the engine's exact strings, with `accepted: test` shown as "Accepted: test" and an unknown reason shown as sent; the blind banner with and without `lastOkAt`; `unknownReason`; the blind banner; all three empty states; the state-word table; "unknown" (never "0") with no last-good data, and "as of" wording with last-good data; router and router VPN shown as the engine reports; the timeline cap note; HTML in engine strings is escaped.
- **Routing:** `#security-incidents` opens Security → Incidents from any workspace; `#incidents` opens Security → Incidents while in Security, and keeps its current meaning in Infrastructure and Media; the search entry is "Security incidents".
- **Blind and all-clear:** the banner shows only for an `unknown` source row; an `issue` source blocks the all-clear without a banner; probe and WireGuard `unknown` show on their rows only; the Overview line's three zero-case wordings and its last-good wording.
- **Helmy:** count-by-kind text, the all-clear text, the unknown text, and no account, route or way-key text in the output even when the fixtures contain them.
- **Visual check** of the Incidents page and the Overview line across the three themes, plus high contrast, on a phone width and a desktop width, then `/slop-patterns:check-ui`.

## 6. Delivery

**First, a small engine PR in `helmsman-security`** (merged and pulled on `helmsec` before the Helmsman PR merges). Today, when one route change opens several `new_way_in` incidents (a new tunnel with several routes), `recordAll` in `src/detection/cycle.mjs` queues the identical message once, tied to the first incident only, so the outbox records `notify_sent`/`notify_failed` on that one and the others stay `notification: "none"` forever. Fix: the queued row carries every incident id the merged message covers (as summary rows already do with `incidentIds`), and the outbox records the result on each of them. Tests: a tunnel with three routes gives three incidents that all read `sent` after one send, and all read `failed` after a given-up send; single-incident sends are unchanged. This closes the to-do "a merged route ping marks only the first incident 'notification sent'".

**Then one PR in `helmsman`: connector routes, broker routes, Incidents page, Overview line, Helmy block, demo, tests, README/CHANGELOG lines, version **1.23.0**. No rollout steps on the machines beyond `git pull` and a restart for the engine fix. After merging, update Helmsman as usual and check the page against the live engine (one real incident from the phase 3 rollout tests is enough).

## 7. Left to the builder

- Module layout inside `src/ui/security.js` (or a new `src/ui/security-incidents.js` if that file grows too large) and the exact CSS, within the existing `sec-*` patterns and Obsidian Glass tokens.
- Exact schemas, confirmed from the engine's code.
- Wording of close reasons and way keys in plain words, within the design-system's content rules (sentence case, no exclamation marks, fixed state words).
