// Backend plugins: a program installed on the gateway host that ships a
// manifest describing how to add it. Each plugin becomes a choice in the admin
// UI's Add Server wizard.
//
// Layout, under PATCHBAY_PLUGINS_DIR:
//   <dir>/<plugin>/<version>/patchbay-plugin.json   (the highest version wins)
//   <dir>/<plugin>/patchbay-plugin.json             (unversioned)
// The manifest is data only. The gateway never runs anything from it while
// listing; the wizard turns the admin's answers into an ordinary
// mcp_server.json entry, which the admin reviews and saves like any other.
import { readdir, readFile, stat } from 'fs/promises';
import path from 'path';
import { logger } from './logger.js';

export const PLUGINS_DIR = process.env.PATCHBAY_PLUGINS_DIR?.trim() || '/opt/patchbay-backends';
export const MANIFEST_NAME = 'patchbay-plugin.json';

const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_FIELDS = 24;
const MAX_ARGS = 64;
const PLACEHOLDER = /\{([A-Za-z][A-Za-z0-9_]*)\}/g;
const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const FIELD_ID_RE = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type PluginFieldType = 'text' | 'password' | 'number' | 'select';

export interface PluginField {
  id: string;
  label: string;
  type: PluginFieldType;
  required: boolean;
  default?: string;
  placeholder?: string;
  help?: string;
  options?: string[];
}

// An argument is a plain string, or a group that is included only when the
// named field has a value: { "when": "port", "args": ["--port", "{port}"] }.
export type PluginArg = string | { when: string; args: string[] };

export interface PluginManifest {
  schema: 1;
  id: string;
  title: string;
  description: string;
  defaultName: string;
  command: string;
  args: PluginArg[];
  env: Record<string, string>;
  installDirectory: string;
  fields: PluginField[];
}

export interface PluginListing extends PluginManifest {
  version: string;
  pluginDir: string; // absolute directory of the manifest: the {pluginDir} placeholder
}

function str(v: unknown, max: number): string | undefined {
  return typeof v === 'string' && v.length <= max ? v : undefined;
}

function placeholdersIn(s: string): string[] {
  return Array.from(s.matchAll(PLACEHOLDER), (m) => m[1]);
}

