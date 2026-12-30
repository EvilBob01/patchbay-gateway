/**
 * Patchbay: the transfer root under the gateway (src/patchbay/transfer-root.ts).
 * PATCHBAY_SSH_TRANSFER_ROOT wins over `defaults.transferRoot`; with
 * PATCHBAY_SSH_HOST set and no root the two file tools are not offered; without
 * either variable, the config decides, as upstream.
 */
import { describe, expect, it, vi } from 'vitest';
import { McpServer } from '@modelcontextprotocol/server';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { registerTools } from '../../../src/tools/registry.js';
import { DEFAULT_RULES, PolicyEngine } from '../../../src/policy/engine.js';
import { GATEWAY_MAX_FILE_BYTES, fileTransferLimit, transferRootFor } from '../../../src/patchbay/transfer-root.js';
import type { LocalPathContext } from '../../../src/tools/local-path.js';

const FILE_TOOLS = ['sftp-download-file', 'sftp-upload-file'];

async function listTools(localPath: LocalPathContext) {
  const server = new McpServer({ name: 't', version: '0' }, { capabilities: { tools: {} } });
  registerTools(server, {} as any, new PolicyEngine(DEFAULT_RULES), { record: async () => {} } as any, { localPath });
  const client = new Client({ name: 'c', version: '0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  const tools = (await client.listTools()).tools;
  await client.close();
  await server.close();
  return tools;
}
const toolNames = async (localPath: LocalPathContext) => (await listTools(localPath)).map((t) => t.name);

describe('transferRootFor', () => {
  it('the gateway root wins over the config', () => {
    expect(transferRootFor('/srv/cfg', { PATCHBAY_SSH_TRANSFER_ROOT: '/var/lib/patchbay/transfer', PATCHBAY_SSH_HOST: 'web01' }))
      .toEqual({ transferRoot: '/var/lib/patchbay/transfer', fixedByGateway: true });
  });
  it('under the gateway without a root: none, whatever the config says', () => {
    expect(transferRootFor('/srv/cfg', { PATCHBAY_SSH_HOST: 'web01', PATCHBAY_SSH_TRANSFER_ROOT: '' }))
      .toEqual({ transferRoot: undefined, fixedByGateway: true });
    expect(transferRootFor('/srv/cfg', { PATCHBAY_SSH_HOST: 'web01' }))
      .toEqual({ transferRoot: undefined, fixedByGateway: true });
  });
  it('without the gateway: the config, as upstream', () => {
    expect(transferRootFor('/srv/cfg', {})).toEqual({ transferRoot: '/srv/cfg', fixedByGateway: false });
    expect(transferRootFor(undefined, {})).toEqual({ transferRoot: undefined, fixedByGateway: false });
  });
});

describe('the two file tools', () => {
  it('are not offered under the gateway without a root', async () => {
    const names = await toolNames(transferRootFor('/srv/cfg', { PATCHBAY_SSH_HOST: 'web01' }));
    for (const t of FILE_TOOLS) expect(names).not.toContain(t);
    expect(names).toContain('sftp-upload');
    expect(names).toContain('sftp-list');
  });
  it('are offered under the gateway with a root', async () => {
    const names = await toolNames(transferRootFor(undefined, { PATCHBAY_SSH_HOST: 'web01', PATCHBAY_SSH_TRANSFER_ROOT: '/r' }));
    for (const t of FILE_TOOLS) expect(names).toContain(t);
  });
  it('under the gateway say that localPath is a file name in the transfer folder', async () => {
    const tools = await listTools(transferRootFor(undefined, { PATCHBAY_SSH_HOST: 'web01', PATCHBAY_SSH_TRANSFER_ROOT: '/r' }));
    for (const name of FILE_TOOLS) {
      const t = tools.find((x) => x.name === name)!;
      expect(t.description).toMatch(/transfer folder on the gateway/);
      expect((t.inputSchema.properties as any).localPath.description).toMatch(/^File name in your transfer folder on the gateway/);
    }
  });
  it('without the gateway keep upstream\'s words', async () => {
    const tools = await listTools(transferRootFor('/srv/cfg', {}));
    for (const name of FILE_TOOLS) {
      const t = tools.find((x) => x.name === name)!;
      expect(t.description).toMatch(/transferRoot directory the operator configured/);
      expect((t.inputSchema.properties as any).localPath.description).toMatch(/inside defaults\.transferRoot$/);
    }
  });
  it('are offered without the gateway, with or without a root, as upstream', async () => {
    for (const configured of [undefined, '/srv/cfg']) {
      const names = await toolNames(transferRootFor(configured, {}));
      for (const t of FILE_TOOLS) expect(names).toContain(t);
    }
  });
});

// Under the gateway there is usually no config.toml: the host comes from the
// command line. The file tools must still work then.
describe.skipIf(process.platform === 'win32')('the file tools under the gateway without a config file', () => {
  it('read a file in the transfer root', async () => {
    const { mkdtempSync, writeFileSync, chmodSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const { localFileForRead } = await import('../../../src/tools/local-path.js');
    const root = mkdtempSync(path.join(tmpdir(), 'pb-root-'));
    try {
      chmodSync(root, 0o700);
      writeFileSync(path.join(root, 'a.txt'), 'hello');
      const ctx = { ...transferRootFor(undefined, { PATCHBAY_SSH_HOST: 'web01', PATCHBAY_SSH_TRANSFER_ROOT: root }),
        configPath: path.join(root + '-missing', 'ssh-mcp', 'config.toml') };
      const file = await localFileForRead(ctx, 'a.txt');
      expect(file.size).toBe(5);
      await file.handle.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// The gateway holds room for its largest file; a profile's own limit may be lower, never higher.
describe('the largest file under the gateway', () => {
  it('is the gateway\'s, whatever the profile allows; without the gateway the profile decides', () => {
    const gateway = transferRootFor(undefined, { PATCHBAY_SSH_HOST: 'web01', PATCHBAY_SSH_TRANSFER_ROOT: '/r' });
    expect(fileTransferLimit(gateway, 10 * GATEWAY_MAX_FILE_BYTES)).toBe(GATEWAY_MAX_FILE_BYTES);
    expect(fileTransferLimit(gateway, 1000)).toBe(1000);
    expect(fileTransferLimit(transferRootFor('/srv/cfg', {}), 10 * GATEWAY_MAX_FILE_BYTES)).toBe(10 * GATEWAY_MAX_FILE_BYTES);
  });

  it.skipIf(process.platform === 'win32')('is what both file tools hand to the SFTP client', async () => {
    const { mkdtempSync, writeFileSync, chmodSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const { createHarness } = await import('../tools/harness.js');
    const { SftpClient } = await import('../../../src/ssh/sftp.js');
    const root = mkdtempSync(path.join(tmpdir(), 'pb-cap-'));
    const limits: number[] = [];
    const stop = new Error('stop here');
    const down = vi.spyOn(SftpClient.prototype, 'downloadFile').mockImplementation(async (_p: any, _s: any, opts: any) => { limits.push(opts.maxBytes); throw stop; });
    const up = vi.spyOn(SftpClient.prototype, 'uploadFile').mockImplementation((async (...args: any[]) => { limits.push(args.find((a) => a?.maxBytes !== undefined).maxBytes); throw stop; }) as any);
    chmodSync(root, 0o700);
    writeFileSync(path.join(root, 'a.txt'), 'hello');
    const h = await createHarness({ role: 'admin', approvalPolicy: 'auto', transferMaxBytes: 10 * GATEWAY_MAX_FILE_BYTES } as any,
      { localPath: { transferRoot: root, fixedByGateway: true } });
    try {
      await h.client.callTool({ name: 'sftp-download-file', arguments: { remotePath: '/tmp/a', localPath: 'b.txt' } });
      await h.client.callTool({ name: 'sftp-upload-file', arguments: { localPath: 'a.txt', remotePath: '/tmp/a' } });
      expect(limits).toEqual([GATEWAY_MAX_FILE_BYTES, GATEWAY_MAX_FILE_BYTES]);
    } finally {
      await h.close();
      down.mockRestore();
      up.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
