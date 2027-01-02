# Changelog

## 1.6.0 (2027-01-01)

### Added

- **Limits per person.** A `people` section in `tool_policy.json` turns the SSH rules or the
  rate limit off for one person (`"people": { "alice": { "sshRules": "off", "rateLimit": "off" } }`;
  `static` means the shared key). Anyone not listed keeps every limit. With the SSH rules off,
  that person's AI can reboot servers and change login keys on the SSH hosts they may use; the
  protection of the gateway's own files, `read-command`'s read-only check and each host's own
  role, sudo, approval and denylist settings stay. Calls that used an exemption are logged with
  `limitsOff`. The trifecta check can already be turned off for one person with an identity-only
  `trifecta.allow` rule; `static` there now means the shared key only.
- **Every change to `tool_policy.json` is logged**, as `tool-policy` audit lines: who (an admin,
  or a hand edit found within a few seconds) and what changed.

### Changed

- **A broken `tool_policy.json` no longer stops everyone.** The gateway keeps using the last good
  version, and the admin page shows a red banner until the file is fixed; its button opens the
  editor with the file's text. Only a file that is broken when the gateway starts still blocks
  every tool. A missing file still means no policy.
- **Deleting an account also removes its exemptions** (`people`, `trifecta.allow`), so a new
  account given the same name starts with every limit on. An account cannot be named `static`.

## 1.5.1 (2026-12-30)

Fixes to 1.5.0's file transfers, found in an outside review.

### Fixed

- **A new user no longer gets the files of a deleted user with the same name.** The transfer
  folder went by the user's name alone, so an account deleted and made again within 24 hours
  of a transfer could read the old one's files. Each account now has a folder of its own, and
  deleting a user on the Users tab removes their files and open links. Files that are in the
  folder during the upgrade can't be reached afterwards and are removed after 24 hours.
- **Upload links and the SSH file tools accept the same file names.** A link took some
  names with invisible characters that `sftp-upload-file` then refused, and refused names
  with joined emoji that it takes.
- **The 256 MiB limit holds for every host**, also when a host's own ssh-mcp config sets a
  higher `transferMaxBytes`.
- **Only file uploads may take up to an hour to arrive.** 1.5.0 allowed that for every
  request; the others are back to 5 minutes.

## 1.5.0 (2026-12-30)

### Added

- **Commands with more than one line, where the admin allows it.** A switch on the SSH
  rules tab ("Allow commands with more than one line", `"ssh": { "multiLineCommands": true }`
  in `tool_policy.json`, off by default) lets `run-command`, `destructive-command` and
  `privileged-command` on bundled hosts take a script of several lines. The SSH rules check
  every line. `read-command` and sessions stay single-line. New admin endpoints
  `GET|POST /admin/ssh-settings`.
- **`sftp-upload-file` and `sftp-download-file` work.** The gateway makes a private
  transfer folder (`PATCHBAY_TRANSFER_DIR`, default `/var/lib/patchbay/transfer`) with a
  folder per caller, and `localPath` is a file name in it. 256 MiB a file, 2 GiB a caller,
  files kept 24 hours. Not on a Windows gateway.
