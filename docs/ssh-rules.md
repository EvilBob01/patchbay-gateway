# SSH rules

ssh-mcp refuses a short list of commands on every host, such as `rm -rf /` or
`mkfs`. With the ssh-mcp that is bundled with the gateway you decide which of those
rules apply, for all hosts, a group of hosts or one host, and you can add your own.

The rules are edited on the admin page, **SSH rules** tab, and stored in
`config/ssh_rules.json`. A change applies to the next command; nothing has to be
restarted.

> **What this does not stop.** An AI that has root on the gateway's own host, or on its
> hypervisor (for example a Proxmox node that can `pct enter` the gateway's container),
> can still get around the rules. They read the text of a command, not what a script
> or program on the host does. Give AI callers the least access that does the job, and
> use the [tool policy](configuration.md#configtool_policyjson-authorization-and-trifecta)
> to decide who may call which host at all.

## Which hosts follow the rules

Only backends that run the bundled ssh-mcp. A host that runs another copy (through
`npx`, for example) shows the badge **not bundled** in the Servers tab and keeps that
copy's own fixed rules. New SSH hosts from the Add Server wizard use the bundled copy.

**Switch to bundled**, beside that badge, changes a host over with the same flags. It is
offered only when the bundled copy is built and the page recognises the host's command: `npx`
with `ssh-mcp`, or `node` with an installed ssh-mcp, in a version the bundled copy can replace.
Otherwise the badge's tooltip says why not and, where it can be done by hand, how. **other path**
means that the host runs an ssh-mcp from another folder or through a link; the SSH rules tab shows
whether the rules apply to it.

Before you switch hosts over:

- **Save a rules file first, even one without rules of your own**, and mark the gateway's own machine
  in it if it is one of your SSH hosts. Until a valid file exists, the
  [protection of the gateway's files](#the-gateways-own-machine) covers every bundled host and also
  refuses harmless commands that name `/`, such as `df -h / | tail -1 && systemctl is-active ssh`.
- **With [tool collapsing](configuration.md#tool-collapsing) on, expect more tools in the list while
  hosts run different versions of ssh-mcp.** Only the largest group of identical definitions is
  combined. The other hosts' tools are listed by themselves, for example `web01__privileged-command`.

The SSH rules tab shows the copy that is running. After a change to the server configuration it
also says what the next reload changes.

## The three layers

1. **Default list**: applies to every host.
2. **Group**: changes the default list for the hosts in it. A host is in one group at most.
3. **Host**: changes its group (or the default list) for that host only.

The most specific setting wins. With no file, every built-in rule is on.

## Built-in rules

| Id | Refuses |
|---|---|
| `write-dev-sd` | writing to a disk device |
| `fork-bomb` | a fork bomb |
| `power-state-or-eval` | shutdown, reboot, halt, poweroff and `eval` |
| `curl-pipe-shell` | piping a download into a shell |
| `dd-to-device` | `dd` onto a block device |
| `chown-root` | a recursive `chown` of `/` |
| `rm-root` | `rm -rf /` in any spelling |
| `mkfs` | formatting a device |
| `iptables-flush` | flushing the firewall rules |
| `chmod-777-root` | making `/` world-writable |
| `write-etc-cron` | writing to the cron folders |
| `write-etc-systemd` | writing to the systemd folder |
| `write-authorized-keys` | writing to an `authorized_keys` or `authorized_keys2` file |
| `too-large-to-read` | a command too large to read to the end |

Keep `too-large-to-read` on: without it, a command too large to read is held against the other
rules only as it was sent, not in what it carries.

**Switching a built-in rule off does not allow the command.** It only takes away the
"never". The command still goes through ssh-mcp's own policy (the host's tier, the
role and, where it is on, approval) and through the gateway's tool policy.

## Your own rules

There are two kinds:

- **`command`** refuses a command that matches a regular expression. All patterns
  together get 250 ms per command; if that runs out, the command is refused. A pattern
  matches only the text as sent: it does not see through quotes or backslashes, so
  `t''erraform destroy` gets past `terraform\s+destroy`. Use it to catch mistakes, not
  to stop someone who means to get round it.
- **`write-path`** protects a file or folder. It refuses any command that is not
  read-only and names the path, something in it or a folder above it, and SFTP uploads
  there. Everyday reads still work: `cat /srv/app/x | grep a | head`.

A `write-path` rule is strict on purpose and also refuses some harmless commands, for
example `cp -r /srv /mnt/b` with a rule on `/srv/app`. What it misses and what it refuses
needlessly is listed in
[UPSTREAM.md](../backends/ssh-mcp/UPSTREAM.md#custom-rules).

## The file

```json
{
  "version": 1,
  "defaults": {
    "builtin": { "power-state-or-eval": true },
    "custom": [
      { "id": "protect-app", "kind": "write-path", "path": "/srv/app", "label": "writing to the app folder", "enabled": true }
    ]
  },
  "groups": {
    "lab": {
      "builtin": { "power-state-or-eval": false },
      "custom": [
        { "id": "protect-app", "enabled": false },
        { "id": "no-drop", "kind": "command", "pattern": "\\bdrop\\s+database\\b", "label": "dropping a database", "enabled": true }
      ]
    }
  },
  "hosts": {
    "web01": { "group": "lab" },
    "gateway": { "gatewayHost": true }
  }
}
```

- `hosts` uses the backend names from `mcp_server.json`.
- An entry with only `id` and `enabled` switches an inherited rule on or off for that layer.
- Limits: 200 custom entries per layer, 100 groups, 256 KiB for the file.
- You can edit the file by hand. The gateway notices and writes the change to the audit
  log. A broken, too large, unreadable or deleted file changes nothing for hosts that are already running: they
  keep the last good rules. A host that starts without a valid file has every built-in
  rule on and none of your custom rules, until a valid file is back.
- Renaming or removing a server also updates its entry here. If the file is missing or
  broken at that moment, the entry stays as it was and the page says so (not for a file that was
  already missing when the gateway started: its entries are not known then).

## The gateway's own machine

If one of your SSH hosts is the machine the gateway runs on, mark it on the SSH rules tab
(`"gatewayHost": true`). On that host commands that are not read-only and SFTP uploads
can't touch the gateway's own files, and no rule or layer can switch this off. Protected are:

- the config folder and the install folder;
- the state folder (`PATCHBAY_STATE_DIR`, default `/var/lib/patchbay`);
- the audit log folder and the gateway's environment file;
- where set: the tool pins file, the mail accounts file, `INSTALLER_BASE_DIR` and `TOOLS_FOLDER`.

The page warns about a host that looks like this machine but is not marked. It recognises
the machine's own addresses, `localhost` and its host name, in `--host` or in the profiles of a
`--config` file. Mark the host yourself if it reaches the gateway in a way the page does not see:

- under another name, such as a DNS alias (names are not looked up);
- through ssh-mcp's default config file, `~/.config/ssh-mcp/config.toml`;
- through profiles not written as `[[profiles]]` tables with a plain `host = "…"` line, or that
  take the host from an ssh config (`sshConfigHost`).

Until a valid rules file has been loaded, this protection applies to **every** bundled host,
because the gateway's own machine can't be told apart yet.

## Letting an AI change rules

While at least one bundled host is configured and active there are two tools:

- `patchbay__ssh_rules_list` shows the rules and whether AI edits are allowed. It follows the
  normal tool policy.
- `patchbay__ssh_rules_set` changes one rule in the default list or a group. It never
  changes a host's own entry.

`ssh_rules_set` works only when all of this is true:

1. The tool policy allows `patchbay/ssh_rules_set` **by that name**. `*` and `patchbay/*` are
   not enough, and neither is having no policy file.
2. **Allow AI rule edits** is on in the SSH rules tab. Only the admin page can switch it.
   It locks itself again after the time you set (1 to 1440 whole minutes, 60 unless you change
   it; empty means it stays unlocked until you lock it) and whenever the gateway restarts.
3. A valid rules file exists and, if one of your SSH hosts is the gateway's own machine, it is marked.

(`__` is the default separator, see `configuration.md`.)

## Audit log

Every change made while the gateway runs is recorded with who made it (admin, AI caller or a
hand edit) as `event: "ssh-rules"`, every refused AI edit as `event: "ssh-rules-refused"`, and
every lock or unlock of AI edits as `event: "admin-lock"`. The fields are in
[configuration.md](configuration.md#audit-log).

The gateway checks for hand edits every 3 seconds. A broken, missing or unreadable file is
recorded once two checks in a row found it that way, since an editor may still be saving it.
**A hand edit made while the gateway is stopped is not recorded:** the file found at the start
is the starting point.

## Commands with more than one line

Off by default. The switch at the top of the tab, **Allow commands with more than one
line**, saves `"ssh": { "multiLineCommands": true }` in `tool_policy.json` (see
[configuration.md](configuration.md#ssh-section)). Then `run-command`,
`destructive-command` and `privileged-command` accept a script of several lines, and the
rules check every line, as they check `a; b`. A here-document fed to a shell
(`sh <<'EOF'`) is checked like a command of its own. `read-command` and commands in a
session stay single-line. With the switch off, a line break is refused and the AI is told
to upload the script with `sftp-upload` and run it by path.

## Turning the rules off for one person

`"people": { "alice": { "sshRules": "off" } }` in `tool_policy.json` (see
[configuration.md](configuration.md#people-section)) sends alice's calls to bundled hosts
without the built-in rules and your own rules, on every host she may use. **Her AI can then
reboot servers and change login keys.** The fixed protection of the gateway's own files still
applies, `read-command` stays read-only, and each host's own role, sudo, approval and denylist
settings stay. Only her calls are affected: someone else's commands on the same host, or in
a terminal session she used, are still checked. What her commands left in a session (aliases,
functions, variables, traps) stays there, though, and a later command of someone else's can
run it: don't share a session she used with someone who keeps the rules. Each of her calls
is logged with `limitsOff: ["sshRules"]`.

## Moving files

`sftp-upload-file` and `sftp-download-file` copy between a server and a folder on the
*gateway*. The gateway makes that folder, `PATCHBAY_TRANSFER_DIR` (default
`/var/lib/patchbay/transfer`, mode 0700), and gives each caller a folder of their own
inside it. `localPath` is a file name in the caller's own folder, such as `build.tar.gz`
or `logs/app.log`; a path that leads out of it, or a path on the caller's own computer,
is refused with an explanation. One caller never sees another's files.

- Limits: 256 MiB a file (also where a host's own ssh-mcp config allows more), 2 GiB a caller, and at least 1 GiB of disk left free.
- Files are removed after 24 hours, and when their user is deleted on the Users tab. A new
  user with the same name starts with an empty folder.
- To get a file from or to the computer the AI runs on, the AI calls
  `patchbay__transfer_link` (`direction`: `upload` or `download`, and the file name). It
  gets a link and a `curl` command to run on that computer. A link works once, for one
  file, for 10 minutes. This needs an AI app that can run commands on the computer, such
  as Claude Code; others can still send text files with `sftp-upload`.
- The link's address is `PATCHBAY_PUBLIC_URL`, else the address the client used. Over
  stdio there is no link tool.
- The tool policy decides who may use the link tool, as `patchbay/transfer_link`, and the
  two file tools, as for any other tool. The link tool is a write tool: `call_read`
  refuses it.
- Every link and transfer is in the audit log (`"event": "transfer"`): who, which file,
  how many bytes. Never the link or the file's contents.
- Behind a reverse proxy, let `/transfer/` take bodies of 256 MiB and long uploads. Turn off
  logging of that path if you can: the link is in the address, though it works only once.
- A link already given out works until it is used or its 10 minutes are over, also when the
  caller loses access meanwhile.
- On a Windows gateway there is no folder, and the two tools and the link tool are not
  offered.

## 3D map

**Show a 3D map** near the bottom of the tab draws the default list, groups and hosts. A host
lights up when one of its commands is refused. It is off by default and changes nothing by
itself; everything it shows is also in the lists above it.
