#!/usr/bin/env node
// A 2026-07-28-capable stdio backend on SDK 2.4 (serveStdio serves both eras:
// server/discover for a negotiating client, initialize for a 2025 one).
//
//   node modern-backend.mjs --name=<backend>
//
// Tools:
//   hello    plain text result, echoes the era the call was served on
//   confirm  answers input_required (MRTR elicitation) unless the retried
//            request carries an accepted confirmation
// Resources:
//   res://<name>/doc  read result carries the backend's own cache hints
//                     (cacheScope "public", ttlMs 60000)
import { Server, inputRequired, acceptedContent } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';

const name = (process.argv.find(a => a.startsWith('--name=')) || '--name=modern').slice('--name='.length);

serveStdio((ctx) => {
  const server = new Server({ name: `modern-backend-${name}`, version: '0.0.1' }, { capabilities: { tools: {}, resources: {} } });
  server.setRequestHandler('tools/list', async () => ({
    tools: [
      { name: 'hello', description: 'Say hello.', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
      { name: 'confirm', description: 'Ask the user to confirm, then act.', inputSchema: { type: 'object', properties: {} } },
    ],
  }));
  server.setRequestHandler('tools/call', async (req, rctx) => {
    if (req.params.name === 'hello') return { content: [{ type: 'text', text: `hello from ${name} (${ctx.era})` }] };
    if (req.params.name === 'confirm') {
      const ok = acceptedContent(rctx.mcpReq.inputResponses, 'confirm');
      if (ok?.confirm === true) return { content: [{ type: 'text', text: 'confirmed' }] };
      return inputRequired({
        inputRequests: {
          confirm: inputRequired.elicit({
            message: 'Really?',
            requestedSchema: { type: 'object', properties: { confirm: { type: 'boolean' } }, required: ['confirm'] },
          }),
        },
      });
    }
    throw new Error(`unknown tool ${req.params.name}`);
  });
  server.setRequestHandler('resources/list', async () => ({ resources: [{ uri: `res://${name}/doc`, name: 'doc' }] }));
  server.setRequestHandler('resources/read', async (req) => ({
    contents: [{ uri: req.params.uri, text: `doc from ${name}` }],
    cacheScope: 'public',
    ttlMs: 60_000,
  }));
  return server;
});
