/**
 * The HTTP half of a small MCP server (Streamable HTTP, answered as plain
 * JSON): reads one POST body, hands each JSON-RPC message to `dispatch`, and
 * writes the answers back. Who may call, and what the tools do, is the
 * caller's business.
 */
import http from 'node:http';

export interface JsonRpcDispatchResult {
  response?: Record<string, unknown>;
  sessionId?: string;
}

export const DEFAULT_PROTOCOL_VERSION = '2025-03-26';

export function sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
    ...headers,
  });
  res.end(text);
}

const rpcError = (code: number, message: string) => ({ jsonrpc: '2.0', id: null, error: { code, message } });

export function serveMcpHttp(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  maxPayloadBytes: number,
  dispatch: (message: unknown) => JsonRpcDispatchResult | Promise<JsonRpcDispatchResult>,
): void {
  if (req.method === 'GET') {
    sendJson(res, 405, rpcError(-32000, 'Method not allowed'), { allow: 'POST, DELETE' });
    return;
  }
  if (req.method === 'DELETE') {
    res.writeHead(204, { 'cache-control': 'no-store' });
    res.end();
    return;
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' }, { allow: 'POST, GET, DELETE' });
    return;
  }

  const chunks: Buffer[] = [];
  let size = 0;
  let aborted = false;
  req.on('data', (chunk: Buffer) => {
    if (aborted) return;
    size += chunk.length;
    if (size > maxPayloadBytes) {
      aborted = true;
      sendJson(res, 413, rpcError(-32000, 'Request too large'));
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });

  const answer = async (): Promise<void> => {
    let body: unknown;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      sendJson(res, 400, rpcError(-32700, 'Parse error'));
      return;
    }
    if (Array.isArray(body) && body.length === 0) {
      sendJson(res, 400, rpcError(-32600, 'Invalid Request'));
      return;
    }
    const results: JsonRpcDispatchResult[] = [];
    for (const message of Array.isArray(body) ? body : [body]) results.push(await dispatch(message));
    const responses = results.flatMap((r) => (r.response ? [r.response] : []));
    const sessionId = results.find((r) => r.sessionId)?.sessionId;
    if (responses.length === 0) {
      res.writeHead(202, { 'cache-control': 'no-store' });
      res.end();
      return;
    }
    sendJson(res, 200, Array.isArray(body) ? responses : responses[0], sessionId ? { 'mcp-session-id': sessionId } : {});
  };
  req.on('end', () => {
    if (aborted || res.headersSent) return;
    answer().catch(() => {
      if (!res.headersSent) sendJson(res, 500, rpcError(-32603, 'Internal error'));
    });
  });
}
