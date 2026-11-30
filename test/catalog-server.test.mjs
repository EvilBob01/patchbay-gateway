// The bundled catalog-server's tool definitions, as the gateway pins them
// (src/toolPins.ts). A dependency update can change the advertised JSON schema
// with no source change (zod 4's converter drops `additionalProperties:false`),
// and every installed gateway would then withhold both tools until an admin
// approves them. If a change here is intended, update the hashes and say so in
// the CHANGELOG.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const { hashDefinition } = await import('../build/toolPins.js');
const SERVER = fileURLToPath(new URL('../catalog-server/index.js', import.meta.url));

const PINNED = {
  list_available_connectors: '1bf5a6ceaabf88645e0e051b9b915d83ed639a4463fa06e1f1f13b42bc83eada',
  request_connector: '055d7ea903e9efb79ae0de1600bce0560a11db67f757e0848960e774a433eaba',
};

test('catalog-server tool definitions still match their pins', async () => {
  const client = new Client({ name: 'catalog-pin-test', version: '1.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER], stderr: 'ignore' }));
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(Object.fromEntries(tools.map(t => [t.name, hashDefinition(t)])), PINNED);
  } finally {
    await client.close();
  }
});
