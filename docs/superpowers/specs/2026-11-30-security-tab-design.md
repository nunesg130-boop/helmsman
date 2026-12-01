# Helmsman Security tab: design

Date: 2026-11-30. Status: draft for owner review.
Repos: `helmsman-security` (engine) and `helmsman` (dashboard). Builds on the phase 1 design (`2026-11-12-security-phase1-design.md` §4.7–4.8) and phase 2 (`2026-11-15-security-phase2-design.md`).

## 1. Intent

The owner opens the Security tab, usually on their phone through the public Helmsman URL, and gets two answers:

1. **What is my security posture right now?**
2. **What can I do to improve it, from most urgent to least?** Each step says whether it's quick, takes work, or can't be solved yet.

A second tab, **In Depth**, holds everything behind those answers. It should be granular, but every view has to be useful to act on, not a raw dump.

Later, and not in this build:
- Helmy updates Docker images, VMs and LXCs.
- Everything configured so far (engine config, exposure declarations, exclusions, holds, YAML) becomes editable from Helmsman.

This design has to leave room for both without building either.

## 2. Goals, non-goals, anti-goals

**Goals**
- One ranked to-do list ("Do next"), one line per fix, built by the engine.
  - It covers vulnerability fixes (host packages, container images) and phase 1 checks: backups, end-of-life, disks, clock, pending reboot, Windows updates, agent connectivity, coverage, exposure.
- Each fix is labelled with its effort: **Quick**, **Takes work** or **Waiting on a fix**.
- The owner can mark a fix done.
  - A later scan confirms it or contradicts it.
  - If no scan confirms it within 2 days, the mark lapses.
- The posture is shown honestly. While it's incomplete, the page says why instead of showing a number.
- The tab is owner only.
- Push alerts go through Home Assistant when something new and urgent appears.
- Helmy can read posture and the to-do list to answer questions. He gets no new actions.

**Non-goals (this build)**
- Helmy performing updates.
- Editing engine config or declarations from Helmsman.
- Accepting risks or excluding checks from Helmsman. That stays in the engine's LAN admin page until GUI editing is designed.

**Anti-goals: failure even if it works**
- Anything shown as fixed, safe or current that the engine hasn't confirmed. The never-guess rule holds in the UI too:
  - unknown stays unknown;
  - stale data is labelled stale;
  - a "done" mark never counts as fixed.
- Helmsman gaining any write path into the engine, or any new privilege on the machines.
- A list too long to act on, like the first 1,750-line report.
- The Security tab visible to anyone but the owner.

## 3. Constraints

- The engine API stays GET-only, behind the read-only bearer token, over HTTPS on the LAN with a pinned certificate. Helmsman connects directly. The engine is never exposed publicly.
- Helmsman's connector rules (`docs/ADDING-A-CONNECTOR.md`):
  - fixed routes and size caps;
  - redaction and destination validation;
  - token stored write-only and encrypted;
  - no generic proxy.
- Engine: Node 24, no npm dependencies, node:sqlite, tests first.
- Helmsman:
  - existing UI components and all three themes (Default, Glass Dark, Glass Light);
  - `npm test` and `npm run check:visual` must pass;
  - a demo fake is required.
- Helmsman has a single enrolled owner today (Jellyfin owner identity). "Owner only" is therefore true today. It must stay true when viewer accounts arrive (Launchpad roadmap), so the Security workspace and its API routes check for the owner explicitly, not just for "signed in".

## 4. Approaches considered

1. **The engine builds the to-do list; Helmsman displays it.** *(Chosen by the owner.)*
   - One source of truth: `hs-report`, the tab and Helmy always agree, and other users of the engine get the same list.
   - Costs two PRs.
   - Helmsman stores the owner's "done" marks itself, so the engine stays read-only from Helmsman.
2. **Helmsman builds the list from raw findings.** Rejected:
   - it pages thousands of findings per load;
   - the logic would be duplicated in two places and could drift apart.
3. **Embed the engine's own page.** Rejected:
   - it would bypass the themes;
   - it would need the engine reachable publicly.

## 5. Design

### 5.1 Engine: the fix plan

