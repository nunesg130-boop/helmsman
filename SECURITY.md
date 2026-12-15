# Security policy

Helmsman stores encrypted credentials and can reach operator-approved private
services. Treat security reports as sensitive even when they use test data.

## Supported release

Only the newest published Helmsman release receives security fixes. Upgrade by
pinning the next published image or manifest digest after backing up the data
volume.

## Reporting a vulnerability

Submit reports through [GitHub private vulnerability reporting](https://github.com/nunesg130-boop/helmsman/security/advisories/new).
Do not open a public issue with vulnerability or exploit details. If private
reporting is temporarily unavailable, open a sanitized issue that asks the
maintainer to establish a private contact channel and include no technical
details.

Include the affected version, deployment topology, reproducible steps using
sanitized data, impact, and any proposed mitigation. Never attach a real
Helmsman data volume or `.env` file.

The maintainer will acknowledge a complete report when practical, investigate
it privately, and coordinate disclosure after a fix or mitigation is ready.
Because this is a volunteer project, no fixed response or resolution time is
guaranteed.

## Public reports and diagnostics

Public issues and pull requests must use synthetic hostnames and RFC 5737 or
RFC 3849 documentation addresses. Remove credentials, cookies, setup tokens,
access keys, certificate material, internal DNS names, public IP addresses,
real media titles, usernames, file paths, container labels, and raw API
responses. Prefer the smallest reproducible test fixture over screenshots or
logs from a live installation.

## Logging and Loki data

The built-in operational journal writes private JSONL segments under
`/data/logs`. It uses an allowlisted event schema and excludes credentials,
cookies, authorization headers, request bodies, upstream response bodies, raw
LogQL, and Loki result lines. Its default retention boundaries are 14 days and
50 MiB total. Since v1.13.0 entries may also carry free text (an error
message and trimmed stack, or a short description) and a request path without
its query string; this text is scrubbed of anything resembling a key,
password, token or credential in a link before it is stored. Debug logging,
off by default and limited to at most 24 hours at a time, adds each health
check and each request route to a connected service. The in-memory server
output shown under Logs is scrubbed the same way. Sanitization reduces exposure
but does not make the journal public: timestamps, service names, request
paths, bounded identifiers, action names, error messages and safe failure
codes can still reveal deployment details. Protect these files and
their backups, and sanitize copied entries before reporting an issue.

The journal is an operational history, not a forensic or per-user audit trail.
Helmsman has one enrolled Jellyfin owner and does not attribute an action to a
separate Helmsman account. The container's standard-output stream is separate
from the journal and can include the one-time setup token while the instance is
unclaimed; protect Docker logs accordingly.

Loki query results are transient and are not copied into `/data/logs`, but
they originate in other applications and can contain secrets, internal paths,
hostnames, media names, or personal data despite Helmsman's bounded response
normalization and secret-pattern redaction. Restrict access to the authenticated
**Logs** workspace and review results before copying, exporting, or sharing
screenshots. Grafana is optional and has its own access-control and data-handling
boundary when deployed.

## Security engine connection

Helmsman can read a helmsman-security engine, and with an optional patch key
it can ask the engine to patch. Everything is owner only:

- every request is a fixed GET route (health, plan, one plan item, holds,
  posture, machines, issues, unknowns, public routes, container images and a
  filtered vulnerability list) with bounded inputs and bounded responses;
- the engine must use HTTPS with a pinned SHA-256 certificate fingerprint, and
  Helmsman authenticates with the engine's read-only bearer token, which is
  stored encrypted, write-only and bound to the engine's exact address;
- reads never change anything. The only writes are five fixed patch actions
  (preview, patch now with the previewed list's hash, cancel a preview,
  emergency stop on, and following one job), sent with a separate patch key
  that is stored encrypted, write-only and bound to the engine's address like
  the token. The key is dropped if the address or pin changes. Stop off,
  snapshots, settings and the apt check stay on the engine's admin page, and
  the engine refuses them from this key. There is no generic proxy; the browser
  cannot choose an engine path or send any other field;
- every patch action needs a signed-in session with CSRF proof, and the
  engine pings Discord and records it as from Helmsman;
- every `/api/v2/security/*` route requires the signed-in owner. Helmsman has
  one owner today; the code marks the check that must become an owner-role
  check if viewer accounts are ever added;
- Helmy's `security_status` tool reads the same plan, offers no actions, and
  treats the engine's text as untrusted data. Helmy never gets the patch key
  or any patch tool, and sees patching only as counts and states;
- a done-mark is stored in Helmsman only, is never presented as a fix, and is
  confirmed or contradicted only by the engine's own later scans.

The plan lists vulnerabilities, hostnames and services on your network.
Restrict access to Helmsman and review screenshots before sharing them.

## Launchpad

`launchpad.yaml` in the data volume holds the Launchpad layout. It contains
addresses, text and layout only, never credentials, and anyone who can read
the data volume can read it. Helmsman never requests the addresses on tiles;
the browser opens them. Three things widen what the browser may load, each
only as far as the owner's own configuration:

- **Embed tiles** add their origins to the shell's `frame-src`. With no embed
  tiles, nothing may be framed. Embedded pages are sandboxed and get no
  referrer.
- **Icons** named `dashboard-icons:<name>` or `mdi:<name>` are fetched by the
  Helmsman server from one fixed host, `cdn.jsdelivr.net`, never from a
  user-supplied address. They are checked by content, capped at 512 KB,
  cached in `/data/icons`, and served same-origin. Uploaded icons follow the
  same rules. SVGs are served with a sandboxing CSP and shown only through
  `<img>`, so script inside them never runs.
- **Custom CSS** is served as a generated same-origin stylesheet. `@import`,
  `image-set()` and any `url()` that points off-site are removed, so a
  stylesheet cannot load remote content or leak data through requests.

## Deployment boundary

Keep the published container port private or restricted to a trusted HTTPS
edge, protect the data volume and backups, use dedicated least-privilege
upstream credentials scoped only to visible resources and the actions you want
Helmsman to perform, and never mount the Docker socket. Authentik or another identity-aware proxy
protects browser entry only; it does not replace the credentials Helmsman uses
for upstream services.

Monitoring and probes use fixed read-only GET routes. Loki access is limited
to fixed readiness/metadata/label checks and bounded `query_range` reads; there
is no push, delete, administrative, configuration, ruler, live-tail, or general
Loki proxy route. The only writes are
Helmsman-confirmed Portainer container start/restart/graceful-stop, Proxmox
QEMU/LXC start/reboot/graceful-shutdown, Seerr failed-request retry, a selected
standard-season request for one exact current series through Seerr, and targeted
Radarr/Sonarr search actions for one exact current record, plus one fixed
blocked-queue recovery for an exact current errored Sonarr/Radarr queue item.
That recovery's danger confirmation states that it removes the download and
its data from the client, blocklists the release, and permits normal replacement
handling under the Arr service's settings. For a stalled queue item the agent
may instead remove the download without blocklisting it and send one fixed
search for the same movie or episode (two fixed requests); it does this only
for an item that is currently stalled or errored, when the owner has turned on
automatic download clean-up. Each action revalidates its selected
record after approval and sends a fixed method, path, query, and request-body
template. The browser cannot provide an arbitrary upstream path or body.
Helmsman exposes no general upstream or Docker API proxy, SSH, shell, console,
host mount, or generic delete/remove, force-stop, reset, kill, or bulk action.

Loki supports unauthenticated access, HTTP Basic authentication, or bearer authentication,
plus an optional `X-Scope-OrgID` tenant header. Basic and bearer secrets are
destination-bound encrypted credentials and are sent only over HTTPS. HTTPS
requires system certificate validation or an explicitly reviewed pinned
SHA-256 leaf fingerprint; there is no ignore-certificate-errors mode. Plain
HTTP is allowed only without authentication and only to a destination accepted
by Helmsman's private-network policy. Public HTTP is always rejected, and
public HTTPS still requires the deployment's explicit public-HTTPS opt-in.

Browser access belongs to one exact enabled Jellyfin administrator. Enrollment
and login ask only for that account's username and password; Helmsman obtains
the stable Jellyfin server and user IDs itself and never requests or displays
them. Submit the password only to Helmsman's sign-in form. Never place it in
`.env`, Compose YAML, a URL, browser storage, issue text, or application logs.
Helmsman forwards the one-time exchange to the configured Jellyfin URL. Prefer
Jellyfin HTTPS; private HTTP is supported for homelabs only when every host and
network segment between the container and Jellyfin is trusted, because that
hop does not encrypt the submitted password.

Helmsman discards the password immediately, encrypts the Jellyfin access token
server-side for that browser session, and returns only an origin-bound,
30-day, HttpOnly, `SameSite=Strict` session cookie. Browser mutations also need
the matching per-session CSRF value. The Jellyfin monitoring connector has its
own destination-bound credential and is never substituted for an owner's login
token. The token ciphertext is authenticated against the browser-cookie
verifier, immutable session claims, and exact Jellyfin URL, target revision,
approved address pins, and network policy. The owner binding and
authorization-critical session index carry a master-key-derived integrity
seal, so offline edits fail closed. A changed boundary revokes every browser
session locally before decryption or outbound use and requires sign-in again.
Public status reveals only that an owner is configured, never the enrolled username.
New logins fail while Jellyfin is unreachable; bounded read-only grace
may apply to a recently validated session, but writes require fresh identity
validation and fail closed. A disabled, demoted, revoked, or mismatched owner
loses the local session.

The integrity seal is tamper-evident, not a hardware-backed monotonic counter.
Replaying an older complete, valid data backup can therefore roll authorization
state back to that backup. Protect backup history like the live volume, and run
`reset-access --confirm` after an intentional restore if the enrolled owner or
browser access changed after the restored snapshot was taken.

Authentik or another identity-aware proxy remains the external MFA boundary;
Jellyfin password authentication does not perform an Authentik challenge. The
only offline break-glass command is `reset-access --confirm`, which revokes all
Helmsman browser sessions, destroys the locally encrypted browser-token copies,
and removes the owner binding while preserving registered services, network
policy, and encrypted monitoring credentials. The stopped broker cannot send
Jellyfin logout requests during this offline reset, so an operator who suspects
a token was copied must also invalidate that upstream session in Jellyfin. The
command never creates or prints a reusable browser key. A v1.0.0-beta.2 access key is accepted
only long enough to enroll the Jellyfin owner and is permanently removed when
that enrollment succeeds.
