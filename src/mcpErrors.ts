import { ProtocolError, SdkError, SdkErrorCode } from "@modelcontextprotocol/server";

// The SDK's McpError constructor puts "MCP error <code>: " in front of the
// message it is given, and the server side sends that .message to the client as
// the JSON-RPC error message -- where the client SDK prefixes it a second time.
// Errors the gateway raises (or forwards from a backend) are therefore built with
// a bare .message, so the client's one prefix is the only one.

const PREFIX = /^MCP error -?\d+: /;

/** Drop one leading "MCP error <code>: " (only the one for `code`, when given). */
export function stripMcpPrefix(message: string, code?: number): string {
  const m = PREFIX.exec(message);
  if (!m) return message;
  if (code !== undefined && m[0] !== `MCP error ${code}: `) return message;
  return message.slice(m[0].length);
}

/** An McpError whose .message is the bare text; code and data are unchanged. */
export function gatewayError(code: number, message: string, data?: unknown): ProtocolError {
  const e = new ProtocolError(code, stripMcpPrefix(message, code), data);
  e.message = stripMcpPrefix(message, code);
  return e;
}

/** A caught McpError (e.g. from a backend) re-issued with a bare message; anything else is returned as is. */
export function bareError<T>(err: T): T | ProtocolError {
  if (!(err instanceof ProtocolError)) return err;
  if (!PREFIX.test(err.message)) return err;
  return gatewayError(err.code, err.message, err.data);
}

// --- Southbound errors (SDK 2.x Client) --------------------------------------
//
// The v1 Client reported a request that timed out, or a connection that closed
// under a request, as an McpError with a JSON-RPC code (-32001 "Request timed
// out", -32000 "Connection closed"). The v2 Client throws an SdkError instead,
// whose `code` is a string ("REQUEST_TIMEOUT", "CONNECTION_CLOSED", ...). The
// gateway's retry rules, backend-health probes and error replies are built on
// the v1 shape, and a string code must never reach a JSON-RPC error object, so
// every backend request goes through backendError() (client.ts).

/** Wire code and message the v1 SDK used for the same condition. */
const SDK_ERROR_COMPAT: Record<string, { code: number; message: string }> = {
  [SdkErrorCode.RequestTimeout]: { code: -32001, message: 'Request timed out' },
  [SdkErrorCode.ConnectionClosed]: { code: -32000, message: 'Connection closed' },
};

/** Code for a backend answer the gateway cannot pass on (MRTR `input_required`, not yet supported). */
export const BACKEND_INPUT_REQUIRED_CODE = -32603;

/**
 * A backend request's failure, in the shape the gateway handles: an SdkError
 * becomes a ProtocolError with a numeric code (the v1 code where there was
 * one); NotConnected stays a plain Error("Not connected"), as v1 threw it.
 * A backend's ProtocolError in the range the 2026-07-28 spec reserves
 * (-32099..-32020: header mismatch, missing client capability, unsupported
 * version) describes the gateway-to-backend hop, not the caller's request,
 * so it is re-issued as -32603 with the backend's text; passed on as is, a
 * caller would take it for its own (e.g. -32021 would read as "you did not
 * declare elicitation", and re-declaring it would not help). Other
 * ProtocolErrors and anything else are returned unchanged.
 */
export function backendError(err: unknown): unknown {
  const mapped = mapBackendError(err);
  // The SdkError's code is lost in the mapping; keep it for the classifier below.
  if (err instanceof SdkError && mapped && typeof mapped === 'object') {
    sdkKinds.set(mapped, { code: err.code, status: httpStatusOf(err) });
  }
  return mapped;
}

function mapBackendError(err: unknown): unknown {
  if (err instanceof ProtocolError && err.code <= -32020 && err.code >= -32099) {
    if (err.code === -32021) {
      // A 2026-07-28 backend needs input (elicitation, sampling, roots) from a
      // client capability the gateway's backend connection does not declare.
      return gatewayError(BACKEND_INPUT_REQUIRED_CODE,
        `The backend asked for more input (it needs a client capability: ${stripMcpPrefix(err.message)}); the gateway does not relay multi-round-trip requests yet.`,
        { backendError: { code: err.code, data: err.data ?? null } });
    }
    return gatewayError(-32603, `Backend protocol error ${err.code}: ${stripMcpPrefix(err.message)}`, { backendError: { code: err.code, data: err.data ?? null } });
  }
  if (!(err instanceof SdkError)) return err;
  const compat = SDK_ERROR_COMPAT[err.code];
  if (compat) return gatewayError(compat.code, compat.message, err.data);
  if (err.code === SdkErrorCode.NotConnected) return new Error('Not connected');
  if (err.code === SdkErrorCode.UnsupportedResultType) {
    // A 2026-07-28 backend answered with a result kind the gateway does not
    // relay yet: say so, instead of dropping it or passing an empty result on.
    const resultType = (err.data as any)?.resultType;
    return gatewayError(BACKEND_INPUT_REQUIRED_CODE,
      `The backend asked for more input (resultType "${resultType ?? 'unknown'}"); the gateway does not relay multi-round-trip requests yet.`,
      { unsupportedResultType: resultType ?? null });
  }
  return gatewayError(-32603, err.message, err.data);
}

// --- What kind of failure a backend request was --------------------------------
//
// The call path (toolCall.ts) needs two answers about a failed backend
// request: is it a connection-level failure (worth a retry of a read tool,
// and an SSE reconnect first), and is it a transport failure (the connection
// itself is gone: an HTTP backend is then probed and may be marked down)?
// Decided by the error's type and code first. The message is read only when
// neither says anything (an error from outside the SDK, or an SDK code that
// does not decide it), with the same keyword list as before.

