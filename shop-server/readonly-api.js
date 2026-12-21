/**
 * Authenticated read-only HTTP surface: /api/ro/* and Streamable HTTP /mcp.
 *
 * Fail closed when SHOP_READONLY_API_KEY is unset or empty. Tokens are compared
 * with crypto.timingSafeEqual. There are no write, admin, or session routes.
 */

const crypto = require('crypto');
const express = require('express');
const { createReadonlyStore } = require('./readonly');

const DEFAULT_RATE_WINDOW_MS = 60 * 1000;
const DEFAULT_RATE_MAX = 180;
const MCP_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const MCP_DEFAULT_PROTOCOL = '2025-03-26';
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

function tokenMatches(given, expected) {
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

function configuredKey(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function presentedBearer(req) {
  const header = String(req.headers.authorization || '');
  if (!header.startsWith('Bearer ')) return '';
  return header.slice(7).trim();
}

function clientIp(req) {
  return String(req.ip || (req.socket && req.socket.remoteAddress) || 'unknown').slice(0, 80);
}

function originAllowed(origin, publicSiteUrl) {
  if (!origin) return true;
  const fixed = [
    publicSiteUrl,
    'https://domokuncafe.com',
    'https://www.domokuncafe.com',
    'http://localhost:3710',
    'http://127.0.0.1:3710',
    'http://localhost:3700',
    'http://127.0.0.1:3700',
  ];
  if (fixed.includes(origin)) return true;
  const extra = (process.env.CORS_ORIGINS || '').split(',').map((item) => item.trim()).filter(Boolean);
  return extra.includes(origin);
}

function createRateLimiter({ windowMs, max }) {
  const hits = new Map();
  return function rateLimit(req, res, next) {
    const now = Date.now();
    const ip = clientIp(req);
    const recent = (hits.get(ip) || []).filter((at) => now - at < windowMs);
    if (recent.length >= max) {
      const retryAfter = Math.max(1, Math.ceil((windowMs - (now - recent[0])) / 1000));
      res.set('Retry-After', String(retryAfter));
      res.status(429).json({ error: 'Too many read-only API requests. Try again shortly.' });
      return;
    }
    recent.push(now);
    hits.set(ip, recent);
    next();
  };
}

function jsonRpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id == null ? null : id, error: { code, message } };
}

function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function toolText(payload) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
    isError: false,
  };
}

function toolError(message) {
  return {
    content: [{ type: 'text', text: message }],
    isError: true,
  };
}

const MCP_TOOLS = [
  {
    name: 'get_shop_summary',
    description: 'Read paid-order counts, revenue breakdown, units sold by SKU, fulfillment counts, live stock, unpaid checkouts, and the last order time.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'list_orders',
    description: 'List shop orders newest-first. Paid orders only unless includeUnpaid is true. Filters: status, fulfillmentStatus, since, until, limit, offset.',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', description: 'held, fulfilled, released, or paid (alias of fulfilled).' },
        fulfillmentStatus: { type: 'string', description: 'Stored, legacy, or canonical fulfillment state, such as packed, shipped, unfulfilled, or in_transit.' },
        since: { type: 'string', description: 'ISO timestamp or epoch. Inclusive lower bound.' },
        until: { type: 'string', description: 'ISO timestamp or epoch. Inclusive upper bound.' },
        includeUnpaid: { type: 'boolean', description: 'When true, include held and released checkouts. Default false.' },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
        offset: { type: 'integer', minimum: 0 },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'get_order',
    description: 'Read one order by reservation/order ID, including line items, totals, fulfillment, tracking, Stripe IDs, and customer name/email/ship-to city and state.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Reservation or order ID, such as res_…' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'get_inventory',
    description: 'Read live stock on hand, active checkout holds, available units, SKU metadata, and stock adjustment history.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'get_catalog',
    description: 'Read products, SKUs, prices, descriptions, and shipping rules.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: READ_ONLY_ANNOTATIONS,
  },
];