A new module turns current findings and check results into **plan items**. It extends `src/vuln/group.mjs`, which already groups findings by fix for `hs-report`. Each item is one action on one target:

| Kind | Target | Action text | Built from |
|---|---|---|---|
| `host-packages` | machine | "update system packages" (+ "then reboot" if a kernel package is among them) | Wazuh findings for the machine |
| `image-pull` | machine + container | "pull the image again" | grype findings, image follows a floating tag |
| `image-version` | machine + container | "raise the pinned version" | grype findings, image pinned to a version |
| `check` | machine (or global) | the check's own remedy text | phase 1/2B/2C check issues |

**Effort label** (builder implements; the rules below are the owner-facing behaviour):
- **Quick**: `host-packages`, `image-pull`, and the checks `pending_reboot` and `clock_drift`.
- **Takes work**:
  - `image-version`;
  - backups, end-of-life, disk health and Windows failed updates;
  - agent missing or disconnected;
  - coverage gaps;
  - exposure (a route that should be private, or a missing login gate).
- **Waiting on a fix**: findings with `no-fix-exists`.
  - These are split out of their fix item into a separate "Waiting" group per target, so a pull or upgrade item never claims to clear them.
  - Findings with an **unknown** fix state stay in the fix item, counted and labelled "fix status unknown". They are never treated as waiting or as fixable.

