# Bundled ssh-mcp: upstream record

Vendored copy of ssh-mcp, bundled into Patchbay Gateway.

- Upstream version: 2.35.0
- Tag: v2.35.0
- Commit: a1f719425d9362cb3a6237dcd78964bff8922d4d (short a1f7194)
- Vendored by copying the git blobs of that commit (`git archive`), byte for byte, no line-ending conversion.

## Files

`UPSTREAM-FILES.sha256` lists `<sha256>  <path>` (paths relative to this folder, sorted) for every vendored upstream file, hashed as committed. It does not list this file or `test-baseline.*.txt`. The guard's identifier scan skips a listed file only while its content still matches the listed hash; a patched file is scanned again.

## Omitted from the upstream checkout

Not vendored: `Dockerfile`, `docker/`, `docker-compose.yml`, `docs/`, `server.json`, `opencode.jsonc`, `codecov.yml`, `scripts/`, `.github/`, `.changeset/`, `.review-pro/`, `.dockerignore`, `.gitattributes`, `.gitignore`, `.gitleaks.toml`, `CODE_OF_CONDUCT.md`, `CONTRIBUTING.md`, `SECURITY.md`.

## Upstream tests excluded from the run

`scripts/test-ssh-mcp.mjs` excludes four upstream test files that cannot pass here, on any OS, because they read files omitted above (`scripts/`, `server.json`, `Dockerfile`):

- `test/unit/sync-lockfile-version.test.ts` (runs `scripts/sync-lockfile-version.mjs`)
- `test/unit/e2e-coverage.test.ts` (runs `scripts/e2e-coverage.mjs`)
- `test/unit/sync-server-json.test.ts` (runs `scripts/sync-server-json.mjs`, reads `server.json`)
- `test/e2e/packaging.e2e.test.ts` (reads the `Dockerfile`)

Known environmental failures on a given platform are listed in `test-baseline.<platform>.txt`.

## Patchbay commits

Changes made to vendored files after the verbatim import (`2266dbb`). Each patched vendored file stops matching `UPSTREAM-FILES.sha256` and is listed under "Patched files" below. The changes to 2.22.1 are in the history of this repository up to `a6afb4c`; files of our own (`src/patchbay/`, `test/unit/patchbay/`, `test/unit/policy/patchbay-*` and a few more) were carried over.

| Commit | What |
|---|---|
| 906be17 | Rule set: stable ids for the built-in never-allowed rules and an enable hook, the admin-controlled rule set from `ssh_rules.json` (default list -> group -> host, custom rules), the fixed protection of the gateway's own paths, everyday reads on custom `write-path` rules. Off unless `PATCHBAY_SSH_RULES_FILE` or `PATCHBAY_SSH_PROTECTED_PATHS` is set. One upstream comment's private example address became 192.0.2.1 for the leak guard |
| 701c21d | Shell reader: additions of our own (see "Changes to the shell reader") |
| 8af1d6e | `--legacy-algorithms`: opt-in to the pre-2010 OpenSSH algorithms for all connections of the process, a command-line flag only. A connection over a bastion (`via`) keeps upstream's order, chacha20 last, with the same additions |
| b051654, c507bda, 5f6354d | Review fixes for the reader |

## Several lines per command

Off unless the gateway allows it for a call. The gateway sends `_meta["io.patchbay/ssh"] = { "multiLine": true }` on calls to `run-command`, `destructive-command` and `privileged-command` when `ssh.multiLineCommands` is on in its `tool_policy.json`, and removes any value a client sent under that key. ssh-mcp honours it only when `PATCHBAY_SSH_HOST` is set (`src/patchbay/call-meta.ts`), and never for `read-command` or a command run in a session. CRLF becomes LF; a lone CR, U+2028, U+2029 and NUL are still refused. The policy engine reads every line, as it reads `a; b`. With a profile `workdir`, a multi-line command runs as `cd <dir> || exit` followed by the lines, so no line runs in the wrong folder (`withWorkdir` in `src/ssh/connection.ts`). The three tool descriptions say several lines are accepted only where the gateway admin allows it.

