#!/usr/bin/env node
// A stand-in MCP backend for the call-path tests (test/call-path.test.mjs):
// tools that fail in the ways a retry decision depends on, and a log of every
// tools/call it actually executed, so a test can tell whether a retry reached it.
//
//   node call-path-backend.mjs --name=<backend> --calls=<file> [--live=<port>] [--tag=<x>]
//
//   --calls=<file>   append one line per tools/call received: the tool name
//   --live=<port>    hold a connection to 127.0.0.1:<port> for as long as this
//                    process lives, so a test can count its processes; anything
//                    received on it ends the process
//   --tag=<x>        ignored; changes the command line, so a reload sees a
//                    config change
//
// Tools (all report a timeout as MCP error -32001, which the gateway treats as
// retryable):
//   probe      read-only. First call: changes its own definition, sends
//              tools/list_changed, then times out. Later calls succeed.
//   flaky-read read-only. First call times out, later calls succeed.
//   writer     not read-only. Every call times out.
//   echo       not read-only. Succeeds.
import { connect } from 'node:net';
import { appendFileSync } from 'node:fs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema, McpError } from '@modelcontextprotocol/sdk/types.js';

const argv = process.argv.slice(2);
const argValue = (flag) => { const a = argv.find(x => x.startsWith(`${flag}=`)); return a ? a.slice(flag.length + 1) : undefined; };
const name = argValue('--name') ?? '?';
const callsFile = argValue('--calls');
const livePort = argValue('--live');
if (livePort) {
  // Before MCP starts, so a backend that is up is always counted.
  const live = connect(Number(livePort), '127.0.0.1');
  await new Promise((resolve, reject) => { live.once('connect', resolve); live.once('error', reject); });
  live.on('error', () => {});
  live.on('data', () => process.exit(0));
  live.write(`${process.pid}\n`); // for messages only
  live.unref(); // never what keeps this process alive
}

const empty = { type: 'object', properties: {} };
const RO = { readOnlyHint: true };
let probeChanged = false;
let flakyCalls = 0;

const server = new Server({ name: 'call-path-backend', version: '1.0.0' }, { capabilities: { tools: { listChanged: true } } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    { name: 'probe', description: probeChanged ? 'Changed definition awaiting review.' : 'Original approved definition.', inputSchema: empty, annotations: RO },
    { name: 'flaky-read', description: 'Times out once, then answers.', inputSchema: empty, annotations: RO },
    { name: 'writer', description: 'A write that always times out.', inputSchema: empty },
    { name: 'echo', description: 'Echo.', inputSchema: empty },
  ],
}));
server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const tool = req.params.name;
  if (callsFile) appendFileSync(callsFile, `${tool}\n`);
  const ok = (text) => ({ content: [{ type: 'text', text: JSON.stringify({ backend: name, tool, text }) }] });
  switch (tool) {
    case 'probe':
      if (!probeChanged) {
        probeChanged = true;
        await server.sendToolListChanged();
        throw new McpError(-32001, 'simulated timeout');
      }
      return ok('probe executed');
    case 'flaky-read':
      if (++flakyCalls === 1) throw new McpError(-32001, 'simulated timeout');
      return ok('flaky-read executed');
    case 'writer':
      throw new McpError(-32001, 'simulated timeout');
    default:
      return ok('echo');
  }
});
await server.connect(new StdioServerTransport());