**Floating vs pinned tag.** The engine reads the tag from the container's image reference:
- **Floating**: no tag, `latest`, or a major-only tag (`17`, `8`, `16-alpine`).
- **Pinned**: a tag naming a full version (`3.0.5`, `2026.5.6`, `1.30.6-alpine`).
- **Anything else** (a tag it can't classify): "Takes work", with "can't tell whether this tag updates itself".

**Urgency rules v3 (revised after research, `Security urgency and noise design` report).** Severity alone no longer makes anything urgent. Severity barely predicts real attacks, and the old rule "internet-facing, high or critical, fix available" flagged about 2,271 findings. The engine's urgency rule (`src/vuln/urgency.mjs`) changes to:
- **Exploited:** on CISA's KEV list.
- **Likely exploited:** EPSS ≥ 0.10 to enter, and it leaves only below 0.05, so daily wobble doesn't flap. The engine records which EPSS model version produced each score.
- **Unknown attack likelihood:** no EPSS score, or the KEV/EPSS lists are stale. Shown as "attack likelihood unknown", never as low.

**Ranking, most urgent first:**
1. **Fix now** (push alerts):
   - an exploited flaw on anything the internet can reach;
   - a likely-exploited flaw on a public service with no login;
   - a site meant to be private that the internet can reach.
2. **This week**:
   - an exploited flaw on a home-network-only machine (a foothold there reaches the rest);
   - severity-only (high/critical) flaws on a public service with no login, as one line per service: "add a login or update";
   - anything "possibly urgent" because attack likelihood or exposure is unknown;
   - failing disks, failed or missing backups, agents not reporting;
   - public sites without a login (`exposure_public_ungated`);
   - machines with no current scan.
3. **Routine updates**: everything else with a fix. This tier is collapsed on the Overview into a single row with counts.
4. **Waiting on a fix**: no fix published.
   - Exception: an exploited flaw with no patch on a public service stays in tier 1, with the action "put a login in front or turn the route off".

Within a tier: number of actively exploited flaws, then Quick before Takes work, then number of findings, then name.

**Item fields:**
- a stable `id`: a hash of kind, target and action, so the same fix keeps its id between runs;
- `kind`, `effort`, `tier`, `target` (asset key, name, container, image ref);
- action text and a short "why" line;
- counts: findings, flaws, packages, KEV, KEV unknown, fix unknown;
- the KEV CVE list;
- `evidenceAt`: when this **target was last actually re-examined**, not when the engine last collected. That's the agent's vulnerability scan time for host packages, the image's `scannedAt` for images, and the check evidence's `collectedAt` for checks. A 15-minute collection of unchanged data doesn't count. Helmsman needs this to know whether a real scan has happened since the owner marked it done. *(Builder-check ruling.)*

**Stable ids.** The id hashes kind and target only, not the action text, so an item that gains "then reboot" keeps its id.

**Nothing disappears unverified.**
- When a container's image changes (for example after a pull) and the new image hasn't been scanned yet, the plan keeps an entry for that container: "updated, waiting for its scan". The item doesn't vanish.
- When a check's evidence goes stale and it turns `unknown`, its item stays, marked "can't confirm, data out of date".

An item leaves the plan only when a newer real examination of its target no longer finds the problem. *(Builder-check ruling.)*

**Coverage.** Machines with no current vulnerability scan (the reason posture is incomplete) become one item per machine, "get this machine scanned", Takes work, tier 2. Other unknowns go to In Depth → Unknowns, not the to-do list. *(Builder-check ruling.)*

**Public sites without a login (owner's choice).**
- A new check, `exposure_public_ungated`, flags every internet-reachable route whose login gate is `none`, meaning no Authentik and no Cloudflare Access. Each becomes a "Takes work" item in tier 2.
- Routes that are public on purpose (the business site, Jellyfin with its own login) are excluded once, with a reason, as "public on purpose". That's in the engine admin page now and in Helmsman later. Excluded routes stay listed as excluded on In Depth.
- A gate the engine can't verify stays `unknown` and goes to In Depth → Unknowns, not this check.

**Remedy text** for each check is written in the engine, one short line per check id (e.g. `pending_reboot` → "reboot it").

**Posture block:** the existing `/posture` result (scored or incomplete with reasons), plus counts per tier and effort.

**Before building the tab:** `hs-report` gains a one-off comparison printing tier counts under the old rules (v2) and the new (v3) side by side on the live data, so the effect is checked on real findings.

**New GET endpoints** (token-protected, size-capped):
- `GET /api/v1/plan`: posture block, ranked items, a waiting group, and freshness of each source. Items carry counts, not findings, so the response stays small.
- `GET /api/v1/plan/{id}`: one item's findings, paged. Returns 404 when the item no longer exists.
- `GET /api/v1/holds`: the owner's exclusions, accepted risks and EOL holds, with reasons and expiry. Read-only.

Existing endpoints feed In Depth: `/assets`, `/assets/{id}`, `/issues`, `/unknowns`, `/vulnerabilities`, `/exposure`, `/images`.

`hs-report` gains the same ranking and effort labels, so terminal and tab agree.

### 5.2 Helmsman: connector

- A new infrastructure service type, `security`: a single instance, address plus pinned certificate SHA-256 plus read-only token. It is defined like the Loki connector.
- Fixed GET routes only: the engine paths above, with query parameters validated against fixed sets.
- Health shows in Infrastructure → Connectors like the others. It is unhealthy when the engine's data is stale, even if the engine answers.

### 5.3 Helmsman: Security workspace (owner only)

A fourth top-level workspace beside System, Media and Infrastructure, with two pages.

**Overview**
```
SECURITY                                       engine data 4 min ago
2 to fix now · 5 this week · 14 routine updates
Posture: incomplete. 11 of 33 machines not yet scanned

DO NEXT
 ● caddy: update system packages        QUICK · 1 exploited
 ● Jelly-Arr: update packages + reboot  QUICK · 6 exploited
 ● sonarr: pull the image again         QUICK · 2 exploited
 ● authentik: raise the pinned version  WORK  · 1 exploited
 …
DONE, WAITING FOR A SCAN (2)           ›
WAITING ON A FIX (12)                  ›
```
- Tapping an item opens its detail:
  - why it's on the list;
  - its KEV CVEs;
  - its findings, paged from `/plan/{id}`;
  - the "Mark done" button.
- The headline is the count line, not a score. Each item's reason uses plain words: "attackers are using this", "likely to be attacked", "no login", "reachable from the internet".
- **Since last week:** a row listing new, fixed and escalated items.
- **Hidden, but counted:** a line showing how many findings sit in Routine updates and Waiting on a fix, and how many are excluded or accepted. Nothing disappears silently. Holds expiring within 7 days are shown.
- If the engine is unreachable or its data is stale, a banner says so with the time of the last good data, and items show as possibly out of date. Cached data is never presented as current.

**In Depth**, with sections:
1. **Machines.** Each machine's posture: its plan items, check results, vulnerability counts, coverage. Tapping a machine shows its findings, filterable by severity, KEV, fix state and container.
2. **Public routes.** Every route with its exposure, entry paths, login gate and the machine behind it, plus route problems.
3. **Container images.** Every running container: image, scan status, counts, failures with reason.
4. **Unknowns.** Everything the engine couldn't determine, with the reason.
5. **Exclusions and accepted risks.** From `/holds`. Read-only, with a note that they're edited in the engine admin page for now.

Every list is filterable and sorted by urgency first. Unknown values display as "unknown", never as zero.

### 5.4 Helmsman: "done" marks

Marks are stored in Helmsman's own state, keyed by plan item id. Each mark records the time it was made and the item's `evidenceAt` at that moment.

| Situation | Shown as |
|---|---|
| Marked, no newer scan yet | "Done, waiting for a scan to confirm". Still counted in posture. |
| Item gone from the plan (only happens after a real re-examination, §5.1) | Mark removed. Briefly listed as "confirmed fixed". |
| Item still present and its `evidenceAt` is newer than the mark | Back in the list with "still present after you marked it done" |
| `image-pull` item: the container now runs a newer image, but its scan still finds the flaw | "Updated; waiting on the image maker", not "still present". You did your part, the upstream image doesn't have the fix yet. |
| 2 days pass with no newer scan | Mark lapses. Back to normal with "no scan confirmed this". |
| Never marked | The item leaves the list when a scan no longer finds it |

Marks never reach the engine and never change posture.

### 5.5 Alerts

- Helmsman polls `/plan` on a fixed interval.
- When an item it hasn't seen before appears in **tier 1**, **or an existing item moves up into tier 1** (for example, CISA adds an old flaw to KEV), it sends one push through the existing Home Assistant notify settings (agent configuration `notify`). The push names the target, the action and the KEV CVEs.
- **First poll after setup:** Helmsman records what's already there and sends nothing. Only genuinely new items alert.
- **Repeats:** once per appearance. An item that leaves the plan and later returns alerts again.
- **Budget:** security pushes have their own limit, separate from the agent's existing notifications, so neither crowds out the other.
- If the engine's own cycle hasn't completed within its staleness window (45 minutes), or the engine can't be reached, one push says so ("Security engine not reporting since 14:02"). One more push is sent when it recovers. *(Builder-check rulings.)*
- With no notify configured, nothing is sent, and the Security page says alerts are off.

### 5.6 Helmy

New read-only tool `security_status`: posture plus the top plan items, with ids, effort and why. It can fetch one item's detail. There are no actions; `propose_action` gains nothing.

Each plan item carries a machine-readable action (`kind`, target). That's so a later remediation feature can map items to actions without re-deriving them. Nothing in this build acts on it.

### 5.7 Demo and tests

- Helmsman demo: a fake engine in `scripts/demo.mjs`, serving a plan with every tier and effort, a stale state, unknowns and holds.
- Engine tests:
  - plan building: grouping, effort rules, the tag classification table, ranking, the waiting split, stable ids;
  - `evidenceAt`;
  - endpoint size caps.
- Helmsman tests:
  - connector routes (rejection outside the allowlist);
  - owner-only access;
  - mark state transitions, including lapse at 2 days;
  - alert de-duplication;
  - staleness banner;
  - visual check across three themes.

## 6. Delivery

Two PRs, engine first:
1. **Engine**: plan module, `/plan`, `/plan/{id}`, `/holds`, and `hs-report` ranking.
2. **Helmsman**: connector, Security workspace (Overview + In Depth), done marks, alerts, Helmy tool, demo. New minor version.

Rollout: create a Helmsman connection with the engine address, certificate fingerprint (printed in the engine's start-up log) and API token.

## 7. Left to the builder

- Module layout.
- Polling interval (respecting the engine's 15-minute cycle).
- Page sizes and caps.
- The exact hash for item ids.
- Component choice and table layout within existing Helmsman components.
- Copy wording, within the meanings above.
- How In Depth filters are presented on a phone.
- Fixture formats.
