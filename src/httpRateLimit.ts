// Per-identity HTTP rate limit for the MCP endpoints, plus the periodic sweep
// of the limiter buckets and the coalesced rate-limit audit records.
//
// Moved verbatim out of sse.ts. The limiters themselves live in ratelimit.ts;
// this module owns only the sweep timer (startRateLimitSweep()).
import type { Request, Response } from 'express';
import type { CallerIdentity } from './identity.js';
import { recordRateLimit, flushRateLimitAudit } from './audit.js';
import { currentPolicy } from './policy.js';
import { RATE_LIMIT_ENABLED, RATE_LIMITED_CODE, HTTP_LIMIT, httpLimiter, toolCallLimiter, rateKey, rateLimitErrorData, rateLimitMessage } from './ratelimit.js';

/**
 * Per-identity HTTP throttle for /mcp, /sse and /message (see ratelimit.ts).
 * Runs after authentication, so it only ever charges a known caller. When it
 * rejects, the 429 has already been sent and the caller must return. Async:
 * every caller must `await` it (an un-awaited promise is truthy).
 *
 * Deliberately no per-rejection logger line: a throttled loop would flood the
 * journal. The audit log gets a coalesced record instead.
 */
export async function rejectIfHttpRateLimited(req: Request, res: Response, identity: CallerIdentity, sessionId?: string,
    era: 'legacy' | 'modern' = 'legacy'): Promise<boolean> {
  if (!RATE_LIMIT_ENABLED) return false;
  const key = rateKey(identity, req.ip || req.socket.remoteAddress);
  const decision = httpLimiter.take(key);
  if (decision.allowed) return false;
  // The policy is read only on a refusal, so ordinary requests cost nothing
  // extra. A person whose rate limit is off (people.ts) is let through.
  if (!(await currentPolicy()).limitsFor(identity).rateLimit) return false;

  const data = rateLimitErrorData('http', decision, HTTP_LIMIT);
  recordRateLimit({
    identity, sessionId, era, scope: 'http', key, method: req.method, path: req.path,
    errorCode: RATE_LIMITED_CODE, retryAfterMs: decision.retryAfterMs,
    burst: data.burst, perMinute: data.perMinute,
  });
  res.setHeader('Retry-After', String(data.retryAfterSeconds));
  res.status(429).json({
    jsonrpc: '2.0',
    error: { code: RATE_LIMITED_CODE, message: rateLimitMessage(identity, data), data },
    id: (req.body as any)?.id ?? null,
  });
  return true;
}

/** Start the 5 s sweep timer (unref'd). Called once from sse.ts at startup. */
export function startRateLimitSweep(): void {
  // Forget refilled buckets and write out coalesced rate-limit audit counts.
  setInterval(() => {
    toolCallLimiter.sweep();
    httpLimiter.sweep();
    flushRateLimitAudit();
  }, 5_000).unref();
}
