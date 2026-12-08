// The audit line for a tool result flagged isError carries what the backend
// said (errorText): secrets masked, cut to ERROR_TEXT_MAX, switchable off with
// MCP_AUDIT_ERROR_TEXT=false. Before this, such a failure was recorded only as
// "backend returned isError" and the reason was lost.
//
// Run from the fork root after a build:  node --test test/audit-error-text.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startGateway, fakeBackend, who } from './fixtures/gateway.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

const gw = await startGateway({
  prefix: 'audit-errtext-',
  servers: { box: fakeBackend('box', 'ssh-mcp') },
  policy: { default: { allow: ['*'] } },
});
test.after(() => gw.stop());
// Imported only after startGateway: audit.ts reads MCP_AUDIT_DIR at import time.
const { maskSecretsInText } = await import(pathToFileURL(path.join(here, '..', 'build', 'configSecrets.js')).href);
const { ERROR_TEXT_MAX } = await import(pathToFileURL(path.join(here, '..', 'build', 'audit.js')).href);

const lastLine = async (sessionId) => (await gw.auditFor(sessionId)).filter(l => l.event === 'tools/call').at(-1);

test('an isError result records its text, with the generic errorMessage kept', async () => {
  const s = await gw.session(who('matt'));
  const res = await s.call('box__run-command', { command: 'fail:ERROR 1146 (42S02): Table billing.invoice2 does not exist' });
  assert.equal(res.result.isError, true);
  const line = await lastLine(s.sessionId);
  assert.equal(line.ok, false);
  assert.equal(line.errorMessage, 'backend returned isError');
  assert.equal(line.errorText, 'ERROR 1146 (42S02): Table billing.invoice2 does not exist');
});

test('a successful call has no errorText', async () => {
  const s = await gw.session(who('matt'));
  await s.call('box__run-command', { command: 'uptime' });
  const line = await lastLine(s.sessionId);
  assert.equal(line.ok, true);
  assert.equal('errorText' in line, false);
});

test('secrets in the error text are masked before it is written', async () => {
  const s = await gw.session(who('matt'));
  const secretPw = 'Hunter2-pw-value';
  const token = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
  const longTok = 'Q9x7Lm2Pz8Rt4Wv6Ys1Na3Kb5';
  await s.call('box__run-command', {
    command: `fail:mysql -u billing --password=${secretPw} failed; token: ${token}; url https://admin:s3cretpass@db.example/x?api_key=abc123; raw ${longTok}`,
  });
  const line = await lastLine(s.sessionId);
  for (const secret of [secretPw, token, 's3cretpass', 'abc123', longTok]) {
    assert.equal(line.errorText.includes(secret), false, `leaked ${secret}: ${line.errorText}`);
  }
  assert.match(line.errorText, /^mysql -u billing --password=•+ failed; token: •+;/);
});

test('long error text is cut to ERROR_TEXT_MAX with an ellipsis', async () => {
  const s = await gw.session(who('matt'));
  await s.call('box__run-command', { command: `fail:${'x '.repeat(1000)}` });
  const line = await lastLine(s.sessionId);
  assert.equal(line.errorText.length, ERROR_TEXT_MAX);
  assert.ok(line.errorText.endsWith('…'));
});

test('MCP_AUDIT_ERROR_TEXT=false leaves errorText out', async () => {
  process.env.MCP_AUDIT_ERROR_TEXT = 'false';
  try {
    const s = await gw.session(who('matt'));
    await s.call('box__run-command', { command: 'fail:permission denied' });
    const line = await lastLine(s.sessionId);
    assert.equal(line.errorMessage, 'backend returned isError');
    assert.equal('errorText' in line, false);
  } finally { delete process.env.MCP_AUDIT_ERROR_TEXT; }
});

test('maskSecretsInText leaves ordinary error prose alone', () => {
  for (const text of [
    'Permission denied (publickey,password).',
    'password authentication failed for user "billing"',
    'token expired',
    'Command refused: mysql is not in the read-only allowlist',
    'ssh key /root/.ssh/id_ed25519 not found',
    'cat: /etc/app/config.php: No such file or directory',
  ]) assert.equal(maskSecretsInText(text), text, text);
});

test('maskSecretsInText masks name=value, name: value and flag-style secrets', () => {
  assert.equal(maskSecretsInText('PASSWORD=abc'), 'PASSWORD=••••••');
  assert.equal(maskSecretsInText('auth: "xyz9"'), 'auth: "••••••"');
  assert.equal(maskSecretsInText('run --api-key K3y9 now'), 'run --api-key •••••• now');
  assert.equal(maskSecretsInText('--key /root/.ssh/id_ed25519'), '--key /root/.ssh/id_ed25519');
});
