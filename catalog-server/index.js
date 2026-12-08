#!/usr/bin/env node
/**
 * connectors — a small meta-MCP server bundled with the gateway. It gives end
 * users (via their Claude client) a way to BROWSE available connectors and
 * REQUEST ones that aren't installed yet. Requests land in a file an admin
 * reviews in the gateway's admin UI. Users can never install directly — only
 * request; an admin approves.
 *
 * Env:
 *   CATALOG_FILE              path to the curated allowlist (config/catalog.json)
 *   REQUESTS_FILE             path to the requests store (config/requests.json)
 *   EXTERNAL_REGISTRY_QUERY   npm search query for the browse-only external list
 *
 * Every installed gateway pins the two tool definitions below (rug-pull
 * protection): changing anything advertised for them makes the gateway withhold
 * the tool until an admin approves it. test/catalog-server.test.mjs checks them.
 * That is also why this uses the SDK's low-level Server with hand-written
 * schemas (McpServer would advertise something else), and a plain connect(),
 * which speaks the 2025-era protocol only: a 2026-07-28 tool listing has no
 * `execution` field.
 */
import { ProtocolError, ProtocolErrorCode, Server } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import fs from "node:fs/promises";
import crypto from "node:crypto";

const CATALOG_FILE = process.env.CATALOG_FILE || "";
const REQUESTS_FILE = process.env.REQUESTS_FILE || "";
const QUERY = process.env.EXTERNAL_REGISTRY_QUERY || "mcp server";
const SIZE = parseInt(process.env.EXTERNAL_REGISTRY_SIZE || "50", 10);

async function loadCurated() {
  try { const raw = await fs.readFile(CATALOG_FILE, "utf-8"); const p = JSON.parse(raw); return Array.isArray(p) ? p : []; }
  catch { return []; }
}
async function fetchExternal() {
  try {
    const url = `https://registry.npmjs.org/-/v1/search?text=${encodeURIComponent(QUERY)}&size=${SIZE}`;
    const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error("HTTP " + r.status);
    const d = await r.json();
    return (d.objects || []).map((o) => {
      const p = o.package || {};
      return { name: (p.name || "").split("/").pop(), package: p.name, description: p.description || "", source: "npm" };
    }).filter((x) => x.package);
  } catch { return []; }
}
async function loadRequests() {
  try { const raw = await fs.readFile(REQUESTS_FILE, "utf-8"); const p = JSON.parse(raw); return Array.isArray(p) ? p : []; }
  catch { return []; }
}
async function saveRequests(items) { await fs.writeFile(REQUESTS_FILE, JSON.stringify(items, null, 2), "utf-8"); }

async function listAvailableConnectors({ search }) {
  const [curated, external] = await Promise.all([loadCurated(), fetchExternal()]);
  const curatedKeys = new Set(curated.map((c) => (c.package || c.name || "").toLowerCase()));
  const ext = external.filter((e) => !curatedKeys.has((e.package || e.name || "").toLowerCase()));
  const f = (s) => !search || `${s.name} ${s.package} ${s.description}`.toLowerCase().includes(search.toLowerCase());
  return {
    content: [{
      type: "text",
      text: JSON.stringify({
        available: curated.filter(f).map((c) => ({ name: c.name, package: c.package, description: c.description })),
        external: ext.filter(f).slice(0, 40).map((e) => ({ name: e.name, package: e.package, description: e.description })),
        note: "To use an 'external' connector, call request_connector with its package name — an admin reviews and approves it.",
      }, null, 2),
    }],
  };
}

async function requestConnector({ package: pkg, name, reason, requester }) {
  if (!REQUESTS_FILE) return { content: [{ type: "text", text: "Requests aren't configured on this gateway." }], isError: true };
  const requests = await loadRequests();
  const item = {
    id: crypto.randomUUID().slice(0, 8),
    package: pkg,
    name: name || pkg.split("/").pop(),
    description: "",
    reason: reason || "",
    requester: requester || "",
    status: "pending",
    createdAt: new Date().toISOString(),
  };
  requests.push(item);
  await saveRequests(requests);
  return { content: [{ type: "text", text: `Request filed (id ${item.id}) for "${pkg}". An admin will review it in the gateway's Requests tab.` }] };
}

// Pinned: key order and every value here go out as written.
const objectSchema = (properties, required) => ({
  type: "object",
  properties,
  ...(required && { required }),
  additionalProperties: false,
  $schema: "http://json-schema.org/draft-07/schema#",
});
const text = (description) => ({ type: "string", description });
const tool = (name, title, description, inputSchema) =>
  ({ name, title, description, inputSchema, execution: { taskSupport: "forbidden" } });

const TOOLS = [
  tool(
    "list_available_connectors",
    "List available connectors",
    "Browse MCP connectors for this gateway. 'available' = curated and ready for an admin to install; 'external' = published on npm but not yet approved (use request_connector to ask for one).",
    objectSchema({ search: text("Filter by name/description substring") }),
  ),
  tool(
    "request_connector",
    "Request a connector",
    "Ask an admin to add an MCP connector to this gateway. Use a package name from list_available_connectors.",
    objectSchema({
      package: text("npm package name, e.g. @modelcontextprotocol/server-github"),
      name: text("Friendly name"),
      reason: text("Why you need it"),
      requester: text("Your name, so the admin knows who asked"),
    }, ["package"]),
  ),
];
const HANDLERS = new Map([
  ["list_available_connectors", listAvailableConnectors],
  ["request_connector", requestConnector],
]);

// Every argument of both tools is a string. Unknown arguments are ignored.
function argumentProblems({ properties, required = [] }, args) {
  const typeOf = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);
  return Object.keys(properties).flatMap((key) => {
    const value = args[key];
    if (value === undefined) return required.includes(key) ? [`Required at ${key}`] : [];
    return typeof value === "string" ? [] : [`Expected string, received ${typeOf(value)} at ${key}`];
  });
}

async function callTool({ name, arguments: args = {} }) {
  const definition = TOOLS.find((t) => t.name === name);
  if (!definition) throw new Error(`MCP error -32602: Tool ${name} not found`);
  const problems = argumentProblems(definition.inputSchema, args);
  if (problems.length) throw new Error(`MCP error -32602: Input validation error: Invalid arguments for tool ${name}: ${problems.join("\n")}`);
  return HANDLERS.get(name)(args);
}

const server = new Server({ name: "connectors", version: "1.0.0" }, { capabilities: { tools: { listChanged: true } } });
server.setRequestHandler("tools/list", () => ({ tools: TOOLS }));
// A failed call is a tool result the model can read, not a protocol error.
server.setRequestHandler("tools/call", async ({ params }) => {
  // Both tools say taskSupport "forbidden": such a call is refused, not run.
  if (params.task !== undefined) {
    throw new ProtocolError(ProtocolErrorCode.InternalError, "Server does not support task creation (required for tools/call)");
  }
  try { return await callTool(params); }
  catch (e) { return { content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }], isError: true }; }
});

await server.connect(new StdioServerTransport());
console.error(`connectors meta-server: ready (curated=${CATALOG_FILE ? "yes" : "no"}, requests=${REQUESTS_FILE ? "yes" : "no"})`);
