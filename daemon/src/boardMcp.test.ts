import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import type { Board } from '@claude-persist/shared';
import { applyUpdate, emptyBoard, type BoardUpdate } from './board.js';
import {
  BOARD_INSTRUCTIONS,
  BOARD_MCP_TOOLS,
  BOARD_SERVER,
  applyBoardRead,
  applyBoardUpdate,
  dispatchBoardMcpMessage,
  handleBoardMcpRequest,
  type AgentPlace,
  type BoardAccess,
} from './boardMcp.js';
import { startGateway } from './gateway.js';

function access(wrong: string[] = []): BoardAccess & { held: { board: Board | null }; placed: AgentPlace[] } {
  const held: { board: Board | null } = { board: null };
  const placed: AgentPlace[] = [];
  return {
    held,
    placed,
    read: () => held.board,
    differences: () => wrong,
    assign(places) {
      if (places.some((p) => p.id === 'gone')) throw new Error('nothing called "gone" is running');
      placed.push(...places);
    },
    update: (u: BoardUpdate) => (held.board = applyUpdate(held.board ?? emptyBoard(), u, { now: 1000, chatSeq: 5 })),
  };
}

const dummyHandlers = {
  open: () => ({}),
  request: () => null,
  close: () => {},
};

test('shared tool definitions expose update and read schemas and instructions', () => {
  assert.equal(BOARD_SERVER, 'taskboard');
  assert.match(BOARD_INSTRUCTIONS, /Only you, the main agent, may write it/);
  assert.deepEqual(
    BOARD_MCP_TOOLS.map((t) => t.name),
    ['update', 'read'],
  );
  const updateTool = BOARD_MCP_TOOLS[0];
  assert.equal(updateTool.inputSchema.type, 'object');
  assert.ok('tasks' in (updateTool.inputSchema.properties as Record<string, unknown>));
  assert.ok('agents' in (updateTool.inputSchema.properties as Record<string, unknown>));
  assert.equal(BOARD_MCP_TOOLS[1].annotations.readOnlyHint, true);
});

test('applyBoardUpdate and applyBoardRead share exact update, placement, and difference semantics', () => {
  const a = access(['"search" is waiting, but 1 agent running on it']);
  const res = applyBoardUpdate(a, {
    note: 'Working on search',
    tasks: [{ id: 'search', title: 'Search', status: 'working', stages: ['Plan', 'Build', 'Test'], stage: 'Build' }],
    agents: [{ id: 'a1', task: 'search', stage: 'Build' }],
  });
  assert.equal(res.isError, undefined);
  assert.match(res.content[0].text, /^Saved\. 1 tasks: 1 working/);
  assert.match(res.content[0].text, /disagree; put this right now:/);
  assert.deepEqual(a.placed, [{ id: 'a1', task: 'search', stage: 'Build' }]);

  const read = JSON.parse(applyBoardRead(a).content[0].text) as Record<string, unknown>;
  assert.equal(read.note, 'Working on search');
  assert.deepEqual(read.disagrees_with_what_is_running, ['"search" is waiting, but 1 agent running on it']);
});

test('dispatchBoardMcpMessage handles initialize, notifications, tools/list, tools/call, and errors', () => {
  const a = access();
  const init = dispatchBoardMcpMessage(
    a,
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
    's1-mcp',
  );
  assert.equal(init.sessionId, 's1-mcp');
  assert.deepEqual(init.response, {
    jsonrpc: '2.0',
    id: 1,
    result: {
      protocolVersion: '2025-11-25',
      capabilities: { tools: {} },
      serverInfo: { name: 'taskboard', version: '1.0.0' },
      instructions: BOARD_INSTRUCTIONS,
    },
  });

  // Notification produces no JSON-RPC reply.
  assert.deepEqual(dispatchBoardMcpMessage(a, { jsonrpc: '2.0', method: 'notifications/initialized', params: {} }, 's1-mcp'), {});

  // tools/list returns both tools.
  const list = dispatchBoardMcpMessage(a, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, 's1-mcp');
  assert.equal((list.response?.result as { tools: unknown[] }).tools.length, 2);

  // Unknown method (e.g. agy's server/discover probe) returns -32601.
  const discover = dispatchBoardMcpMessage(a, { jsonrpc: '2.0', id: 3, method: 'server/discover', params: {} }, 's1-mcp');
  assert.equal((discover.response?.error as { code: number }).code, -32601);

  // Unknown tool returns -32602.
  const badTool = dispatchBoardMcpMessage(
    a,
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'nope', arguments: {} } },
    's1-mcp',
  );
  assert.equal((badTool.response?.error as { code: number }).code, -32602);

  // Invalid Zod args return tool error without modifying the board.
  const badArgs = dispatchBoardMcpMessage(
    a,
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'update', arguments: { tasks: [{ id: 'x', status: 'invalid' }] } } },
    's1-mcp',
  );
  assert.equal((badArgs.response?.result as { isError?: boolean }).isError, true);
  assert.equal(a.held.board, null);
});