function createReadonlyAccess({
  apiKey,
  inventory,
  publicSiteUrl,
  catalog,
  rateLimit,
}) {
  const key = apiKey == null ? '' : String(apiKey);
  const store = createReadonlyStore(inventory, catalog);
  const windowMs = (rateLimit && rateLimit.windowMs) || DEFAULT_RATE_WINDOW_MS;
  const max = (rateLimit && rateLimit.max) || DEFAULT_RATE_MAX;
  const limiter = createRateLimiter({ windowMs, max });
  const sessions = new Map();

  function pruneSessions(now) {
    for (const [id, session] of sessions) {
      if (now - session.createdAt > SESSION_TTL_MS) sessions.delete(id);
    }
  }

  function noStore(req, res, next) {
    res.set('Cache-Control', 'no-store');
    res.set('X-Robots-Tag', 'noindex');
    next();
  }

  function authenticate(req, res, next) {
    if (!configuredKey(key)) {
      res.status(503).json({ error: 'Read-only shop API is not configured. Set SHOP_READONLY_API_KEY on the shop server.' });
      return;
    }
    const given = presentedBearer(req);
    if (!given || !tokenMatches(given, key.trim())) {
      res.set('WWW-Authenticate', 'Bearer realm="domo-shop-readonly"');
      res.status(401).json({ error: 'Missing or invalid read-only API token.' });
      return;
    }
    next();
  }

  function sendStoreError(res, error) {
    const status = error.status || 500;
    if (error.payload) return res.status(status).json(error.payload);
    const tell = error.public || status < 500;
    return res.status(status).json({ error: tell ? error.message : 'Something went wrong.' });
  }

  const restRouter = express.Router();
  restRouter.use(noStore);
  restRouter.use(limiter);
  restRouter.use(authenticate);

  restRouter.get('/health', (req, res) => {
    try {
      res.json(store.health());
    } catch (error) {
      sendStoreError(res, error);
    }
  });

  restRouter.get('/summary', (req, res) => {
    try {
      res.json(store.summary());
    } catch (error) {
      sendStoreError(res, error);
    }
  });

  restRouter.get('/orders', (req, res) => {
    try {
      res.json(store.listOrders(req.query || {}));
    } catch (error) {
      sendStoreError(res, error);
    }
  });

  restRouter.get('/orders/:id', (req, res) => {
    try {
      res.json(store.getOrder(req.params.id));
    } catch (error) {
      sendStoreError(res, error);
    }
  });

  restRouter.get('/inventory', (req, res) => {
    try {
      res.json(store.inventory());
    } catch (error) {
      sendStoreError(res, error);
    }
  });

  restRouter.get('/catalog', (req, res) => {
    try {
      res.json(store.catalog());
    } catch (error) {
      sendStoreError(res, error);
    }
  });

  restRouter.all('*', (req, res) => {
    res.status(405).json({ error: 'Read-only API accepts GET only.' });
  });

  function callTool(name, args) {
    const input = args && typeof args === 'object' ? args : {};
    if (name === 'get_shop_summary') return store.summary();
    if (name === 'list_orders') return store.listOrders(input);
    if (name === 'get_order') return store.getOrder(input.id);
    if (name === 'get_inventory') return store.inventory();
    if (name === 'get_catalog') return store.catalog();
    const error = new Error('Unknown tool: ' + name);
    error.code = -32602;
    throw error;
  }

  function handleRpc(message, sessionId) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      return { kind: 'response', body: jsonRpcError(null, -32600, 'Invalid JSON-RPC request.') };
    }
    if (message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      if (message.id !== undefined && message.result === undefined && message.error === undefined) {
        return { kind: 'response', body: jsonRpcError(message.id, -32600, 'Invalid JSON-RPC request.') };
      }
      return { kind: 'accepted' };
    }
    const isNotification = message.id === undefined;
    const method = message.method;
    const params = message.params || {};

    if (method === 'initialize') {
      const requested = params.protocolVersion;
      const protocolVersion = MCP_PROTOCOL_VERSIONS.includes(requested) ? requested : MCP_DEFAULT_PROTOCOL;
      const id = crypto.randomBytes(24).toString('hex');
      sessions.set(id, { createdAt: Date.now(), protocolVersion });
      return {
        kind: 'response',
        sessionId: id,
        body: jsonRpcResult(message.id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'domo-shop-readonly', version: '1.0.0' },
          instructions: 'Read-only Domo Cafe shop data. Tools cannot write, refund, fulfill, or change inventory.',
        }),
      };
    }

    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return { kind: 'accepted' };
    }

    if (isNotification) return { kind: 'accepted' };

    if (method === 'ping') {
      return { kind: 'response', body: jsonRpcResult(message.id, {}) };
    }

    if (method === 'tools/list') {
      return { kind: 'response', body: jsonRpcResult(message.id, { tools: MCP_TOOLS }) };
    }

    if (method === 'tools/call') {
      const name = params.name;
      if (!MCP_TOOLS.some((tool) => tool.name === name)) {
        return { kind: 'response', body: jsonRpcError(message.id, -32602, 'Unknown tool: ' + name) };
      }
      try {
        const payload = callTool(name, params.arguments || {});
        return { kind: 'response', body: jsonRpcResult(message.id, toolText(payload)) };
      } catch (error) {
        if (error.code === -32602) {
          return { kind: 'response', body: jsonRpcError(message.id, -32602, error.message) };
        }
        return { kind: 'response', body: jsonRpcResult(message.id, toolError(error.message || 'Tool failed.')) };
      }
    }

    return { kind: 'response', body: jsonRpcError(message.id, -32601, 'Method not found.') };
  }

  function sessionFrom(req) {
    const id = String(req.headers['mcp-session-id'] || '').trim();
    return id || '';
  }

  function requireKnownSession(req, res, { allowMissing }) {
    pruneSessions(Date.now());
    const id = sessionFrom(req);
    if (!id) {
      if (allowMissing) return '';
      res.status(400).json({ error: 'Missing Mcp-Session-Id.' });
      return null;
    }
    if (!sessions.has(id)) {
      res.status(404).json({ error: 'Unknown or expired MCP session.' });
      return null;
    }
    return id;
  }

  const mcpRouter = express.Router();
  mcpRouter.use(noStore);
  mcpRouter.use(limiter);
  mcpRouter.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && !originAllowed(origin, publicSiteUrl || '')) {
      res.status(403).json({ error: 'Origin is not allowed.' });
      return;
    }
    next();
  });
  mcpRouter.use(authenticate);

  mcpRouter.post('/', (req, res) => {
    const payload = req.body;
    const messages = Array.isArray(payload) ? payload : [payload];
    if (!messages.length) {
      return res.status(400).json(jsonRpcError(null, -32600, 'Empty JSON-RPC payload.'));
    }
    const isInitialize = messages.length === 1 && messages[0] && messages[0].method === 'initialize';
    if (!isInitialize) {
      const session = requireKnownSession(req, res, { allowMissing: true });
      if (session === null) return;
    } else {
      pruneSessions(Date.now());
    }

    const outcomes = messages.map((message) => handleRpc(message, sessionFrom(req)));
    const onlyAccepted = outcomes.every((outcome) => outcome.kind === 'accepted');
    if (onlyAccepted) return res.status(202).end();

    const responses = outcomes.filter((outcome) => outcome.kind === 'response').map((outcome) => outcome.body);
    const newSession = outcomes.find((outcome) => outcome.sessionId);
    if (newSession) res.set('Mcp-Session-Id', newSession.sessionId);
    if (Array.isArray(payload)) return res.json(responses);
    return res.json(responses[0]);
  });

  mcpRouter.get('/', (req, res) => {
    const accept = String(req.headers.accept || '');
    if (!accept.includes('text/event-stream')) {
      res.status(405).json({ error: 'GET /mcp requires Accept: text/event-stream.' });
      return;
    }
    const session = requireKnownSession(req, res, { allowMissing: true });
    if (session === null) return;
    res.status(200);
    res.set('Content-Type', 'text/event-stream');
    res.set('Cache-Control', 'no-store');
    res.set('Connection', 'keep-alive');
    res.write(': connected\n\n');
    const timer = setInterval(() => {
      res.write(': ping\n\n');
    }, 25000);
    req.on('close', () => clearInterval(timer));
  });

  mcpRouter.delete('/', (req, res) => {
    const id = sessionFrom(req);
    if (!id) {
      res.status(400).json({ error: 'Missing Mcp-Session-Id.' });
      return;
    }
    if (!sessions.has(id)) {
      res.status(404).json({ error: 'Unknown or expired MCP session.' });
      return;
    }
    sessions.delete(id);
    res.status(200).json({ ok: true });
  });

  mcpRouter.all('/', (req, res) => {
    res.status(405).json({ error: 'MCP endpoint accepts GET, POST, and DELETE.' });
  });

  return { restRouter, mcpRouter, store };
}

module.exports = {
  createReadonlyAccess,
  tokenMatches,
  MCP_TOOLS,
  DEFAULT_RATE_MAX,
  DEFAULT_RATE_WINDOW_MS,
};
