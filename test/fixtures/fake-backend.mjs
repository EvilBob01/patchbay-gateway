#!/usr/bin/env node
// A stand-in MCP backend for the offline tests: a stdio server with a fixed,
// ssh-mcp-like tool set that echoes every call back as JSON.
//
//   node fake-backend.mjs [ssh-mcp] --name=<backend> [--drift] [--extra]
//
// The bare `ssh-mcp` word is ignored here; it is only there so trifecta.ts
// recognises the backend as an ssh-mcp one from its command line.
//   --drift  read-command gets a different description (a schema that drifted)
//   --extra  one more tool, tail-log, that the other backends do not have
//   --annotated  read-command carries a title and annotations, and one more
//            tool, status, declares an outputSchema
//   --clash  one more tool named activate (clashes with a lazy meta-tool name)
//   --progress  one more tool, long-task, that reports progress (when the
//            request carries a progressToken) and echoes the _meta it received
//   --pidfile=<file>  write this process's pid there on start (crash tests)
//   --crashable  one more tool, crash, that exits the process mid-call
//   --fail-if=<file>  exit at once, before speaking MCP, while <file> exists
//            (a backend that cannot be (re)connected)
//   --hang-if-pid=<file>  hang: while <file> holds this process's pid, every
//            incoming request (ping included) is swallowed unanswered, but the
//            process stays alive and connected (health-probe tests)
//   --pinglog=<file>  append a line to <file> for every ping received
//   --no-ping  answer ping with "method not found" (-32601)
//   --start-delay-ms=<n>  wait n ms before speaking MCP (a slow (re)connect)
//   --defs=<file>  patch the tool set from a JSON file, re-read on every
//            tools/list: {"<tool>": {fields to merge} | null (removes it),
//            "+<tool>": {description, inputSchema?} (adds one)}. When the file
//            changes, sends notifications/tools/list_changed.
//   --resources=<n>  serve n resources res://<backend>/<i> (with description,
//            mimeType and _meta) plus shared://common, two per resources/list
//            page; resources/read echoes the backend and URI
//   --loop-cursor  resources/list always returns the same nextCursor
//   --prompts  serve prompts greet-<backend> (with an argument) and
//            shared-prompt; prompts/get echoes the backend, name and arguments
//   --templates  serve two resource templates, one per page
//   --transfer  two more tools, sftp-upload-file and sftp-download-file
//   --record=<file>  append each call's arguments to <file>, one JSON line each
//   --echo-meta  every echoed call also returns the _meta it received
//            (without progressToken) as `meta`
// Always: a call whose `command` argument starts with "fail:" returns a result
// flagged isError whose text is the rest of the command (audit errorText tests).
// Always: "throw:<text>" answers with a JSON-RPC error whose message is <text>
// (code -32603, or <code> with "throw:<code>:<text>").
// Always: "sleep:<ms>" answers after <ms>; "tick:<n>:<ms>" answers after n
// steps of <ms>, reporting progress after each step when the request carries
// a progressToken (call timeout tests). Both echo like any other call.
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema, ListResourcesRequestSchema, ReadResourceRequestSchema,
  ListPromptsRequestSchema, GetPromptRequestSchema, ListResourceTemplatesRequestSchema, McpError } from '@modelcontextprotocol/sdk/types.js';