test('gateway Streamable HTTP /mcp/taskboard/:sessionId handles full MCP lifecycle end-to-end', async (t) => {
  const a = access();
  const gw = await startGateway({
    port: 0,
    handlers: dummyHandlers,
    boardMcp: (sessionId) => (sessionId === 'gem-1' ? a : null),
  });
  t.after(() => gw.close());

  const base = `http://127.0.0.1:${gw.port}/mcp/taskboard/gem-1`;
  const post = (body: unknown, url = base, headers: Record<string, string> = {}) =>
    fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });

  // 1. initialize
  const initRes = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } });
  assert.equal(initRes.status, 200);
  assert.equal(initRes.headers.get('mcp-session-id'), 'gem-1-mcp');
  const initJson = (await initRes.json()) as { result: { capabilities: unknown } };
  assert.deepEqual(initJson.result.capabilities, { tools: {} });

  // 2. notifications/initialized -> 202 empty
  const notifRes = await post({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
  assert.equal(notifRes.status, 202);
  assert.equal(await notifRes.text(), '');

  // 3. tools/list
  const listRes = await post({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  assert.equal(listRes.status, 200);
  const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
  assert.deepEqual(
    listJson.result.tools.map((tool) => tool.name),
    ['update', 'read'],
  );

  // 4. tools/call update -> read
  const updateRes = await post({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: {
      name: 'update',
      arguments: {
        now: 'api',
        tasks: [{ id: 'api', title: 'Build API', status: 'working', stages: ['Design', 'Code', 'Verify'], stage: 'Code' }],
      },
    },
  });
  assert.equal(updateRes.status, 200);
  const updateJson = (await updateRes.json()) as { result: { content: Array<{ text: string }> } };
  assert.match(updateJson.result.content[0].text, /^Saved\./);

  const readRes = await post({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'read', arguments: {} } });
  const readJson = (await readRes.json()) as { result: { content: Array<{ text: string }> } };
  const board = JSON.parse(readJson.result.content[0].text) as { now: string; tasks: Array<{ id: string; stage: string }> };
  assert.equal(board.now, 'api');
  assert.equal(board.tasks[0].stage, 'Code');

  // 5. GET -> 405, DELETE -> 204, unknown session -> 404, invalid JSON -> 400
  const getRes = await fetch(base);
  assert.equal(getRes.status, 405);
  assert.equal(getRes.headers.get('allow'), 'POST, DELETE');

  const delRes = await fetch(base, { method: 'DELETE' });
  assert.equal(delRes.status, 204);

  const unknownRes = await post({ jsonrpc: '2.0', id: 5, method: 'tools/list' }, `http://127.0.0.1:${gw.port}/mcp/taskboard/missing`);
  assert.equal(unknownRes.status, 404);

  const badJsonRes = await post('{bad');
  assert.equal(badJsonRes.status, 400);
  assert.equal(((await badJsonRes.json()) as { error: { code: number } }).error.code, -32700);

  // 6. Proxied path & forwarded headers are rejected.
  const proxiedRes = await post({ jsonrpc: '2.0', id: 6, method: 'tools/list' }, `http://127.0.0.1:${gw.port}/proxy/7790/mcp/taskboard/gem-1`);
  assert.equal(proxiedRes.status, 404);

  const forwardedRes = await post({ jsonrpc: '2.0', id: 7, method: 'tools/list' }, base, { 'x-forwarded-for': '203.0.113.5' });
  assert.equal(forwardedRes.status, 403);
});

test('handleBoardMcpRequest rejects non-loopback sockets and oversized bodies', async () => {
  const a = access();
  const makeMockRes = () => {
    let status = 0;
    let headers: Record<string, unknown> = {};
    let body = '';
    const res = {
      headersSent: false,
      writeHead(s: number, h: Record<string, unknown> = {}) {
        status = s;
        headers = h;
        res.headersSent = true;
      },
      end(chunk?: string) {
        if (chunk) body += chunk;
      },
      result: () => ({ status, headers, body }),
    };
    return res;
  };

  // Non-loopback remoteAddress -> 403
  const reqRemote = Object.assign(new EventEmitter(), {
    method: 'POST',
    headers: {},
    socket: { remoteAddress: '192.168.1.50' },
  }) as unknown as http.IncomingMessage;
  const resRemote = makeMockRes();
  assert.equal(handleBoardMcpRequest(reqRemote, resRemote as unknown as http.ServerResponse, '/mcp/taskboard/s1', () => a), true);
  assert.equal(resRemote.result().status, 403);

  // Oversized POST payload -> 413
  const reqBig = Object.assign(new EventEmitter(), {
    method: 'POST',
    headers: {},
    socket: { remoteAddress: '127.0.0.1' },
    destroy() {},
  }) as unknown as http.IncomingMessage;
  const resBig = makeMockRes();
  handleBoardMcpRequest(reqBig, resBig as unknown as http.ServerResponse, '/mcp/taskboard/s1', () => a, 20);
  reqBig.emit('data', Buffer.from('x'.repeat(30)));
  reqBig.emit('end');
  assert.equal(resBig.result().status, 413);
});
