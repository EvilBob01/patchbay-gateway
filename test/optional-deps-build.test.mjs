// npm drops an optional dependency it cannot build (node-pty without a C++
// toolchain). `npm run build` must pass then too, so the source may not need the
// types of one. Type-checks src/ with those packages hidden; writes nothing.
//
//   node --test test/optional-deps-build.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('the source compiles without the optional dependencies', () => {
  const optional = Object.keys(JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).optionalDependencies);
  assert.ok(optional.includes('node-pty'));
  const { config } = ts.readConfigFile(path.join(ROOT, 'tsconfig.json'), ts.sys.readFile);
  const { options, fileNames } = ts.parseJsonConfigFileContent(config, ts.sys, ROOT);
  const host = ts.createCompilerHost(options);
  const hidden = (p) => optional.some(name => `${p.replaceAll('\\', '/')}/`.includes(`/node_modules/${name}/`));
  for (const op of ['fileExists', 'directoryExists']) {
    const real = host[op].bind(host);
    host[op] = (p) => !hidden(p) && real(p);
  }
  const program = ts.createProgram(fileNames, { ...options, noEmit: true }, host);
  assert.deepEqual(program.getSourceFiles().map(f => f.fileName).filter(hidden), [], 'the packages are hidden');
  const errors = ts.getPreEmitDiagnostics(program).map(d => `${d.file ? path.relative(ROOT, d.file.fileName) : ''}: TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`);
  assert.deepEqual(errors, []);
});