/** The SdkError code (and HTTP status) behind an error backendError mapped. Invisible on the wire. */
const sdkKinds = new WeakMap<object, { code: string; status?: number }>();

function httpStatusOf(err: SdkError): number | undefined {
  const status = (err.data as any)?.status;
  return typeof status === 'number' ? status : undefined;
}

/** The SDK failure behind a backend request's error: its SdkErrorCode and HTTP status, if known. */
export function backendErrorKind(err: unknown): { code: string; status?: number } | undefined {
  if (err instanceof SdkError) return { code: err.code, status: httpStatusOf(err) };
  return err && typeof err === 'object' ? sdkKinds.get(err) : undefined;
}

/**
 * 'connection': the connection is gone or could not be made (a transport
 * failure). 'timeout': no answer in time over a connection that may be fine.
 * 'answered': not a connection problem (the backend answered, or the SDK
 * refused the request locally).
 */
export type BackendFailure = 'connection' | 'timeout' | 'answered';

/** SDK codes that decide the kind on their own. */
const SDK_CODE_FAILURE: Record<string, BackendFailure> = {
  [SdkErrorCode.ConnectionClosed]: 'connection',
  [SdkErrorCode.NotConnected]: 'connection',
  [SdkErrorCode.RequestTimeout]: 'timeout',
  [SdkErrorCode.AlreadyConnected]: 'answered',
  [SdkErrorCode.NotInitialized]: 'answered',
  [SdkErrorCode.CapabilityNotSupported]: 'answered',
  [SdkErrorCode.InvalidResult]: 'answered',
  [SdkErrorCode.UnsupportedResultType]: 'answered',
  [SdkErrorCode.InputRequiredRoundsExceeded]: 'answered',
  [SdkErrorCode.ListPaginationExceeded]: 'answered',
  [SdkErrorCode.MethodNotSupportedByProtocolVersion]: 'answered',
  [SdkErrorCode.ClientHttpAuthentication]: 'answered',
  [SdkErrorCode.ClientHttpForbidden]: 'answered',
  [SdkErrorCode.ClientHttpUnexpectedContent]: 'answered',
};

/** Node/undici error codes (on the error or its `cause` chain) of a failed connection or socket. */
const NETWORK_ERRNO_FAILURE: Record<string, BackendFailure> = {
  ECONNREFUSED: 'connection', ECONNRESET: 'connection', ECONNABORTED: 'connection', EPIPE: 'connection',
  ENOTFOUND: 'connection', EAI_AGAIN: 'connection', EHOSTUNREACH: 'connection', ENETUNREACH: 'connection',
  ENETDOWN: 'connection', ETIMEDOUT: 'connection',
  UND_ERR_SOCKET: 'connection', UND_ERR_CLOSED: 'connection', UND_ERR_CONNECT_TIMEOUT: 'connection',
  UND_ERR_HEADERS_TIMEOUT: 'timeout', UND_ERR_BODY_TIMEOUT: 'timeout',
};

/**
 * The kind of a backend request's failure from its type and code, or
 * undefined when they do not decide it (then the message does: see
 * isConnectionError).
 */
export function classifyBackendFailure(err: unknown): BackendFailure | undefined {
  const kind = backendErrorKind(err);
  if (kind) {
    const byCode = SDK_CODE_FAILURE[kind.code];
    if (byCode) return byCode;
    // The HTTP backend no longer knows our session (or the endpoint): the
    // connection as we hold it is gone.
    if (kind.status === 404) return 'connection';
    return undefined;
  }
  // A JSON-RPC error response from the backend: it answered, so the
  // connection works, whatever its message says.
  if (err instanceof ProtocolError) return 'answered';
  for (let e: any = err, depth = 0; e && typeof e === 'object' && depth < 5; e = e.cause, depth++) {
    const byErrno = typeof e.code === 'string' ? NETWORK_ERRNO_FAILURE[e.code] : undefined;
    if (byErrno) return byErrno;
  }
  return undefined;
}

/** The fallback: the message keywords the call path has always used. */
function connectionErrorByMessage(err: any): boolean {
  if (err && err.message) {
    const lowerMessage = err.message.toLowerCase();
    return lowerMessage.includes("disconnected") ||
           lowerMessage.includes("not connected") ||
           lowerMessage.includes("connection closed") ||
           lowerMessage.includes("transport is closed") || // SDK specific
           lowerMessage.includes("failed to fetch") || 
           lowerMessage.includes("not found") || //Error POSTING session not found
           lowerMessage.includes("404") || 
           lowerMessage.includes("eof") || // Network level
           lowerMessage.includes("tls") || // TLS handshake
           lowerMessage.includes("timeout") ||
           lowerMessage.includes("timed out"); 
  }
  return false;
}

/** A connection-level failure or a timeout: retryable (for a read tool), and an SSE backend is reconnected first. */
export const isConnectionError = (err: any): boolean => {
  const kind = classifyBackendFailure(err);
  if (kind) return kind !== 'answered';
  return connectionErrorByMessage(err);
};

/** A connection-level failure, not a slow backend: a timeout alone never marks a backend down. */
export const isTransportFailure = (err: any): boolean => {
  const kind = classifyBackendFailure(err);
  if (kind) return kind === 'connection';
  if (!connectionErrorByMessage(err)) return false;
  const m = String(err?.message || '').toLowerCase();
  return !(m.includes('timeout') || m.includes('timed out')) && err?.code !== -32001;
};
