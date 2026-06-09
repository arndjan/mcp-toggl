#!/usr/bin/env node
// Shared HTTP MCP service for Toggl.
//
// Runs as a single long-lived process (via launchd). Every Claude Code session
// connects to it over the streamable-HTTP transport, so the Toggl tools are
// served by ONE process instead of one stdio subprocess per session.
//
// Stateless MCP layer: a fresh Server + transport is built per POST, but the
// module-level cache singleton in index.ts is shared across all of them — so
// the warm Toggl cache benefits every session instead of being rebuilt per
// subprocess.
//
// Binds to 127.0.0.1 only. The Toggl API key lives here (in the service env),
// never in each session's client config.
import http from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createServer } from './index.js';

const HOST = process.env.TOGGL_MCP_HOST || '127.0.0.1';
const PORT = parseInt(process.env.TOGGL_MCP_PORT || '8770', 10);
const MCP_PATH = '/mcp';

function log(...args: unknown[]) {
  console.log(new Date().toISOString(), ...args);
}

function readBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 5 * 1024 * 1024) {
        reject(new Error('Request body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!data) return resolve(undefined);
      try {
        resolve(JSON.parse(data));
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

const httpServer = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host}`);

  if (req.method === 'GET' && url.pathname === '/health') {
    return sendJson(res, 200, { ok: true, service: 'toggl-mcp' });
  }

  if (url.pathname !== MCP_PATH) {
    return sendJson(res, 404, { jsonrpc: '2.0', error: { code: -32601, message: 'Not found' }, id: null });
  }

  if (req.method !== 'POST') {
    res.writeHead(405, { 'Content-Type': 'application/json', Allow: 'POST' });
    return res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null }));
  }

  let body: unknown;
  try {
    body = await readBody(req);
  } catch (e) {
    return sendJson(res, 400, { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error: ' + (e as Error).message }, id: null });
  }

  const server = createServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });

  res.on('close', () => {
    transport.close();
    server.close();
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (e) {
    log('handleRequest error:', (e as Error).message);
    if (!res.headersSent) {
      sendJson(res, 500, { jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
    }
  }
});

httpServer.listen(PORT, HOST, () => {
  log(`Toggl MCP HTTP service listening on http://${HOST}:${PORT}${MCP_PATH}`);
});

process.on('SIGTERM', () => { log('SIGTERM, shutting down'); httpServer.close(() => process.exit(0)); });
process.on('SIGINT', () => { log('SIGINT, shutting down'); httpServer.close(() => process.exit(0)); });
