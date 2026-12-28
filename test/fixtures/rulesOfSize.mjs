// A valid ssh_rules.json object whose saved text (two-space JSON and a final
// newline, as writeSshRules writes it) is exactly `bytes` long. The rules fill the
// defaults first and then groups fill-1, fill-2, …, each within ssh-mcp's limit of
// 200 custom rules per layer.
export const savedText = (rules) => JSON.stringify(rules, null, 2) + '\n';

const PER_LAYER = 200;

export function rulesOfSize(bytes, base = { version: 1, defaults: {}, groups: {}, hosts: {} }) {
  const lists = [[]];
  const rules = { ...base, defaults: { ...base.defaults, custom: lists[0] }, groups: { ...base.groups } };
  const size = () => Buffer.byteLength(savedText(rules));
  const all = () => lists.flat();
  const add = (id) => {
    if (lists.at(-1).length === PER_LAYER) {
      const custom = [];
      rules.groups[`fill-${lists.length}`] = { custom };
      lists.push(custom);
    }
    lists.at(-1).push({ id, kind: 'command', pattern: 'a'.repeat(300), label: 'fill', enabled: true });
  };
  while (size() < bytes) {
    for (let i = 0; i < 20; i++) add(`fill-${String(all().length).padStart(4, '0')}`);
  }
  while (size() - bytes > 400) {
    lists.at(-1).pop();
    if (lists.length > 1 && lists.at(-1).length === 0) {
      lists.pop();
      delete rules.groups[`fill-${lists.length}`];
    }
  }
  // Within a rule or so now: shorten patterns to land on the byte, adding one back if short.
  if (size() < bytes) add('fill-last');
  for (const r of all().reverse()) {
    const over = size() - bytes;
    if (over <= 0) break;
    r.pattern = 'a'.repeat(Math.max(1, r.pattern.length - over));
  }
  if (size() !== bytes) throw new Error(`rulesOfSize: ${size()} instead of ${bytes}`);
  return rules;
}
