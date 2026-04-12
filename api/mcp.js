// api/mcp.js - MCP Server Endpoint (Streamable HTTP Transport)
// Exponiert designare.at Knowledge Base für externe LLMs
// Protokoll: MCP Spec 2025-03-26 (JSON-RPC 2.0 über HTTP)
// Keine zusätzlichen Dependencies – reines JSON-RPC Handling
//
// Endpoint: POST /api/mcp (Streamable HTTP)
//           GET  /api/mcp (Health Check / Server-Info)
//
// Tools:
//   - search_knowledge: Semantische Suche in der designare.at Knowledge Base
//   - get_services:     Überblick über Michaels Leistungen & Expertise

import { searchContext } from '../lib/rag-service.js';
import { checkRateLimit } from '../lib/rate-limiter.js';
import { MCP_SERVER_INFO, MCP_TOOLS, executeToolCall } from '../lib/mcp-config.js';

// ═══════════════════════════════════════════════════════════════
// CORS Headers für MCP Clients
// ═══════════════════════════════════════════════════════════════
function setCorsHeaders(req, res) {
  const origin = req.headers.origin || '*';
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Mcp-Session-Id, Authorization');
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
}

// ═══════════════════════════════════════════════════════════════
// JSON-RPC Helper
// ═══════════════════════════════════════════════════════════════
function jsonRpcResponse(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function jsonRpcError(id, code, message, data = undefined) {
  return { jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } };
}

// Standard JSON-RPC Error Codes
const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INTERNAL_ERROR = -32603;

// ═══════════════════════════════════════════════════════════════
// RATE LIMITING
// ═══════════════════════════════════════════════════════════════
function getClientIp(req) {
  return req.headers['x-forwarded-for']?.split(',')[0]?.trim()
    || req.headers['x-real-ip']
    || req.socket?.remoteAddress
    || 'unknown';
}

// ═══════════════════════════════════════════════════════════════
// MAIN HANDLER
// ═══════════════════════════════════════════════════════════════
export default async function handler(req, res) {
  setCorsHeaders(req, res);

  // ── OPTIONS (CORS Preflight) ──
  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  // ── GET (Health Check / Server Discovery) ──
  if (req.method === 'GET') {
    return res.status(200).json({
      status: 'ok',
      transport: 'streamable-http',
      server: MCP_SERVER_INFO.serverInfo
    });
  }

  // ── DELETE (Session Cleanup – MCP Spec Compliance) ──
  if (req.method === 'DELETE') {
    // Stateless Server → nichts zu cleanen, aber 200 zurückgeben
    return res.status(200).json({ status: 'ok' });
  }

  // ── POST (JSON-RPC Messages) ──
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // Rate Limiting
  const clientIp = getClientIp(req);
  if (!checkRateLimit(clientIp, 'mcp')) {
    console.warn(`⚠️ MCP Rate Limit: ${clientIp}`);
    return res.status(429).json(
      jsonRpcError(null, -32000, 'Rate limit exceeded. Try again later.')
    );
  }

  // JSON-RPC Body parsen
  let body;
  try {
    body = req.body;
    if (!body || typeof body !== 'object') {
      return res.status(400).json(jsonRpcError(null, PARSE_ERROR, 'Invalid JSON'));
    }
  } catch (err) {
    return res.status(400).json(jsonRpcError(null, PARSE_ERROR, 'Parse error'));
  }

  const { method, params, id } = body;

  console.log(`🔌 MCP [${method}] von ${clientIp}`);

  // ═══════════════════════════════════════════════════════════
  // JSON-RPC Method Dispatch
  // ═══════════════════════════════════════════════════════════
  try {
    switch (method) {

      // ── Initialize: Handshake mit dem Client ──
      case 'initialize':
        return res.status(200).json(jsonRpcResponse(id, {
          protocolVersion: MCP_SERVER_INFO.protocolVersion,
          capabilities: MCP_SERVER_INFO.capabilities,
          serverInfo: MCP_SERVER_INFO.serverInfo
        }));

      // ── Notifications: Client bestätigt Initialisierung ──
      case 'notifications/initialized':
        return res.status(202).end();

      // ── Tools List: Welche Tools bietet der Server? ──
      case 'tools/list':
        return res.status(200).json(jsonRpcResponse(id, {
          tools: MCP_TOOLS
        }));

      // ── Tools Call: Tool ausführen ──
      case 'tools/call': {
        const toolName = params?.name;
        const toolArgs = params?.arguments || {};

        if (!toolName) {
          return res.status(200).json(
            jsonRpcError(id, INVALID_REQUEST, 'Missing tool name')
          );
        }

        console.log(`🔧 MCP Tool: ${toolName} | Args: ${JSON.stringify(toolArgs).substring(0, 100)}`);

        const result = await executeToolCall(toolName, toolArgs);
        return res.status(200).json(jsonRpcResponse(id, result));
      }

      // ── Ping: Keep-alive ──
      case 'ping':
        return res.status(200).json(jsonRpcResponse(id, {}));

      // ── Unbekannte Methode ──
      default:
        return res.status(200).json(
          jsonRpcError(id, METHOD_NOT_FOUND, `Method not found: ${method}`)
        );
    }

  } catch (error) {
    console.error('❌ MCP Error:', error.message);
    return res.status(200).json(
      jsonRpcError(id, INTERNAL_ERROR, 'Internal server error')
    );
  }
}