A here-document that a shell on its line reads as its program is read as a command sent on its own is: in both dialects when it holds a backslash, and with the loose reading for its class (`shellInputOf` in `src/policy/bash-rewrite.ts`, used by `scanForForbidden` and `classifyUncached` in `src/policy/classifier.ts`). Before several lines were accepted, no command could hold a here-document. With an unquoted delimiter the body is read as written and as the shell on the line hands it on (`\\`, `\$`, `` \` `` and `\` at a line's end decoded). A here-document an interpreter reads as its program is read as the same program sent as a here-string (`programInputOf`, `readsProgram` in `COMMAND_FACTS`). The value of each `alias NAME=VALUE` is read as a command (`aliasValuePrograms`), since a later line runs it, and with several lines `src/guard/sanitizer.ts` refuses a command that names `BASH_ALIASES`.

## SSH rules off for one call

For a person the gateway admin exempted (`people.<name>.sshRules: "off"` in the gateway's `tool_policy.json`), the gateway adds `rulesOff: true` to the same `_meta["io.patchbay/ssh"]` entry, and removes any value a client sent under that key. ssh-mcp honours it only when `PATCHBAY_SSH_HOST` is set (`sshRulesOff` in `src/patchbay/call-meta.ts`) and only for the call that carries it, so a shared terminal session does not pass it on. `runAudited` (`src/tools/pipeline.ts`) adds `rulesOff` to the call's `PolicyResource` once, so the first check and the re-check after a config reload give one answer; `privileged-command`'s `preCheck` (`src/tools/command-tools.ts`) gets that resource for its check of the bare command. `evaluate()` (`src/policy/engine.ts`) then uses the rule set's snapshot without the built-in and custom rules (`withoutRules` in `src/patchbay/rule-set.ts`). What stays: the fixed protection of the gateway's own paths (over-long commands included), the profile's role, `readOnly`, approval settings and `[policy].denylist`, `read-command`'s read-only check, and OPA; `rulesOff` is not in the OPA input. Without a rule set (plain ssh-mcp) it changes nothing. No tool definition changes.

## The transfer folder

Under the gateway, `PATCHBAY_SSH_TRANSFER_ROOT` is the transfer root: it wins over `defaults.transferRoot`, and a config reload neither sets nor changes it. With `PATCHBAY_SSH_HOST` set and no root (a Windows gateway), `sftp-upload-file` and `sftp-download-file` are not registered. Without the gateway, the config decides, as upstream (`src/patchbay/transfer-root.ts`; `fixedByGateway` in `src/tools/local-path.ts`, used by `src/index.ts`, `src/config/reload.ts` and `src/tools/transfer-tools.ts`). The gateway puts the caller's own folder in front of `localPath`. Under the gateway the two tools move at most 256 MiB, the size the gateway holds room for, whatever `transferMaxBytes` says (`fileTransferLimit`). Under the gateway the two tools' descriptions and their `localPath` say it is a file name in the caller's transfer folder (`GATEWAY_FILE_TOOL_TEXT`); without it, upstream's words stand. Under the gateway there is usually no `config.toml`; a missing one is checked by its lexical folder instead of refusing the two tools.

## Built-in rules and their ids

Thirteen ids are the ones of 2.22.1. 2.35.0 refuses one thing more, with an id of its own: `too-large-to-read`, a command whose brace expansion, nested commands or list of write targets is too large to read to the end. With that rule off, such a line is held against the other rules only as it was sent, not in what it carries, and its class stays at least `destructive`. `write-authorized-keys` also covers `authorized_keys2`, and all write rules see wildcards and expansions in the target (`authorized_key[s]`, `/e?c/cron.d/x`).

A rule that is off is passed over, so it does not hide another one.

## Changes to the shell reader

`src/policy/shell-grammar.ts` and `src/policy/classifier.ts` read commands with some additions of our own. They are stricter than upstream's in places.

Reading is bounded by the characters lexed (upstream's budget, `6,000,000 + 3,000` per character of the command). Past that the command is refused as `too-large-to-read`. The path checks read a command in several spellings, each with that budget, and keep what they read for one evaluation: the longest ordinary scripts take about 5 seconds with path rules on.

## Custom rules

**`write-path` rules.** They use the same strict check as the fixed protection (one function, `strictPathHit` in `src/policy/engine.ts`), on every host where the rule is on, whatever `gatewayHost` says. A command that is not read-only is refused when its text names the path, anything under it or a parent of it: `rm`, `sed -i`, `mv` out of it, `chmod`, `cd` into it and then a relative write, `..` climbs. An SFTP upload onto the path, under it, onto a parent, to a relative path with `..`, or to a relative path that could be it in the home folder is refused too. The refusal has the rule's own id and label; when the fixed protection matches as well, the fixed one is named.

- As soon as one `write-path` rule is on for a host, the check's general refusals apply there too, named after the first such rule: every command over 64 KiB, and a command that is not read-only and holds `$'` together with a numeric escape. With no such rule and no `gatewayHost` none of this applies.
- The built-in `write-etc-cron`, `write-etc-systemd` and `write-authorized-keys` do not use this check. They still refuse only a write target the command names, so they miss `rm` and `sed -i`; a `write-path` rule on the same folder covers those.
- `path` must be absolute (`/…` or `X:\…`), at most 300 characters. A trailing slash, `//`, `.` and `..` are resolved in the text. Refused, because they would protect nothing: `~`, relative paths, and `*`, `?`, `[`, `]`, `{`, `}`, `$` or a backtick anywhere in the path.
- `/` is accepted and refuses nearly every command that is not read-only and holds a `/`. It misses commands that name only relative words (`rm x`) and an SFTP upload to a plain relative name.

**Reads that pass a custom rule** (`src/patchbay/plain-reads.ts`; the fixed protection refuses all of them). A command that is not read-only as a whole may name the path when the classifier calls every part of it read-only after exactly these are taken off:

- the separators `;`, `&&`, `||` and `|`: `cat /srv/app/x | grep a | head`;
- `>/dev/null` as a word of its own, and `1>/dev/null`, `2>/dev/null` and `2>&1` at the end of a command. csh reads the number as an argument, so they are not taken off elsewhere (`ls 2>/dev/null /srv/app`), nor on `uniq`, `date`, `hostname` and `ifconfig`, which act on one more operand;
- `sudo`, with no option but `-n`, `-H` and `-S`. The command stays `privileged` and needs the same approval. `privileged-command`'s own wrapper is read through, so a read works there too;
- `cd` to a plain path (letters, digits, `_ . / ~ - : +`, blanks in straight quotes, and `\` in single quotes), when at least one read follows or precedes it and the shell ends with the call. The tools say so (`ownShell` in `PolicyResource`; unset means it may last). `read-command`, `privileged-command` and `run-command` without `session` start a new shell for each call. `run-command` with `session` types into one shell whose folder stays, so a `cd` into the path or above it is refused there; `open-session` is treated the same way.

The shell on the host is not known, so only what bash, dash, busybox sh, csh, cmd and PowerShell read alike counts. `&>/dev/null` is refused: dash runs what follows it as a second command. `!` is refused: csh replaces it with earlier text, also in single quotes. A list with `;` must also be a read as one command, because cmd doesn't split there: `find x ; echo -delete` and `uniq x ; ls` are refused. One known difference is left: on a host whose login shell is csh, `cat x 2>&1` writes a file named `1` in the current folder.

Refused as before: any other redirect or `sudo` option, `&`, `$`, a backtick, brackets, a newline, a backslash outside single quotes, `tee`, `xargs`, `sh`, copying out, more than 32 parts, and every `git` command in such a list (`cd /srv/app && git status`), because it may rewrite the repository's index, every `printf`, because `printf -v` can set `PATH`, and every `test` and `[`, because an index in `test -v` can do the same. A program name in quotes and curly quotes anywhere are refused too.

**Home folders.** `~`, `~user`, `$HOME` and `${HOME}` at the start of a word stand for an unknown folder: what follows is tested like a path after `..`. The home folder itself (`rm -rf ~`), a `cd` to it, and an SFTP upload to a relative path are refused when the protected path lies in a usual home: `/home/<user>`, `/root`, `/Users/<user>` or `C:\Users\<user>`, whichever user it is.

**Wildcards.** A word with `*`, `?`, `[…]`, `{a,b}`, `**` or `@(…)` is refused when it could expand to the path, something in it or a parent: `/srv/*`, `/srv/a*`, `/s*/app`, `/srv/{app,x}`, `{/srv,/opt}/app`, `~/a*`, `../*`. In each component only the text before the first and after the last wildcard is compared, so `/srv/*.log` and `/srv/b*` pass for a rule on `/srv/app`. After `**`, `@(…)` or a brace list that is not at the start of the word, the text that follows does not count. SFTP expands no wildcards, so uploads are compared as they are. A command that needs more than 10 million path components compared with wildcards is refused.

What the check does not see, for the fixed protection as well:

- Paths made while the command runs: variables other than `$HOME` (`D=/srv/ap; rm -rf ${D}p`, `%USERPROFILE%`), `$(…)`, a brace list that climbs (`/srv/x{/../a,y}pp`) and zsh's `/srv/(app|x)`.
- Home folders in other places (`/var/lib/postgresql`, `/export/home/bob`): `rm -rf ~` and an SFTP upload to a relative path pass there.
- A relative path without `..` when the current folder is unknown (`rm -rf app` or `rm -rf *` run from `/srv`, or in a profile whose `workdir` is there), and options that set another program's folder to a relative one (`env -C .. rm -rf srv/app`).
- What a script or program already on the host does, symbolic links, 8.3 short names, other Windows spellings (cmd's `^`, PowerShell's backtick, `\\localhost\C$\…`), and a parent joined to other text by `:` (`docker run -v /srv:/x`).
- Unicode forms: a name written with composed characters and the same name with decomposed ones are different names.
- For a rule without a drive letter on a Windows host, `\;` as cmd's drive root: `rd /s /q \;` passes a rule on `/Data/App`.

What it refuses although nothing is written there:

- Any command that is not read-only and names a parent as a word, such as `/`, `/srv` or `/etc`: `cp -r /srv /mnt/b`, `make -C /`.
- Reads the classifier does not call read-only: `less`, `awk`, `git -C /srv/app status`, `sudo -u bob cat …`, copying out (`cp`, `tar`), and on Windows `dir`, `type` and `Get-Content`.
- For a rule with a drive letter, the word `\;` anywhere but at the end of an `-exec`, `-execdir`, `-ok` or `-okdir` of `find`, with nothing or another option of `find` after it: cmd reads it as the root. `find /srv -exec … \;` stays refused for a rule on `/srv/app`, because it names a parent.
- Wildcards and brace lists that could reach the path: `rsync --exclude='/*'`, `mkdir -p /srv/{a,b}` and `chmod … /srv/*/public` for a rule on `/srv/app`.
- After a `cd ..` or a `cd` to the home folder, a word equal to a component of the path: `cd ~/src && npm run app`. A quoted `{…,…}` counts as a brace list there: `awk '{print $1,$2}'`.
- In a rule on a path in a home folder: `cd && make`, `cp a ~/`, `rsync -a ~/ /mnt/b`, and a lone `~` in a quoted text.
- `~/x` when `x` is any component of the path: `touch ~/lib/a` for a rule on `/var/lib/app`.
- `cp ../* .`, whatever the rule.
- The path anywhere in the text, without a boundary: `/srv/app2`, `/mnt/srv/app`, `https://…/srv/app/x`.
- A rule on `/dev` or `/` refuses every command with `2>/dev/null`, and every `privileged-command` that is not a plain read, because its sudo wrapper holds `/dev/null`.

The check runs outside the time budget below, and its time grows with the command's length and hardly with the number of rules.

**Limits.** One layer's `custom` list holds at most 200 entries, on/off switches for inherited rules included, and a file at most 100 rule groups. The gateway shows every group with the default list merged in, so the two multiply. A file over a limit is invalid.

**Time budget for `command` patterns.** All custom patterns of one policy evaluation together get 250 ms. They run through `node:vm` with a timeout, which interrupts V8 inside a backtracking match (tested on Node 20 and 22). When the budget runs out, or a pattern fails while running, the rule being matched counts as matched: the command is refused with that rule's normal text, and one log line names the rule id. The nested-quantifier check when the file is loaded stays; the budget covers the slow patterns that check cannot see. Every tool's command goes through the same policy evaluation, so this applies to all of them; `privileged-command` evaluates twice (the bare and the wrapped command), each with its own budget. The patterns in `[policy].denylist` of ssh-mcp's own config file are upstream's and have no budget.

**Invisible and control characters.** A custom rule's `label`, `pattern` and `path` may not hold control (Cc), format (Cf), surrogate (Cs) or private-use (Co) characters, U+2028, U+2029, the blank fillers U+115F, U+1160, U+3164 and U+FFA0, or the variation selectors U+FE00 to U+FE0F and U+E0100 to U+E01EF. Unassigned code points are allowed, because they differ between Node versions. The error names the field and the code point. A pattern writes a tab or newline as `\t` or `\n`. A rules file on disk that holds such a character is an invalid file and is handled like any other: the last good rules stay in force, or, if none were loaded yet, every built-in rule is on, with no custom rules and with the fixed protection.

## The gatewayHost flag

The fixed protection (`patchbay-protected-paths`) keeps commands and SFTP writes away from the folders in `PATCHBAY_SSH_PROTECTED_PATHS`: the paths and their ancestors, the `..` rules, the SFTP write checks, the 64 KiB command cap and the `$'` with a numeric escape rule. It applies as a whole or not at all, per host (custom `write-path` rules use the same check but do not depend on the flag):

- A `hosts` entry in `ssh_rules.json` may hold `"gatewayHost": true` or `false` (strict boolean, absent means `false`). In `defaults` or a group it is an unknown key and the file is invalid.
- It applies when the loaded rules mark `PATCHBAY_SSH_HOST` with `gatewayHost: true`. An unmarked host gets no fixed refusal; its other rules are unaffected, `write-path` rules included.
- It also applies when that cannot be known: no valid rules file loaded yet in this process (missing, invalid or not configured), or `PATCHBAY_SSH_HOST` missing or empty.
- The flag is read live, like the rules. After a good load, a deleted or broken file keeps the last good copy, flag included.
- No built-in, custom, group or host setting switches the protection off on a marked host.
- One flag covers the whole backend: a backend started with `--config` and several profiles has one `PATCHBAY_SSH_HOST`, so the flag applies to every profile, also those that point at other machines.

## Patched files

Vendored files that no longer match `UPSTREAM-FILES.sha256`, each with the Patchbay commits that changed it. `test/vendored-manifest.test.mjs` (repo root) checks that every other manifest file still matches its hash and that every file here really differs.

| File | Patchbay commit |
|---|---|
| `src/cli.ts` | ssh-mcp(patchbay): --legacy-algorithms on 2.35.0, over a bastion too |
| `src/config/loader.ts` | ssh-mcp(patchbay): --legacy-algorithms on 2.35.0, over a bastion too |
| `src/config/reload-diff.ts` | ssh-mcp(patchbay): --legacy-algorithms on 2.35.0, over a bastion too |
| `src/config/reload.ts` | ssh-mcp(patchbay): --legacy-algorithms on 2.35.0, over a bastion too; ssh-mcp: transfer folder from the gateway |
| `src/guard/sanitizer.ts` | ssh-mcp: several lines per command when the gateway allows it |
| `src/index.ts` | ssh-mcp(patchbay): rule ids, rule set and fixed protection on 2.35.0; ssh-mcp(patchbay): --legacy-algorithms on 2.35.0, over a bastion too; ssh-mcp: transfer folder from the gateway |
| `src/policy/bash-rewrite.ts` | ssh-mcp: rules apply to every line of a command |
| `src/policy/classifier.ts` | ssh-mcp(patchbay): rule ids, rule set and fixed protection on 2.35.0; ssh-mcp(patchbay): shell reader; ssh-mcp: rules apply to every line of a command |
| `src/policy/engine.ts` | ssh-mcp(patchbay): rule ids, rule set and fixed protection on 2.35.0; ssh-mcp: the gateway can turn the SSH rules off for one call |
| `src/policy/never-allowed-writes.ts` | ssh-mcp(patchbay): rule ids, rule set and fixed protection on 2.35.0 |
| `src/policy/shell-grammar.ts` | ssh-mcp(patchbay): shell reader |
| `src/ssh/algorithms.ts` | ssh-mcp(patchbay): --legacy-algorithms on 2.35.0, over a bastion too |
| `src/ssh/connection.ts` | ssh-mcp(patchbay): --legacy-algorithms on 2.35.0, over a bastion too; ssh-mcp: several lines per command when the gateway allows it |
| `src/tools/command-tools.ts` | ssh-mcp(patchbay): rule ids, rule set and fixed protection on 2.35.0; ssh-mcp: several lines per command when the gateway allows it; ssh-mcp: the gateway can turn the SSH rules off for one call |
| `src/tools/descriptions.ts` | ssh-mcp: several lines per command when the gateway allows it |
| `src/tools/local-path.ts` | ssh-mcp: transfer folder from the gateway |
| `src/tools/pipeline.ts` | ssh-mcp: several lines per command when the gateway allows it; ssh-mcp: the gateway can turn the SSH rules off for one call |
| `src/tools/transfer-tools.ts` | ssh-mcp: transfer folder from the gateway |
| `src/types.ts` | ssh-mcp(patchbay): --legacy-algorithms on 2.35.0, over a bastion too |
| `test/e2e/introspection.e2e.test.ts` | ssh-mcp: several lines per command when the gateway allows it |
| `test/fixtures/policy/grammar-edge-cases.json` | ssh-mcp(patchbay): shell reader |
| `test/unit/cli-unknown-flags.test.ts` | ssh-mcp(patchbay): --legacy-algorithms on 2.35.0, over a bastion too |
| `test/unit/config/reload-diff.test.ts` | ssh-mcp(patchbay): --legacy-algorithms on 2.35.0, over a bastion too |
| `test/unit/config/reload-rig.ts` | ssh-mcp(patchbay): --legacy-algorithms on 2.35.0, over a bastion too |
| `test/unit/policy/grammar-differential.test.ts` | ssh-mcp(patchbay): shell reader |
| `test/unit/policy/round-eight-rows.test.ts` | ssh-mcp(patchbay): shell reader |
| `test/unit/policy/shell-grammar-reading.test.ts` | ssh-mcp(patchbay): shell reader |
| `test/unit/policy/shell-grammar.test.ts` | ssh-mcp(patchbay): shell reader |
