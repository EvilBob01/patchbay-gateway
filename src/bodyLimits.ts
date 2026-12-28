// Request body parsing, scoped and bounded per area.
//
// No body parser runs globally. The MCP endpoints (/mcp, /message) parse the
// body themselves, only after the credential check and the HTTP rate limit
// (mcpTransport.ts), so an unauthenticated or throttled caller never makes the
// gateway read or parse its JSON. The admin API gets its own small parser,
// mounted under /admin (adminApi.ts).
//
//   PATCHBAY_MCP_MAX_BODY_MB   MCP request body limit, default 4 MiB: the MCP
//                              SDK's own default, so the gateway's parser and
//                              the SDK's maxRequestBodySize agree.
import express from 'express';
import type { Request, RequestHandler, Response } from 'express';
import { logger } from './logger.js';

/** Default MCP body limit, MiB. The SDK's DEFAULT_MAX_REQUEST_BODY_SIZE is 4 MiB too. */
export const DEFAULT_MCP_MAX_BODY_MB = 4;

/** Admin API body limit: express's default, as before (configs are a few KB; the import preview says the same). */
export const ADMIN_MAX_BODY = '100kb';

/**
 * POST /admin/ssh-rules alone: the largest rules file ssh-mcp reads (256 KiB,
 * MAX_RULES_FILE_BYTES) plus room for JSON written differently in the request
 * than in the file. The file limit itself is checked on save (sshRules.ts).
 */
export const SSH_RULES_MAX_BODY = (256 + 64) * 1024;

/**
 * The MCP body limit in bytes, from PATCHBAY_MCP_MAX_BODY_MB (a positive
 * number of MiB, fractions allowed). Unset or invalid: the default, with a
 * warning for an invalid value.
 */
export function mcpMaxBodyBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PATCHBAY_MCP_MAX_BODY_MB?.trim();
  if (!raw) return DEFAULT_MCP_MAX_BODY_MB * 1024 * 1024;
  const mb = Number(raw);
  if (!Number.isFinite(mb) || mb <= 0) {
    logger.warn(`PATCHBAY_MCP_MAX_BODY_MB='${raw}' is not a positive number; using the default ${DEFAULT_MCP_MAX_BODY_MB} MiB.`);
    return DEFAULT_MCP_MAX_BODY_MB * 1024 * 1024;
  }
  return Math.floor(mb * 1024 * 1024);
}

/** The SDK's own wording for an over-limit body, so both layers answer alike. */
export const bodyTooLargeMessage = (maxBytes: number) => `Payload Too Large: Request body must not exceed ${maxBytes} bytes`;

/**
 * Build the MCP body parser: express.json() with the given limit, run on
 * demand. Resolves true when the body is parsed (req.body set; {} when the
 * request has no JSON body, as express.json() always did), false when it has
 * already answered: 413 over the limit, 400 for malformed JSON, both as
 * JSON-RPC errors with id null (the id is in the body that was not read).
 */
export function createMcpBodyParser(maxBytes: number): (req: Request, res: Response) => Promise<boolean> {
  const json = express.json({ limit: maxBytes });
  return (req, res) => new Promise<boolean>((resolve) => {
    json(req, res, (err?: any) => {
      if (!err) return resolve(true);
      const tooLarge = err.type === 'entity.too.large' || err.status === 413;
      const status = tooLarge ? 413 : (Number.isInteger(err.status) && err.status >= 400 && err.status < 500 ? err.status : 400);
      const error = tooLarge
        ? { code: -32000, message: bodyTooLargeMessage(maxBytes) }
        : err.type === 'entity.parse.failed'
          ? { code: -32700, message: 'Parse error: request body is not valid JSON.' }
          : { code: -32000, message: `Bad request body: ${err.message || err.type || 'unreadable'}` };
      if (!res.headersSent) res.status(status).json({ jsonrpc: '2.0', error, id: null });
      resolve(false);
    });
  });
}

/** Admin API parsers (JSON and form-encoded), with the small admin limit. */
export function createAdminBodyParsers() {
  return [express.json({ limit: ADMIN_MAX_BODY }), express.urlencoded({ extended: true, limit: ADMIN_MAX_BODY })];
}

/**
 * JSON parser for POST /admin/ssh-rules, with its larger limit. Answers a body
 * it cannot read itself, as JSON the admin page can show. Use it only for a
 * logged-in admin session.
 */
export function createSshRulesBodyParser(): RequestHandler {
  const json = express.json({ limit: SSH_RULES_MAX_BODY });
  return (req, res, next) => json(req, res, (err?: any) => {
    if (!err) return next();
    if (err.type === 'entity.too.large') {
      res.status(413).json({ error: 'The SSH rules are too large: ssh_rules.json can be at most 256 KiB. Remove or shorten custom rules first.' });
    } else if (err.type === 'entity.parse.failed') {
      res.status(400).json({ error: 'The request body is not valid JSON.' });
    } else {
      next(err);
    }
  });
}
