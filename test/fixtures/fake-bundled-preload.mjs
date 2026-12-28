// Runs fake-backend.mjs in place of the bundled ssh-mcp, for a backend the
// gateway takes for the bundled copy (isBundledSshMcp looks at the script):
//   node --import <this file's URL> <bundled entry> --name=<backend> [flags]
// Node waits for a preload to finish before it runs the script. This one never
// finishes, so the real ssh-mcp is not started and its build is not touched.
await import('./fake-backend.mjs');
await new Promise(() => {});