- **One-time links to the transfer folder.** A new tool, `patchbay__transfer_link`, gives
  a link and a `curl` command to upload a file from the AI's computer, or download one to
  it. A link works once, for 10 minutes. See [ssh-rules.md](docs/ssh-rules.md#moving-files).

### Changed

- **Five tools on every bundled SSH host need approval in the Review tab once**, because
  their descriptions changed: `run-command`, `destructive-command` and `privileged-command`
  (several lines, where the admin allows it), `sftp-upload-file` and `sftp-download-file`
  (what `localPath` is). They are held back until then.
- A request to the gateway may take up to an hour to arrive, instead of Node's 5 minutes, so
  a large upload over a slow line is not cut off. One that sends nothing for a minute is.
- A here-document fed to a shell on bundled hosts is checked by the SSH rules like a
  command of its own.

## 1.4.0 (2026-12-27)

### Added

- **SSH rules: choose which commands are refused on your SSH hosts.** A new **SSH rules**
  tab sets the never-allowed commands for all hosts, a group or one host, and takes rules
  of your own: a pattern, or a folder to protect. An AI can change rules only while an
  admin has unlocked it and the tool policy names the tool. The gateway's own files are
  protected on the host you mark as its machine. An optional 3D map shows the layers and
  lights up a host when a command is refused. See [ssh-rules.md](docs/ssh-rules.md).
- **ssh-mcp is bundled** (2.35.0 with Patchbay's changes). New SSH hosts use it, and
  **Switch to bundled** in the Servers tab moves an existing one over. Its tools differ from
  older copies, so they need approval in the Review tab, and a flag it does not know stops it
  from starting. Hosts on another copy keep working but don't follow the SSH rules. Old hosts can be reached with
  `--legacy-algorithms`, per host, without the patch script.
- **Backend plugins in the Add Server wizard.** A backend installed on the gateway host
  can ship a `patchbay-plugin.json` manifest (id, title, command, arguments with
  `{field}` placeholders, environment, and the fields to ask for). Every installed
  plugin appears as a choice of its own in the wizard, with a form built from its
  fields; password fields are masked in the review step. The gateway scans
  `PATCHBAY_PLUGINS_DIR` (default `/opt/patchbay-backends`) and a bad manifest is
  skipped with a warning. New admin endpoint `GET /admin/plugins`. See
  [plugins.md](docs/plugins.md).
- **Add Server wizard: Custom command.** A fifth type for a backend installed on the
  gateway and started by a plain command (a script, a binary, a locally installed
  package), which the wizard had no path for. It takes the command, arguments (one per
  line, so an argument with spaces stays one argument), environment as `KEY=value`
  lines and an optional install directory, and writes a stdio entry. The review step
  now shows environment values and bearer tokens as `********` for every type; the
  saved entry keeps the real values.

### Fixed

- **The Windows client installer changes the config Claude Desktop reads.** Versions
  from the Microsoft Store can keep their data outside `%APPDATA%\Claude`; the installer
  reported success there and changed a file the app doesn't read. It now finds the right
  folder, updates any other config in use too, and names each file it changed. Accented
  and other non-ASCII text in the config is no longer garbled, a second run keeps the
  first backup, and if one config can't be read, none are changed. After upgrading, run
  `installer-base/build-base.sh` on the gateway again, or its bundles keep the old script.
- **`npm run build` and `npm ci` work without `node-pty`.** On a machine that can't compile
  this optional module the build stopped with TS2307, although only the admin terminal needs it.
- **The admin page stops reconnecting once your session has ended.** It asked again every
  minute for as long as the tab was open. It now tries again when you come back to the page,
  and keeps what you typed.

### Security

- **`cross-spawn` 7.0.6 to 7.1.2, `hono` 4.13.23 to 4.13.28.** `cross-spawn` starts the
  gateway's stdio backends, and older versions allowed command injection on Windows
  (GHSA-ghv9-86vm-4v8m, GHSA-m6qr-m48x-3xhh, GHSA-w3gc-668g-rf8f).

## 1.3.1 (2026-12-18)

### Added

- **The backend tool-call timeout is configurable, and says what happened.**
  Every `tools/call` used to be cut at the SDK's fixed 60 s with a bare
  "Request timed out", even on ssh-mcp backends started with
  `--timeout=600000`, while the command kept running on the host. Now the
  limit is `callTimeoutMs` on the backend (also in the Servers tab, in
  seconds), else an ssh-mcp backend's own `--timeout` plus 5 s, else
  `proxy.toolCallTimeoutMs`, else 60 s. Progress reported by the backend
  restarts the wait, up to `proxy.toolCallMaxTotalMs` (default 1 h). When the
  gateway gives up it cancels the request and tells the client, in error
  `-32001`, that it timed out after N s and that the command may still be
  running on the backend; the audit line carries the same message and a
  `timedOut` object. Such a call is no longer retried, and changing a
  timeout does not reconnect the backend. Values outside 1 s to 1 h are
  refused by the admin UI and ignored (with a warning) in the file. See
  docs/configuration.md, "Backend tool-call timeout".

### Changed

- **The Add Server wizard's Back / Next / Finish buttons are at the top**,
  above the step, with the wizard's error line under them, so a long step no
  longer has to be scrolled to move on.

## 1.3.0 (2026-12-08)

### Added

- **The audit log says why a backend call failed.** When a backend returns a
  result flagged `isError` (ssh-mcp's refused commands, failed commands), the
  audit line now carries `errorText`: the backend's message, cut to 300
  characters, with likely secrets masked. Before, such a failure was recorded
  only as `"backend returned isError"` and the reason was lost, because
  neither the audit log nor the console log kept result content. Turn it off
  with `MCP_AUDIT_ERROR_TEXT=false`. See docs/configuration.md, "Audit log".

- **MCP 2026-07-28 clients are served, statelessly, next to 2025-era ones.**
  The gateway now runs on the MCP TypeScript SDK 2.4 in dual-era mode. A client
  that negotiates the 2026-07-28 protocol (SDK 2.x clients in `auto` or pinned
  mode, `mcp-remote --protocol auto`, Claude Code's probing HTTP entries) gets
  it on `/mcp`: no session, the caller resolved from the credential on every
  request, `server/discover`, `subscriptions/listen` for tool-list changes,
  `cacheScope: "private"` on every list. 2025-era clients (`initialize`,
  `Mcp-Session-Id`) and `/sse` keep today's session path unchanged.
  Authorization, tool pins, collapse, audit and rate limits are the same code
  on both paths. Differences on the 2026 path:
  - Lazy backends are reached only through `search_tools`, `describe_tool`,
    `call_read` and `call_write`; there is no session to activate into, so no
    `<backend>__activate` tool is listed.
  - The lethal trifecta is tracked **per user** with a sliding idle window
    (default 30 minutes; settable in the admin UI or as
    `trifecta.modern.idleMinutes` in `tool_policy.json`), in enforce mode by
    default. New admin endpoints show and reset a user's state (audited:
    `trifecta-reset`). Anonymous callers (authentication off) are not checked
    on this path. See TRIFECTA.md.
  - Rate limits key anonymous callers by client IP.
  - `GET`/`DELETE /mcp` from a 2026-07-28 client answer 405.
- **Backends are asked which protocol they speak.** The gateway probes each
  backend (`server/discover`, falling back to `initialize`) and talks
  2026-07-28 to those that support it; SDK 1.x backends such as ssh-mcp stay
  2025-era. The verdict is cached per backend. `"protocol": "legacy"` on a
  backend in `mcp_server.json`, or `PATCHBAY_BACKEND_PROTOCOL=legacy`, skips the
  probe.
- Audit lines (tools/call, resources/prompts, rate-limit) carry `era`
  (`legacy` or `modern`).

### Known limits

- A 2026-07-28 backend that asks for more input mid-call (multi-round-trip
  elicitation) gets a clear error (-32603, "the gateway does not relay
  multi-round-trip requests yet"); relaying it is follow-up work.

### Security

- **Creating the first credential now switches MCP authentication on at once.**
  A gateway started with no `ALLOWED_TOKENS`, `ALLOWED_KEYS` or users is open
  (as documented). It used to stay open after an admin created the first user
  in the admin UI, until a restart. Now `/sse` and `/mcp` refuse anonymous
  callers from that moment, and MCP sessions opened anonymously before it are
  closed. Revoking that user again does not reopen the gateway until a restart.
  Gateways started with a credential (both installers create one) were not
  affected.
- **The installer ZIP no longer writes unchecked request headers into the
  client's config.** Its gateway URL was built from `Host` and
  `X-Forwarded-Proto` as sent. Both are now validated (a plain `host[:port]`;
  `http` or `https`) and a bad value gets 400. New optional setting
  `PATCHBAY_PUBLIC_URL` fixes the URL outright (see configuration.md). Existing
  installs need no change.
- **Request bodies are parsed only after the caller is checked.** The JSON and
  form parsers used to run on every request, before authentication, so any
  caller could make the gateway parse up to 100 KB of JSON. Now `/mcp` reads
  the body only after the credential check and the HTTP rate limit, and
  `/message` only after its session id and the rate limit; an unauthenticated
  POST gets 401 with its body unread. Admin bodies are parsed only under
  `/admin`, and only for the login or a logged-in admin session.

### Behaviour changes

- **MCP request bodies up to 4 MiB** (was 100 KB, which made large tool
  arguments such as file uploads fail with 413). New optional
  `PATCHBAY_MCP_MAX_BODY_MB` (default `4`, the MCP SDK's own default) sets the
  limit for `/mcp` and `/message`, both protocol eras; the SDK handlers get the
  same value. Over the limit: HTTP 413 with a JSON-RPC error (`-32000`,
  `Payload Too Large: …`). Malformed JSON from an authenticated caller: 400
  with a JSON-RPC parse error (`-32700`) instead of Express's HTML error page.
  Both carry `"id": null`, as does a 429 from the HTTP rate limit, which now
  runs before the body (and its id) is read. Admin bodies keep the 100 KB limit.

### Fixes

- **Health probes no longer mark 2026-07-28 backends down.** That protocol
  removed `ping`, so every probe of a backend spoken to as 2026-07-28 failed and
  the backend was reconnected in a loop. Such connections are now probed with
  `tools/list`, like backends that answer `ping` with "method not found"; the
  same goes for the check after a failed call to an HTTP backend.
- The admin UI's live updates work in several tabs of one login. A second tab
  used to replace the first tab's stream, and closing either tab dropped it, so
  install-runner output could go nowhere while another tab was still open.
- The admin login throttle forgets client IPs whose window has passed even if
  they never return (swept every `ADMIN_LOGIN_WINDOW_MINUTES`), and holds at
  most 10,000 IPs. Blocking is unchanged: `ADMIN_LOGIN_MAX_ATTEMPTS` failures
  per IP per window, then 429 with `Retry-After`.
- Tool-call retries and backend probes go by the error's kind, not its wording.
  A refused or reset connection to an HTTP backend (Node reports "fetch
  failed") matched none of the old keywords, so it was neither retried nor
  probed; now a read tool is retried and the backend is probed, then marked
  down and reconnected if it does not answer. A backend's own error whose text
  happens to say "not found", "404", "timed out", "EOF" or "tls" is no longer
  taken for a lost connection: read tools are not re-run for it, HTTP backends
  are not probed after it, and the caller gets the backend's error as it is.

### Internal

- Dependencies: `@modelcontextprotocol/server`, `client`, `server-legacy` 2.4.0
  and `node` 2.1.2. `@modelcontextprotocol/sdk` 1.32.2 is now a development
  dependency only, for test fixtures and the demo scripts that play 2025-era
  backends and clients. A production install (`npm ci --omit=dev`) no longer
  includes it, so a backend script of your own that imported it from the
  gateway's `node_modules` needs its own install.
- The bundled `catalog-server` is ported to SDK 2.x and no longer imports
  `zod/v3`. Both tool definitions go out exactly as before, so tool pins do not
  change and nothing needs re-approval. It still speaks the 2025-era protocol
  (a 2026-07-28 tool listing would drop the `execution` field). Tool results,
  environment variables and the requests file are unchanged; only malformed
  requests differ (a call without a valid name or arguments object answers
  `-32602`, was `-32603`).

- `src/sse.ts` (2,160 lines) is split into `mcpTransport.ts`, `httpAuth.ts`, `httpRateLimit.ts`, `adminApi.ts`, `adminCatalog.ts`, `adminInstallRunner.ts` and `clientInstaller.ts`, with no behaviour change; `sse.ts` is now only the entry point.
- `src/mcp-proxy.ts` (2,160 lines) is split the same way: backend state into
  `backends.ts` and `toolViews.ts`, the request handlers into `toolHandlers.ts`,
  `toolCall.ts`, `lazyTools.ts`, `toolLookup.ts` and `resourcesPrompts.ts`,
  driven by one per-instance context (`instanceContext.ts`). `mcp-proxy.ts`
  keeps `createServer` and `buildServerInstance`. No behaviour change; the
  per-transport retry settings are now one lookup.
- Removed the `GET /admin` and `GET /admin/` redirects to `/admin/index.html`.
  The static handler mounted before them has always answered both (`/admin` →
  301 `/admin/`, which serves the login page), so they never ran. No behaviour
  change.
- `src/client.ts`: backends get their stdio / SSE / Streamable HTTP transport from one factory (`createTransport`) and connect through one step, for first connects and reconnects alike, so auth headers and the stdio environment can no longer drift between the two. No behaviour change.

## 1.2.1 (2026-11-30)

### Security

- **A request without credentials could stop the gateway.** One request with a
  `gzip` body followed by extra bytes ended the process with an unhandled zlib
  error, because the request body is parsed before authentication. 1.2.0 is
  affected. Fixed by `body-parser` 1.20.9
  ([GHSA-27r3-jxmh-p828](https://github.com/advisories/GHSA-27r3-jxmh-p828)).
- **MCP SDK 1.30.0 → 1.32.2** (`@modelcontextprotocol/sdk`). This clears the
  `npm audit` advisories filed against the SDK itself. The newest protocol
  version is still `2025-11-25`.
- **Other dependencies updated** (lockfile only): `proxy-addr` 2.0.8, `qs`
  6.16.2, `zod` 3.24.3 → 4.6.7, `zod-to-json-schema` 3.25.2, `hono` 4.13.23,
  `@hono/node-server` 2.1.11, `fast-uri` 3.1.9 and `ip-address` 10.7.7. The
  bundled `catalog-server` now imports `zod/v3`, so its tool definitions are the
  same as before and need no re-approval under rug-pull protection.
- **Still reported by `npm audit`:** 5 moderate entries (`glob`, `minimatch` and,
  through them, `archiver`, `archiver-utils` and `zip-stream`). Clearing them
  needs a major `archiver` upgrade, not made here. The gateway uses `archiver`
  only to build the installer ZIP for a signed-in admin, from fixed paths; it
  does not call the `glob` package or pass anyone's pattern to `minimatch`.
- **Resources, resource templates and prompts follow the tool policy.** Before,
  `resources/*` and `prompts/*` bypassed `tool_policy.json` and the audit log
  entirely: a backend hidden from a user by tool policy still had its resources
  and prompts listed and readable by that user. They are now authorized per
  backend from the same rules (a whole-backend allow such as `"*"` or
  `"web01/*"` grants them; see configuration.md), filtered from every list, and
  a read or get of a hidden one answers `-32602` like an unknown target. Every
  request writes an audit line. **Behaviour change:** a user whose rules are
  only tool-level patterns (for example a read-only role) no longer sees any
  backend's resources or prompts until given a `"<backend>/*"` allow.
- **No shared lethal-trifecta bucket.** A request without a session id used to
  share one trifecta state with every other such request. It is now keyed on the
  caller's identity, the stdio entry point gets a key of its own, and a request
  with neither fails closed.

### Behaviour changes

- **Redirects from `http` and `sse` backends** are followed only within the same
  origin (scheme, host and port), or from `http` to `https` on the default
  ports. A POST answered with 301, 302 or 303 is not followed. A backend whose
  `url` redirects elsewhere now fails to connect with `Redirect to … not
  followed`; set `url` to the final address.
- **JSON-RPC batches on `/mcp`** with more than 100 messages are refused with
  HTTP 400. The request body limit is unchanged: the gateway's own parser stops
  JSON bodies at 100 KB, below the SDK's new 4 MiB limit.

### Fixes

- `resources/read` and `prompts/get` for an unknown target return `-32602`
  instead of an internal error (`-32603`).
- `resources/templates/list` no longer echoes the request's cursor back as
  `nextCursor`, which made a paginating client loop forever. Every page of every
  backend is fetched and returned in one answer.
- The gateway no longer advertises `resources.subscribe`, which it never
  implemented.
- Backend `resources/list` and `prompts/list` are paginated (a repeated cursor
  or more than 100 pages stops with a warning). Before, only page 1 was read.
- A resource URI or prompt name served by two backends is logged and kept for
  both, instead of the later backend silently replacing the earlier one.
- Resource and prompt entries keep the backend's `name`, `title`,
  `description`, `mimeType`, `arguments` and `_meta` instead of a placeholder
  "details omitted" entry.

## 1.2.0 (2026-11-18)

### Features

- **Admin terminal sudo, chosen at install.** The admin terminal was always a
  shell as the service user. `scripts/install.sh --terminal-sudo` now decides
  what it may do as root:
  - `scoped` (the default): restart this service, and read its status and journal;
  - `full`: anything, after typing root's password;
  - `none`: no sudo at all.

  The sudo rule only works while the terminal is on. Only then does the
  installer add a drop-in that relaxes `NoNewPrivileges`. Every run reconciles
  both files with the chosen mode, the terminal setting and whether sudo is
  installed: `none`, or a box without sudo, removes both; terminal off removes
  the drop-in. See [install.md](docs/install.md#terminal-and-sudo).
- **A tighter unit sandbox.** `deploy/patchbay-gateway.service` adds:
  - `ProtectSystem=strict`, with `ReadWritePaths=/var/lib/patchbay`. The OS is read-only to the service, apart from its data and log directories;
  - `RestrictSUIDSGID`, `LockPersonality` and `RestrictRealtime`.

  A manual install that keeps its config in the code directory needs
  `ReadWritePaths=` for it (install.md).
- **First-time setup and feedback.** The README leads with the shared-endpoint
  workflow and uses a pinned source install while npm remains unpublished.
  `node scripts/demo.mjs` starts a disposable loopback demo with three simulated
  backends; `--check` verifies aggregation, collapsed routing and authentication.
  New bug/feature issue forms and contributor guidance welcome incomplete reports.
  Admin feedback links prefill only the release version in an editable GitHub
  draft, using the release version from the new `/admin/version`, which needs
  an admin login (`/admin/info` stays name and colour only).
- **Health probes.** A backend that stays connected but stops answering MCP is
  now noticed. Every backend that is up gets an MCP `ping` every 30 s (or
  `tools/list` if it does not support ping), with a 10 s timeout. After 3 failures
  in a row it is marked down and goes through the normal reconnect, backoff and
  flap path; a probe-triggered down counts as a crash. Probes are jittered, at
  most 4 run at once, they are skipped while a reconnect or reload holds the
  backend's connection lock, and a backend that is down, failed or removed is not
  probed. Settings: `MCP_BACKEND_PROBE_INTERVAL_S` (`0` = off),
  `MCP_BACKEND_PROBE_TIMEOUT_MS`, `MCP_BACKEND_PROBE_FAILURES`,
  `MCP_BACKEND_PROBE_CONCURRENCY`; `"probe": false` on a backend turns its probe
  off. See [configuration.md](docs/configuration.md#health-probes-and-readiness).
- **Required and optional backends, and `GET /readyz`.** A backend's `required`
  setting in `mcp_server.json` (default `true`, `false` for lazy backends) decides
  whether readiness waits for it. `GET /readyz` returns 200 when the first config
  load is done and every required backend is up, else 503. Without an admin
  session it gives counts only, never backend names; an admin session also gets
  the names of backends that are not up. `/healthz` is unchanged (liveness only).
  A backend whose working connection is replaced on purpose (a reload that
  changes it, an admin reconnect) is `reconnecting` until its new connection and
  tools are up: `/readyz` is 503 meanwhile if it is required, and calls get
  `-32013` "reconnecting (config reload)". That is not a crash: no flap count and
  no `down` line; the audit log has `replacing` and `replaced` lines, and a
  replacement that fails goes on as `connect-failed` with backoff.
- **Status API.** `GET /admin/server/status` adds per backend `required`, `lazy`,
  `replacing` and `probe` (`enabled`, `lastAt`, `lastOk`, `lastMs`, `lastError`,
  `consecutiveFailures`), and at the top `ready`, `initialized` and the probe
  settings. The audit log's `event: "backend"` `down` lines gain `cause`
  (`exit`, `transport`, `call`, `probe`).
- **Servers tab.** A required / optional badge per backend; the state tooltip
  shows the last probe's time, result and latency, and a planned replacement shows
  as "reconnecting (config reload)" or "(admin reconnect)". Saving the tab keeps
  `required`, `probe` and every other backend field the form doesn't edit, also
  across a rename. It also no longer adds `active`, `type`, an empty `env`, `args`
  or `installCommands`, or the default `installDirectory` to an existing entry that
  didn't have them, so an unchanged save doesn't change the config and make the
  next reload reconnect backends nobody touched. An install directory the admin
  typed is saved even when it equals the default. New entries get those defaults
  as before.
- **Tests.** `npm test` runs the test files that assert wall-clock bounds on
  their own, after the rest, so a loaded machine doesn't fail them.
- **SSH hosts added through the wizard could not upload or run destructive
  commands.** The Add Server wizard wrote a bare `ssh-mcp` without
  `--disableApproval`, so a new host started whatever ssh-mcp npm had as latest.
  Current releases ask the MCP client to confirm destructive and sudo commands and
  uploads, the gateway doesn't pass that request on, and every such call failed with
  `APPROVAL_UNAVAILABLE`. The wizard (and the Servers tab's blank SSH template) now
  write `ssh-mcp@2.19.0` with `--disableApproval`; the Servers tab marks a backend with
  approval on as a warning and says why. Existing entries are not changed: add
  `--disableApproval` (the ssh-mcp policy toggle) and a version to any that lack them.
- **Client config pins `mcp-remote`.** Copy Desktop Config, the docs and the
  installer build use `mcp-remote@0.16.0` instead of a bare `mcp-remote`. Unpinned,
  `npx` installed each new release over its cache folder at the next start, so
  clients ran whatever release npm had that day. `npx` doesn't lock that folder:
  on a Windows client two gateways starting together left it without its
  `mcp-remote` launcher, and neither started until the folder was deleted. A pin
  stops new releases from repeating that; the first install can still collide, so
  `docs/client-setup.md` now says to run `npx -y mcp-remote@0.16.0` once before
  the first start, and how to repair a broken folder. The Windows installer bundle
  doesn't use `npx` and isn't affected. Existing clients keep their config until
  they copy it again. The installer build takes `MCP_REMOTE_VERSION` (default
  `0.16.0`).

### Behaviour changes

- Probes are **on by default**. A backend that does not answer a ping within 10 s
  three times in a row is restarted where before it was left alone. Set
  `"probe": false` on a backend that should not be probed.

## 1.1.0 (2026-10-13)

### Fixes

- **Saving from an outdated admin page no longer undoes newer changes.** The
  Servers and Tools tabs and the tool policy editor save the whole file from the
  copy the page loaded, and the gateway wrote it without checking whether the file
  had changed since. A page left open could undo another admin's save or a hand
  edit, unseen: a production gateway lost a backend version pin this way. Each load
  now carries the file's revision (`X-Config-Revision`), the page sends it back,
  and a save from an older revision is refused with `409` and *Not saved: …*,
  leaving the file and the page's edits as they were. A tab saves only what it
  loaded completely: Save is off while loading and after a failed load, and is
  refused then, so an error page is never saved as an empty file (a failed Tools
  load used to let Save replace `tool_config.json` with no overrides). When loads
  overlap (a tab clicked again while loading), only the latest one may show its
  result or enable Save; an older load's late success or failure changes nothing. A refused
  save's message is no longer cleared by an older status timer. The gateway's own
  saves to one file run one at a time. Scripts that send no revision are not
  checked. See
  [configuration.md](docs/configuration.md#configmcp_serverjson-backend-servers).
- **A retry never runs a tool that changed while the call waited.** Authorization
  and tool resolution happened once, before the retry loop; a backend that changed
  a tool's definition and sent `tools/list_changed` during the retry delay had the
  tool put on hold, yet the retry still ran it. Now every dispatch, retries
  included, on direct, collapsed and lazy (`call_read`/`call_write`) calls, is
  checked again right before it is sent: the tool must still be served with the
  definition it was approved with, the caller still authorized, the backend up,
  and `call_read`'s tool still classed read. Otherwise the call is not sent and the
  client gets `-32012` (held, or `definition-changed`), `-32601`, `-32003`,
  `-32013` or `-32010`.
- **Only read tools are retried automatically.** A timeout or a lost connection
  does not prove a write did not run, and replaying it could repeat its side
  effects (upstream behaviour since 1.0). A tool not classed read (`toolClass`,
  then `readOnlyHint`; unknown counts as write) now fails once and the client gets
  the error with `data.notRetried`. The `*_TOOL_CALL_*` retry settings apply to
  read tools only. Transport recovery (reconnecting a dead backend) is unchanged.
  Audit lines gain `attempts` and, when a retry was not sent, `retryRefused`.
- **Concurrent reconnects no longer leak a backend process.** Two admin reconnects
  of one backend at once, or a reconnect racing a reload or the SSE refresh, could
  each start a backend process and keep only one. Every connection operation now
  holds a per-backend lock; a reload holds all of them. Two admin reconnects at
  once share one attempt, and a reload waits for (and is waited for by)
  reconnects in progress. See
  [configuration.md](docs/configuration.md#backend-tool-call-retries).
- **A backend removed during an admin reconnect stays removed.** If a reload
  removed a backend while its admin reconnect was still waiting (for an attempt in
  flight, or for a free reconnect slot), the reconnect recreated the backend's
  health record and, when it failed, kept retrying a backend that no longer
  existed. It now stops there and the admin gets `404`. The same applies when an
  HTTP backend's post-failure ping ends after a reload removed or replaced it.
- **Installer readiness no longer needs the admin UI.** `scripts/install.sh` polled
  `/admin/info`, so a healthy MCP-only gateway (`ENABLE_ADMIN_UI=false`, or admin disabled by
  a missing password) was reported as failed after an upgrade. It now polls the new
  unauthenticated `GET /healthz` (`{"status":"ok"}`, always mounted) at `BIND_HOST` when that
  names one address, else loopback.
- **The installer waits long enough for large installs.** The gateway listens only after its
  backends have connected one by one (about 40 s for 23), but the installer gave up after
  30 s and reported a healthy upgrade as failed. It now waits up to 180 s
  (`PATCHBAY_READY_TIMEOUT=<seconds>` to change it).
- **The readiness timeout is a real deadline.** The wait counted loop rounds, and each
  `curl` had no time limit, so a slow or hung `/healthz` could stretch it far past
  `PATCHBAY_READY_TIMEOUT`, or forever, before the failure and rollback advice was shown.
  It now ends after that many seconds of elapsed time, and each probe is bounded by
  the time left.
  `PATCHBAY_READY_TIMEOUT` is read as decimal seconds (1-9999), zero padding
  included: `08` was accepted, then failed in bash arithmetic as octal, and `010`
  meant 8 s. Anything else is refused before the installer changes anything.
- **Installer rollback restores the systemd unit too.** Upgrades save the old unit as
  `/opt/patchbay-gateway.previous.service`; the printed rollback restores the code and the unit,
  runs `daemon-reload` and restarts.
- **Installer picks stable tags only.** The default is the newest `vX.Y.Z`; prereleases such as
  `v1.1.0-rc1` need an explicit `--version`.
- **One version source.** The MCP server info and both client identities (initial connect and
  reconnect, which advertised a stale `1.0.1`) now read the version from `package.json`.

- **One `MCP error` prefix.** Gateway errors (`-32003`, `-32010`, `-32012`, `-32013`,
  `-32601`, `-32602`, rate limits) and errors forwarded from backends reached clients as
  `MCP error -32013: MCP error -32013: ...`. The prefix now appears once; codes, text and
  `data` are unchanged.
- **Admin UI: config values render as text** (stored HTML injection). An imported
  display name was put into the Servers tab as HTML, so a crafted name in a pasted
  client config ran script in the admin's session when the tab was shown. The Servers,
  Tools, Users and Mailboxes tabs now build their entries with `textContent` / `.value`;
  names, keys, descriptions, commands, args, env, URLs, install directories and
  commands, tool names and backend-supplied tool descriptions all appear literally.
- **Masking: a secret-sounding name wins over a path-looking value.**
  `PASSWORD=/x…`, `--password=/x…` and `--password /x…` were treated as file paths and
  shown in full by `GET /admin/config` and the import preview. Paths stay visible only
  under path-field names (`*_PATH`, `*_FILE`, `--key`, `--identity-file`, …). The import
  preview and the Servers tab now use one masking module (`configSecrets.ts`), so the
  preview shows harmless env values such as `LOG_LEVEL` like the Servers tab does.
  The patterns are listed in [configuration.md](docs/configuration.md#importing-from-a-client-config).
- **Empty credential arguments stay empty.** `--password ""` and `--token=` were shown
  as `(empty)`, which a save did not recognise as masked, so saving the Servers tab
  unchanged wrote the literal `(empty)` into the config. Empty values are now shown
  and saved as they are.
- **Saving the Servers tab keeps argv exactly.** Saving trimmed every argument and
  dropped empty ones, so `['--label', '  two spaces  ', '', '--mode']` became
  `['--label', 'two spaces', '--mode']`. An untouched arguments field now saves the
  original array; lists that one-per-line can't show (empty arguments, leading or
  trailing spaces, line breaks) open as a JSON array, and an **Edit as JSON / Edit as
  lines** button switches between the two.

### Onboarding

- **Import from a client config.** The Servers tab imports backends from a pasted or
  uploaded `claude_desktop_config.json`, Claude Code `.mcp.json`, Cursor, Windsurf,
  Cline or VS Code `mcp.json`. The preview flags entries the gateway can't run
  (Windows or relative paths, PowerShell), unwraps `cmd /c`, proposes free names on
  clashes and masks recognised credential fields; the full entries never go back to the browser. New
  admin API: `POST /admin/import/preview` and `/admin/import/apply`. See
  [configuration.md](docs/configuration.md#importing-from-a-client-config).
- **One-line native installer** (`scripts/install.sh`) for Debian/Ubuntu: Node.js from
  the distribution or NodeSource, a `patchbay` service user, a release tag built as
  that user, generated credentials shown once, systemd. Re-running upgrades in place
  and keeps a rollback copy; `--uninstall` / `--purge`. No containers.
- **`npx patchbay-gateway`** (package prepared, not yet published): a local trial with
  its own data directory, generated credentials and a `127.0.0.1` bind. The `bin` now
  points at `build/cli.js`; `patchbay-gateway stdio` keeps the old stdio behaviour.

### Configuration

- `PATCHBAY_CONFIG_DIR` moves the whole config directory, including
  `mcp_server.json` and `tool_config.json`. Unset, nothing changes: those two are
  still read from `./config` in the working directory, the rest from the install
  directory.
- `BIND_HOST` sets the listen address (default: all interfaces, as before).
- `node-pty` is an optional dependency: without it only the admin terminal is
  unavailable. `package.json` now declares `engines.node >= 20`.
- The sample systemd unit runs as a `patchbay` user with `LogsDirectory`,
  `NoNewPrivileges` and `PrivateTmp`, matching docs/install.md.

### Security and admin UI

- **Breaking: risky admin features are off by default.** The browser terminal, the
  install runner and the SSH key push each need their own switch now, on top of
  `ENABLE_ADMIN_UI`: `PATCHBAY_ENABLE_TERMINAL`, `PATCHBAY_ENABLE_INSTALL_RUNNER`
  and `PATCHBAY_ENABLE_DEPLOY_KEYS` (`true`, `1` or `yes`). When one is off, its
  routes are not mounted (404) and the admin UI hides its tab or button with a note
  naming the variable. The gateway's public key stays visible on the Deploy Key tab.
  The startup log shows the effective state (`Admin features: terminal=off, ...`).
  **Upgrading:** to keep a feature you use, add its line to the env file before
  restarting, e.g. `PATCHBAY_ENABLE_DEPLOY_KEYS=true`.
- **Breaking: no default admin password.** The `admin` / `password` fallback is
  gone. With `ENABLE_ADMIN_UI` on and `ADMIN_PASSWORD` unset, empty or a placeholder
  (`REPLACE_ME`, `password`, `change-me`, `changeme`, `admin`), the gateway logs
  `Admin UI NOT enabled`, keeps the admin UI off and still serves MCP.
  **Upgrading:** check that the env file sets a real `ADMIN_PASSWORD`.
- The install runner no longer copies install command output into the journal; the
  output still streams to the admin UI. The journal records the command, exit code
  and line counts.
- **Rug-pull protection.** Backend tool definitions are pinned by hash; a changed
  or new tool is withheld until approved on the new Review tab (`MCP_PIN_TOOLS`,
  default on; `MCP_PIN_NEW_BACKENDS=tofu|review`).
- **Servers tab no longer shows backend secrets.** `GET /admin/config` masks
  `bearerToken`, `apiKey`, secret-looking env values and args, and URL credentials
  as dots plus the last 4 characters (same format as the import preview). An env
  value counts as secret when its name sounds like one (`*_PASS`, `*_TOKEN`,
  `*_PW`, ...) or the value looks like a token; harmless ones such as
  `LOG_LEVEL=debug` are shown as they are. On save, a value
  left masked keeps the stored secret, including across a backend or env-var
  rename; a replaced value is written as typed. A masked value that was partly
  edited, or that doesn't match anything stored for that backend, is refused with
  a 400 instead of being written to disk.
- Saving on the Servers tab no longer deletes the top-level `proxy` (retry)
  settings and `serverToolnameSeparator` from `mcp_server.json`. The tab sent
  only `mcpServers`, and the save replaces the whole file.
- **ssh-mcp host groups in the admin UI.** The Servers tab shows each ssh-mcp
  backend's effective policy tier (`--group`, or `prod` by default with a warning)
  and approval state, filters the list by group, and edits `--group` /
  `--disableApproval` in place. TOML-configured backends show their profiles' groups
  read-only. The Add Server wizard now asks for a group instead of leaving new hosts
  on `prod` silently. See
  [configuration.md](docs/configuration.md#ssh-mcp-host-groups).

### Dependability

- **Backend crash recovery.** Before this, a stdio backend whose process died stayed
  dead until a restart: calls failed with a generic "after 2 retries" error, and a
  reload made its tools vanish (`-32601`). Now:
  - the gateway notices a dead backend (process exit, closed transport, an HTTP
    backend that stops answering) and reconnects it with exponential backoff and
    jitter;
  - flap protection marks a crash-looping backend **failed** (5 crashes in 10
    minutes by default; `MCP_BACKEND_FLAP_MAX`, `MCP_BACKEND_FLAP_WINDOW_MIN`);
  - while a backend is down its tools stay listed and calls get error `-32013`:
    "Backend "x" is down since …" or "… failed after repeated crashes; an admin
    must reconnect it";
  - a reload reconnects dead and failed backends, not just changed ones;
  - new admin API `GET /admin/server/status` and
    `POST /admin/server/reconnect/<name>`, with a state dot and a **Reconnect**
    button on the Servers tab;
  - reconnected tools go through the tool pins again, and collapse, lazy and
    search follow;
  - each transition is logged and audited as `event: "backend"`.

  See [configuration.md](docs/configuration.md#backend-crash-recovery).

### Tool list size

- **Tool collapsing** (opt-in, `MCP_COLLAPSE_TOOLS=true`, per-user `collapseTools`).
  Tools that several backends of the same kind expose identically are listed once,
  with a `host` argument whose enum is filtered by the caller's tool policy, instead
  of once per backend. For a fleet of ssh-mcp hosts this removes about 90% of the
  `tools/list` payload. Calls are rewritten to the real backend tool before
  authorization, trifecta, audit and rate limiting, so those behave exactly as
  before. Per-host names stay callable. See
  [configuration.md](docs/configuration.md#tool-collapsing).
- **Lazy backends** (opt-in per backend, `"lazy": true` in `mcp_server.json`). The
  backend is listed as one `<backend>__activate` tool instead of its real tools.
  Four gateway tools serve every lazy backend:
  - `patchbay__search_tools`: BM25 over every tool the caller may use, returning the
    top hits with class and how to use each.
  - `patchbay__describe_tool`: one tool's schema.
  - `patchbay__call_read` and `patchbay__call_write`: run a tool by `backend/tool`.

  `activate` adds the real tools to that session only and sends
  `notifications/tools/list_changed`, which the gateway now declares. `call_read` runs
  only tools classed read (the new `toolClass` section of `tool_policy.json`, or the
  backend's `readOnlyHint`; unknown is write), so clients can auto-approve it. Only
  tools the caller's policy allows are listed, counted, searched, described or
  activated. Calls are authorized, classified, rate-limited and audited as the real
  tool, with `via`. Lazy backends never collapse. The Servers tab has a **Lazy**
  checkbox and a **Description** field. See
  [configuration.md](docs/configuration.md#lazy-backends).
- **Fix:** backend progress notifications now reach the client. The gateway passed the
  client's `progressToken` to the backend but never routed the backend's progress
  back, so the SDK dropped every update as "unknown token". The gateway now gives the
  backend its own token and relays updates under the client's token, on every call
  path. Its own routing also avoids an SDK race that lost the last update when it
  arrived together with the result. The client's other `_meta` keys are now passed to
  the backend too; before, only `progressToken` was.
- `tools/list` now passes a backend tool's `title`, `annotations` and `outputSchema`
  through unchanged. Previously only the name, description and input schema reached
  clients, so read-only and destructive hints were lost.
- **Fix:** collapsed tools now carry `title`, `annotations` and `outputSchema` too.
  `ssh__read-command` had lost ssh-mcp's `readOnlyHint`. These fields are now part of
  what must match for tools to collapse, so a host whose hints differ keeps its own
  per-host tool and hints. A `toolClass` write rule still beats `readOnlyHint`.

## 1.0.0 (2026-10-05): first release as Patchbay Gateway

First release as **Patchbay Gateway**, forked from
[ptbsare/mcp-proxy-server](https://github.com/ptbsare/mcp-proxy-server) **v0.4.1**
(2025-07-27). Upstream's history is kept as is. Everything below is what this fork adds
or changes on top of it.

### Security and policy

- **Caller identity.** Every request on `/mcp`, `/sse` and `/message` resolves to a
  named identity: a per-user token, the shared `static` credential from
  `ALLOWED_TOKENS`/`ALLOWED_KEYS`, or `anonymous` when authentication is off.
  Identities are bound per MCP session and re-resolved per request.
- **Per-user tokens.** The admin **Users** tab and `/admin/users` API create and
  revoke users (`config/users.json`) without a restart. Tokens work as Bearer, `X-Api-Key`
  or `?key=`.
- **Per-tool authorization** (`config/tool_policy.json`). Allow and deny globs over
  `backend/tool` for each user, role, the static credential and the default. Deny wins.
  Enforced on both `tools/list` (tools are hidden) and `tools/call` (refused with
  `-32003`). Re-read on change; a malformed file fails closed. The Users tab has an
  editor that validates before saving.
- **Lethal-trifecta blocking.** Tools are classified as private-data,
  untrusted-content and/or external-comm. Each session accumulates the axes it has
  touched, and the call that would complete all three is refused with `-32010` before
  it reaches a backend. Built-in profiles cover ssh-mcp, an IMAP mail connector,
  Context7 and the bundled catalog server; unknown tools default to untrusted +
  external. `enforce`, `monitor` and `off` modes; per-tool `classify` overrides;
  audited `allow` exceptions with a required reason. See [TRIFECTA.md](TRIFECTA.md).
- **`tools/call` audit log.** Append-only JSON Lines, one file per UTC day, with the
  identity, session, tool, backend, authorization decision and rule, duration, errors
  and trifecta detail. Arguments are opt-in (`MCP_AUDIT_LOG_ARGUMENTS`). Size cap,
  retention, and writes that never fail a tool call.
- **Per-identity rate limits.** Token buckets for `tools/call` (burst 60, 120/min) and
  for every authenticated HTTP request (burst 120, 300/min), all configurable.
  Throttled requests get `-32011` / HTTP 429 and are audited as coalesced `rate-limit`
  events.
- **Admin hardening.** These fix findings from the security audit published on the
  willscottuk fork (`d12590dc`), which upstream never addressed:
  - `SameSite=Strict` session cookie;
  - session ID regenerated on login;
  - per-IP login throttle (`ADMIN_LOGIN_MAX_ATTEMPTS`, `ADMIN_LOGIN_WINDOW_MINUTES`);
  - constant-time credential comparison;
  - security headers (`nosniff`, `X-Frame-Options: DENY`, `no-referrer`, COOP);
  - secrets stripped from the web terminal's environment;
  - the install runner no longer uses a shell, and allows only package managers and
    build tools;
  - server keys validated before they are used in paths.

### Correctness

- **Per-session server instances.** Each client session gets its own MCP `Server`
  instance. Upstream connected every session to one shared instance, so on a
  multi-user gateway a response could be delivered to whichever client connected most
  recently. Idle sessions are reaped (`MCP_SESSION_IDLE_MINUTES`). This approach was
  first taken by the matuszeg fork (`40d702cd`).
- **Reload reconnects changed backends.** Reloading after editing a server's command,
  args, env or URL now reconnects that backend. Previously the edit had no effect until
  a restart. Unchanged backends are left alone. The diffing idea comes from the
  willscottuk fork (`75d535b`).
- **MCP SDK 1.12.0 → 1.30.0** (last of the 1.x line). The protocol negotiation ceiling
  rises to `2025-11-25`. Lockfile refreshed to clear npm advisories.
- **Deterministic `tools/list` order**, following the admin Tools layout and then
  alphabetical order, which keeps client prompt caches stable.

### Client compatibility

- **Merge adjacent text blocks** in tool results, for clients that read only the first
  block (the OpenAI Responses API remote MCP tool). Off by default;
  `MCP_MERGE_TEXT_CONTENT=true` turns it on gateway-wide, and a per-user
  `mergeTextContent` overrides it. Ported from the willscottuk fork (`190093a1`),
  where it was unconditional.

### Admin UI

- Redesigned UI: design tokens, dark mode, self-hosted Inter font, per-gateway name and
  accent colour (`GATEWAY_CLIENT_NAME`, `GATEWAY_UI_COLOR`) in the title, header and
  favicon.
- **Users** tab: create and revoke users, **Copy Desktop Config**, and a
  **Download Installer** Windows bundle (portable Node.js + `mcp-remote` + the user's
  token).
- **Catalog**: curated plus MCP-registry/npm browse with one-click add. A bundled
  `catalog-server` MCP backend lets end users request connectors, which admins review
  in the **Requests** tab.
- **Mailboxes** tab: IMAP/SMTP accounts for a mail connector, encrypted at rest
  (AES-256-GCM), with an optional per-account certificate-verification exception.
- **Deploy Key** tab: push the gateway's SSH public key to a new host with a one-time
  password.
- Servers and Tools: live search, collapsible groups, drag-and-drop ordering,
  per-entry move menu.
- Guided **Add Server** wizard, inline help and a **Help** tab.
- stdio arguments are edited one per line.
- Admin sessions last 30 days by default with a rolling refresh
  (`ADMIN_SESSION_HOURS`).

### Tooling

- `scripts/patch-ssh-mcp-legacy.mjs` relaxes `ssh-mcp`'s algorithm list so the gateway
  can reach very old OpenSSH servers. It patches a dependency, so re-run it after
  upgrading `ssh-mcp`.
- Offline tests under `test/` for identity, tool policy, trifecta, rate limiting,
  text merging, session isolation and path defaults.

- **Leak guard** (`scripts/guard.mjs`): gitleaks plus checks for private and CGNAT
  IPv4 addresses and a private denylist kept outside the repo. Runs in `npm test`
  and as an optional pre-commit hook. See [docs/guard.md](docs/guard.md).
- `npm test` builds and runs every offline test, then the guard.

### Renamed

- Package, binary, admin UI title, startup log line and MCP server/client info names
  are now `patchbay-gateway`. The Windows installer installs into
  `%LOCALAPPDATA%\patchbay-gateway`.
- `GATEWAY_CLIENT_NAME` defaults to `patchbay`.
- On-disk defaults moved: the audit log to `/var/log/patchbay-gateway/audit` and the
  installer payload to `/opt/patchbay-installer-base`. If the variable is unset and only
  the old path (`/var/log/mcp-gateway-audit`, `/opt/mcp-proxy-installer-base`)
  exists, the old path is still used, with a deprecation warning. No environment
  variables were renamed.
- The Deploy Key public key defaults to the service user's
  `~/.ssh/id_ed25519.pub` instead of `/root/...`.

### Removed or changed from upstream

- Documentation rewritten for native installation with systemd. The upstream
  Docker-based instructions are not maintained in this fork.
- Removed upstream's Docker and Home Assistant add-on packaging (`Dockerfile`,
  `nginx.conf`, `rootfs/`, `build.yaml`, `config.yaml`), its Docker-publish and
  auto-release workflows, `FUNDING.yml`, and the superseded `DOCS.md` /
  `README_ZH.md`.