import { readFileSync, watchFile, writeFileSync, existsSync, appendFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const name = (argv.find(a => a.startsWith('--name=')) || '--name=?').slice('--name='.length);
const drift = argv.includes('--drift');
const extra = argv.includes('--extra');
const annotated = argv.includes('--annotated');
const clash = argv.includes('--clash');
const progress = argv.includes('--progress');
const crashable = argv.includes('--crashable');
const argValue = (flag) => { const a = argv.find(x => x.startsWith(`${flag}=`)); return a ? a.slice(flag.length + 1) : undefined; };
const failIf = argValue('--fail-if');
if (failIf && existsSync(failIf)) process.exit(3);
const pidfile = argValue('--pidfile');
if (pidfile) writeFileSync(pidfile, String(process.pid));

const command = { type: 'object', properties: { command: { type: 'string', description: 'Shell command' }, profile: { type: 'string' } }, required: ['command'] };
const tools = [
  { name: 'run-command', description: 'Run a shell command on the remote server.', inputSchema: command },
  { name: 'read-command', description: drift ? 'Run a read-only command (old wording).' : 'Run a read-only command.', inputSchema: command,
    ...(annotated ? { title: 'Read-only command', annotations: { readOnlyHint: true, openWorldHint: false } } : {}) },
  ...(extra ? [{ name: 'tail-log', description: 'Tail a log file.', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } }] : []),
  ...(annotated ? [{ name: 'status', description: 'Report status.', inputSchema: { type: 'object', properties: {} },
    outputSchema: { type: 'object', properties: { up: { type: 'boolean' } }, required: ['up'] } }] : []),
  ...(progress ? [{ name: 'long-task', description: 'A task that reports progress.', inputSchema: { type: 'object', properties: {} } }] : []),
  ...(crashable ? [{ name: 'crash', description: 'Exit the backend process mid-call.', inputSchema: { type: 'object', properties: {} } }] : []),
  ...(clash ? [{ name: 'activate', description: 'A real tool that happens to be called activate.', inputSchema: { type: 'object', properties: {} } }] : []),
  ...(argv.includes('--transfer') ? ['sftp-upload-file', 'sftp-download-file'].map(name => ({ name, description: `Fake ${name}.`,
    inputSchema: { type: 'object', properties: { localPath: { type: 'string' }, remotePath: { type: 'string' } } } })) : []),
];
const recordFile = argValue('--record');

