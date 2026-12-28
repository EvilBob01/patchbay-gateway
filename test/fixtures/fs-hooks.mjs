// Preload for a gateway under test (NODE_OPTIONS --import): makes chosen file
// operations of the gateway fail or wait, so a test can place a fault or a race
// exactly. Controlled by files in PATCHBAY_TEST_HOOKS:
//   fail-<point>  the operation throws ENOSPC while the file is there
//   hold-<point>  the operation writes at-<point> and waits until the file is gone
// With both, it waits first.
import fs from 'node:fs';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';

const DIR = process.env.PATCHBAY_TEST_HOOKS;

/** The name of an operation a test can pick; undefined for every other one. */
function pointOf(op, file) {
  const base = path.basename(String(file));
  // loadToolConfig follows loadConfig in a reload: held here, the reload has read its config.
  if (op === 'readFile' && base === 'tool_config.json') return 'reload-read';
  // The save looks up which entries must move (the watcher does not go through readSshRules).
  if (op === 'readFile' && base === 'ssh_rules.json' && /\breadSshRules\b/.test(new Error().stack)) return 'rules-read';
  if (op === 'writeFile' && base.startsWith('ssh_rules.json.tmp')) return 'rules-write';
  if (op === 'rename' && base === 'ssh_rules.json') return 'rules-commit';
  if (op === 'writeFile' && base.startsWith('mcp_server.json')) return 'config-write';
  if (op === 'rename' && base === 'mcp_server.json') return 'config-commit';
  return undefined;
}

if (DIR) {
  Error.stackTraceLimit = 30;
  for (const op of ['readFile', 'writeFile', 'rename']) {
    const real = fs.promises[op];
    fs.promises[op] = async (...args) => {
      const point = pointOf(op, op === 'rename' ? args[1] : args[0]);
      if (point) {
        const at = (kind) => path.join(DIR, `${kind}-${point}`);
        if (fs.existsSync(at('hold'))) {
          fs.writeFileSync(at('at'), '');
          while (fs.existsSync(at('hold'))) await new Promise(r => setTimeout(r, 10));
        }
        if (fs.existsSync(at('fail'))) throw Object.assign(new Error(`ENOSPC: no space left on device, ${op}`), { code: 'ENOSPC' });
      }
      return real(...args);
    };
  }
  syncBuiltinESMExports();
}
