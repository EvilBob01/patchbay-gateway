# Backend plugins

A backend plugin is an MCP server installed on the gateway host that ships a small
manifest. Each installed plugin appears as its own choice in the admin UI's **Add Server**
wizard, next to SSH host, MCP package and the rest. The admin fills in a few fields
(a device address, a username, a password) and the wizard writes an ordinary
`mcp_server.json` entry. Nothing about a plugin is special at run time.

Use a plugin when a backend needs more than a package name or a URL: a device CLI, a
vendor tool, anything installed from a private or vendor source. For a one-off program,
use the wizard's **Custom command** type instead.

## Where plugins live

The gateway scans `PATCHBAY_PLUGINS_DIR` (default `/opt/patchbay-backends`). It looks for:

```
<plugins dir>/<plugin>/<version>/patchbay-plugin.json
<plugins dir>/<plugin>/patchbay-plugin.json
```

With several versions of a plugin installed, the highest version is offered. A manifest
that is missing, over 64 KB, not valid JSON or fails validation is skipped, and the reason
is logged as a warning. It never stops the gateway or the other plugins. The service user
needs read access to the directory. Keep it writable only by the account that installs
backends: a manifest names a command the gateway will run once an admin saves the entry.

The wizard reads the list each time it opens (`GET /admin/plugins`, admin login
required), so a plugin installed while the gateway runs shows up without a restart.

## The manifest

```json
{
  "schema": 1,
  "id": "example-device",
  "title": "Example Device",
  "description": "Example Device CLI over SSH",
  "defaultName": "device",
  "command": "node",
  "args": [
    "{pluginDir}/index.js",
    "--host", "{host}",
    "--user", "{user}",
    "--name", "Example Device ({host})",
    { "when": "port", "args": ["--port", "{port}"] }
  ],
  "env": { "DEVICE_PASSWORD": "{password}" },
  "installDirectory": "{pluginDir}",
  "fields": [
    { "id": "host", "label": "Device IP", "required": true, "placeholder": "192.0.2.10" },
    { "id": "user", "label": "Username", "required": true, "default": "admin" },
    { "id": "port", "label": "SSH port", "type": "number" },
    { "id": "password", "label": "Password", "type": "password", "required": true }
  ]
}
```

| Key | Required | |
|---|---|---|
| `schema` | yes | Always `1`. |
| `id` | yes | Lowercase letters, digits, `.`, `-`, `_`; at most 64 characters. Must be unique; the first plugin found with an id wins. |
| `title` | yes | Name shown in the wizard (80 characters). |
| `description` | no | One line shown under the title (300 characters). |
| `defaultName` | no | Pre-fills the server name. Defaults to `id`. |
| `command` | yes | Program to run. |
| `args` | no | List of arguments. Each string is exactly one argument. An object `{ "when": "<field>", "args": [...] }` adds its arguments only when that field has a value. |
| `env` | no | Environment variables for the process. |
| `installDirectory` | no | Working directory recorded in the entry. |
| `fields` | no | What the wizard asks for (at most 24). |

Each field has an `id` (letters, digits, `_`), a `label`, and optionally:
- `type`: `text` (default), `password`, `number` or `select`. A `select` also needs `options`, a list of strings;
- `required`: `true` to refuse an empty value;
- `default`, `placeholder` and `help`: text shown in the form.

`{field}` placeholders in `command`, `args`, `env` and `installDirectory` take the
admin's answers. `{pluginDir}` is the absolute directory the manifest was found in.
There is no escaping, and a placeholder that names no field is a validation error. There
is no shell either: a value with spaces stays one argument.

**Secrets.** Give a secret field `"type": "password"`. The wizard's review step shows its
value as `********` wherever it lands, and shows every environment value as `********`
too. The saved entry holds the real value, and the admin UI masks it afterwards like any
other credential (see [configuration.md](configuration.md#importing-from-a-client-config)).
Prefer passing a secret by environment variable rather than as an argument, because
arguments appear in the process list.

## Shipping one

A plugin author adds `patchbay-plugin.json` to the install tree, next to the code, and
installs the tree under `<plugins dir>/<plugin>/<version>/`. The manifest is data: the
gateway runs nothing from it until the admin finishes the wizard and saves.