const resourceCount = argValue('--resources') !== undefined ? Number(argValue('--resources')) : undefined;
const loopCursor = argv.includes('--loop-cursor');
const withPrompts = argv.includes('--prompts');
const withTemplates = argv.includes('--templates');
const echoMeta = argv.includes('--echo-meta');
const server = new Server({ name: 'fake-backend', version: '1.0.0' }, { capabilities: {
  tools: { listChanged: true },
  ...(resourceCount !== undefined || withTemplates ? { resources: {} } : {}),
  ...(withPrompts ? { prompts: {} } : {}),
} });
if (resourceCount !== undefined) {
  const all = [
    ...Array.from({ length: resourceCount }, (_, i) => ({
      uri: `res://${name}/${i}`, name: `${name}-res-${i}`, description: `Resource ${i} of ${name}.`,
      mimeType: 'text/plain', _meta: { origin: name } })),
    { uri: 'shared://common', name: `${name}-common`, description: `Common resource from ${name}.` },
  ];
  server.setRequestHandler(ListResourcesRequestSchema, async (req) => {
    if (loopCursor) return { resources: all.slice(0, 2), nextCursor: 'again' };
    const start = Number(req.params?.cursor || 0);
    const next = start + 2;
    return { resources: all.slice(start, next), ...(next < all.length ? { nextCursor: String(next) } : {}) };
  });
  server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
    if (!all.some(r => r.uri === req.params.uri)) throw new McpError(-32602, `no such resource ${req.params.uri}`);
    return { contents: [{ uri: req.params.uri, mimeType: 'text/plain', text: JSON.stringify({ backend: name, uri: req.params.uri }) }] };
  });
}
if (withTemplates) {
  const templates = [
    { uriTemplate: `tpl://${name}/{a}`, name: 'first', description: 'First template.' },
    { uriTemplate: `tpl://${name}/{b}/x`, name: 'second' },
  ];
  server.setRequestHandler(ListResourceTemplatesRequestSchema, async (req) => {
    const i = Number(req.params?.cursor || 0);
    return { resourceTemplates: templates.slice(i, i + 1), ...(i + 1 < templates.length ? { nextCursor: String(i + 1) } : {}) };
  });
}
if (withPrompts) {
  const prompts = [
    { name: `greet-${name}`, title: `Greet from ${name}`, description: `Say hello from ${name}.`,
      arguments: [{ name: 'who', description: 'Whom to greet', required: true }], _meta: { origin: name } },
    { name: 'shared-prompt', description: `Shared prompt from ${name}.` },
  ];
  server.setRequestHandler(ListPromptsRequestSchema, async () => ({ prompts }));
  server.setRequestHandler(GetPromptRequestSchema, async (req) => {
    if (!prompts.some(p => p.name === req.params.name)) throw new McpError(-32602, `no such prompt ${req.params.name}`);
    return { messages: [{ role: 'user', content: { type: 'text', text: JSON.stringify({ backend: name, prompt: req.params.name, args: req.params.arguments ?? {} }) } }] };
  });
}
const defsArg = argv.find(a => a.startsWith('--defs='));
const defsFile = defsArg ? defsArg.slice('--defs='.length) : undefined;
const readDefs = () => {
  if (!defsFile) return {};
  try { return JSON.parse(readFileSync(defsFile, 'utf-8') || '{}'); } catch { return {}; }
};
const currentTools = () => {
  const defs = readDefs();
  const out = [];
  for (const t of tools) {
    if (!(t.name in defs)) { out.push(t); continue; }
    if (defs[t.name] !== null) out.push({ ...t, ...defs[t.name] });
  }
  for (const [k, v] of Object.entries(defs)) {
    if (k.startsWith('+') && v) out.push({ name: k.slice(1), inputSchema: { type: 'object', properties: {} }, ...v });
  }
  return out;
};
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: currentTools() }));
if (defsFile) {
  watchFile(defsFile, { interval: 100 }, () => {
    server.sendToolListChanged().catch(() => {});
  });
}
server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
  if (req.params.name === 'crash') process.exit(1);
  if (recordFile) appendFileSync(recordFile, JSON.stringify({ tool: req.params.name, args: req.params.arguments ?? {} }) + '\n');
  if (req.params.name === 'long-task') {
    const token = req.params._meta?.progressToken;
    if (token !== undefined) {
      for (const n of [1, 2]) {
        await extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress: n, total: 2, message: `${name} step ${n}` } });
      }
    }
    const { progressToken: _t, ...meta } = req.params._meta ?? {};
    return { content: [{ type: 'text', text: JSON.stringify({ backend: name, tool: 'long-task', meta, hadToken: token !== undefined }) }] };
  }
  const cmd = req.params.arguments?.command;
  if (typeof cmd === 'string' && cmd.startsWith('sleep:')) {
    await new Promise(r => setTimeout(r, Number(cmd.slice('sleep:'.length))));
  }
  if (typeof cmd === 'string' && cmd.startsWith('tick:')) {
    const [, n, ms] = cmd.split(':').map(Number);
    const token = req.params._meta?.progressToken;
    for (let i = 1; i <= n; i++) {
      await new Promise(r => setTimeout(r, ms));
      if (token !== undefined) await extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress: i, total: n } });
    }
  }
  if (typeof cmd === 'string' && cmd.startsWith('fail:')) {
    return { isError: true, content: [{ type: 'text', text: cmd.slice('fail:'.length) }] };
  }
  const thrown = typeof cmd === 'string' && /^throw:(?:(-\d+):)?(.*)$/s.exec(cmd);
  if (thrown) throw new McpError(Number(thrown[1] ?? -32603), thrown[2]);
  return echo(req);
});
const echo = (req) => ({
  content: [
    { type: 'text', text: JSON.stringify({ backend: name, tool: req.params.name, args: req.params.arguments ?? {},
      ...(echoMeta ? { meta: (({ progressToken: _t, ...m }) => m)(req.params._meta ?? {}) } : {}) }) },
    { type: 'text', text: 'end' },
  ],
});
const hangIfPid = argValue('--hang-if-pid');
const pinglog = argValue('--pinglog');
const noPing = argv.includes('--no-ping');
const startDelay = Number(argValue('--start-delay-ms') || 0);
if (startDelay > 0) await new Promise(r => setTimeout(r, startDelay));
const transport = new StdioServerTransport();
await server.connect(transport);
if (hangIfPid || pinglog || noPing) {
  const hanging = () => {
    try { return existsSync(hangIfPid) && readFileSync(hangIfPid, 'utf-8').trim() === String(process.pid); } catch { return false; }
  };
  const deliver = transport.onmessage;
  transport.onmessage = (msg, extra) => {
    if (hangIfPid && msg.id !== undefined && hanging()) return; // never answered
    if (msg.method === 'ping') {
      if (pinglog) appendFileSync(pinglog, '1\n');
      if (noPing) {
        transport.send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } }).catch(() => {});
        return;
      }
    }
    deliver(msg, extra);
  };
}
