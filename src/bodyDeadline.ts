// How long a request's body may take to arrive. Node has one such limit for the
// whole server (requestTimeout), and uploads to a transfer link need an hour
// (sse.ts). So every request gets the usual five minutes here, and only an upload
// whose link was accepted lifts it, for as long as it runs (transferLinks.ts).
import type { IncomingMessage } from 'http';
import type { RequestHandler } from 'express';

/** Node's own default for requestTimeout. */
export const BODY_DEADLINE_MS = 5 * 60 * 1000;

interface Deadline { ms: number; timer?: NodeJS.Timeout }
const deadlines = new WeakMap<IncomingMessage, Deadline>();

function arm(req: IncomingMessage, d: Deadline): void {
  clearTimeout(d.timer);
  if (req.complete || req.destroyed) return;
  // `complete`: the whole request has arrived, also when nothing read a body. The
  // answer may take as long as it likes (event streams, long tool calls).
  d.timer = setTimeout(() => { if (!req.complete) req.destroy(); }, d.ms);
  d.timer.unref();
}

/** Middleware, before every route: hang up on a request that has not arrived whole after `ms`. */
export function bodyDeadline(ms: number = BODY_DEADLINE_MS): RequestHandler {
  return (req, res, next) => {
    const d: Deadline = { ms };
    deadlines.set(req, d);
    arm(req, d);
    const done = () => clearTimeout(d.timer);
    req.once('end', done);
    res.once('close', () => { if (req.complete || req.destroyed) done(); });
    next();
  };
}

/** Lift the limit for this request. The returned function puts it back, counting from then. */
export function liftBodyDeadline(req: IncomingMessage): () => void {
  const d = deadlines.get(req);
  if (!d) return () => {};
  clearTimeout(d.timer);
  return () => arm(req, d);
}