/** Validates parsed JSON as a manifest. Throws an Error naming the first problem. */
export function validateManifest(raw: unknown): PluginManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('manifest must be a JSON object');
  const m = raw as Record<string, unknown>;
  if (m.schema !== 1) throw new Error('"schema" must be 1');
  const id = str(m.id, 64);
  if (!id || !ID_RE.test(id)) throw new Error('"id" must be lowercase letters, digits, dot, dash or underscore');
  const title = str(m.title, 80);
  if (!title?.trim()) throw new Error('"title" is required (80 characters at most)');
  const description = m.description === undefined ? '' : str(m.description, 300);
  if (description === undefined) throw new Error('"description" must be a string of 300 characters at most');
  const defaultName = m.defaultName === undefined ? id : str(m.defaultName, 64);
  if (!defaultName || !/^[a-zA-Z0-9._-]+$/.test(defaultName)) throw new Error('"defaultName" must use letters, digits, dot, dash or underscore');
  const command = str(m.command, 512);
  if (!command?.trim()) throw new Error('"command" is required');

  const fields: PluginField[] = [];
  const fieldIds = new Set<string>();
  if (m.fields !== undefined && (!Array.isArray(m.fields) || m.fields.length > MAX_FIELDS)) throw new Error(`"fields" must be a list of at most ${MAX_FIELDS}`);
  for (const f of (m.fields as unknown[] | undefined) ?? []) {
    if (!f || typeof f !== 'object') throw new Error('each field must be an object');
    const o = f as Record<string, unknown>;
    const fid = str(o.id, 32);
    if (!fid || !FIELD_ID_RE.test(fid) || fid === 'pluginDir') throw new Error(`invalid field id ${JSON.stringify(o.id)}`);
    if (fieldIds.has(fid)) throw new Error(`duplicate field id "${fid}"`);
    fieldIds.add(fid);
    const type = (o.type === undefined ? 'text' : o.type) as PluginFieldType;
    if (!['text', 'password', 'number', 'select'].includes(type)) throw new Error(`field "${fid}": unknown type`);
    const label = str(o.label, 80);
    if (!label?.trim()) throw new Error(`field "${fid}": "label" is required`);
    const field: PluginField = { id: fid, label, type, required: o.required === true };
    for (const k of ['default', 'placeholder', 'help'] as const) {
      if (o[k] === undefined) continue;
      const v = str(o[k], 300);
      if (v === undefined) throw new Error(`field "${fid}": "${k}" must be a string of 300 characters at most`);
      field[k] = v;
    }
    if (type === 'select') {
      if (!Array.isArray(o.options) || !o.options.length || o.options.length > 32 || !o.options.every((x) => typeof x === 'string' && x.length <= 80)) {
        throw new Error(`field "${fid}": "options" must be a list of 1 to 32 short strings`);
      }
      field.options = o.options as string[];
    }
    fields.push(field);
  }

  const known = new Set([...fieldIds, 'pluginDir']);
  const checkRefs = (s: string, where: string) => {
    for (const p of placeholdersIn(s)) if (!known.has(p)) throw new Error(`${where}: unknown placeholder {${p}}`);
  };

  if (m.args !== undefined && (!Array.isArray(m.args) || m.args.length > MAX_ARGS)) throw new Error(`"args" must be a list of at most ${MAX_ARGS}`);
  const args: PluginArg[] = [];
  for (const a of (m.args as unknown[] | undefined) ?? []) {
    if (typeof a === 'string') {
      if (a.length > 512) throw new Error('an argument is too long');
      checkRefs(a, 'args');
      args.push(a);
    } else if (a && typeof a === 'object') {
      const g = a as Record<string, unknown>;
      if (typeof g.when !== 'string' || !fieldIds.has(g.when)) throw new Error('an args group needs "when" naming a field');
      if (!Array.isArray(g.args) || g.args.length > MAX_ARGS || !g.args.every((x) => typeof x === 'string' && x.length <= 512)) throw new Error('an args group needs "args" as a list of strings');
      (g.args as string[]).forEach((x) => checkRefs(x, 'args'));
      args.push({ when: g.when, args: g.args as string[] });
    } else {
      throw new Error('each argument must be a string or a {when, args} group');
    }
  }

  const env: Record<string, string> = {};
  if (m.env !== undefined) {
    if (!m.env || typeof m.env !== 'object' || Array.isArray(m.env)) throw new Error('"env" must be an object of strings');
    for (const [k, v] of Object.entries(m.env as Record<string, unknown>)) {
      if (!ENV_KEY_RE.test(k) || typeof v !== 'string' || v.length > 512) throw new Error(`invalid env entry ${JSON.stringify(k)}`);
      checkRefs(v, `env ${k}`);
      env[k] = v;
    }
  }

  const installDirectory = m.installDirectory === undefined ? '' : str(m.installDirectory, 512);
  if (installDirectory === undefined) throw new Error('"installDirectory" must be a string');
  checkRefs(command, 'command');
  checkRefs(installDirectory, 'installDirectory');

  return { schema: 1, id, title: title.trim(), description, defaultName, command, args, env, installDirectory, fields };
}

/** Compares dotted version strings: numeric parts numerically, others as text. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.\-+]/), pb = b.split(/[.\-+]/);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? '', y = pb[i] ?? '';
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
    if (nx && ny && Number(x) !== Number(y)) return Number(x) - Number(y);
    if (!(nx && ny) && x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

async function readManifest(dir: string): Promise<PluginManifest | null> {
  const file = path.join(dir, MANIFEST_NAME);
  let st;
  try { st = await stat(file); } catch { return null; }
  if (!st.isFile()) return null;
  if (st.size > MAX_MANIFEST_BYTES) throw new Error('manifest is larger than 64 KB');
  return validateManifest(JSON.parse(await readFile(file, 'utf8')));
}

/** Lists the plugins under `root`. A bad manifest is skipped and logged, never fatal. */
export async function listPlugins(root: string = PLUGINS_DIR): Promise<PluginListing[]> {
  let names: string[];
  try { names = (await readdir(root, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return []; }
  const found = new Map<string, PluginListing>();
  for (const name of names.sort()) {
    const base = path.join(root, name);
    let versions: string[] = [];
    try { versions = (await readdir(base, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name); } catch { continue; }
    // Highest version first; the unversioned manifest is tried last.
    const candidates = versions.sort(compareVersions).reverse().map((v) => ({ version: v, dir: path.join(base, v) }));
    candidates.push({ version: '', dir: base });
    for (const c of candidates) {
      try {
        const manifest = await readManifest(c.dir);
        if (!manifest) continue;
        if (found.has(manifest.id)) { logger.warn(`Plugin ${c.dir}: id "${manifest.id}" is already provided by ${found.get(manifest.id)!.pluginDir}; skipped.`); break; }
        found.set(manifest.id, { ...manifest, version: c.version, pluginDir: c.dir });
        break;
      } catch (e: any) {
        logger.warn(`Plugin ${c.dir}: ${MANIFEST_NAME} ignored: ${e.message}`);
      }
    }
  }
  return Array.from(found.values()).sort((a, b) => a.title.localeCompare(b.title));
}
