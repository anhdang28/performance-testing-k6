import crypto from 'node:crypto';
import http from 'node:http';
import { pathToFileURL } from 'node:url';

export const SEEDED_PRODUCTS = Object.freeze([
  { sku: 'SKU-001', name: 'Ao Thun Cotton MiniShop', category: 'apparel', priceVnd: 199000, stock: 120 },
  { sku: 'SKU-002', name: 'Ao Khoac Gio MiniShop', category: 'apparel', priceVnd: 459000, stock: 75 },
  { sku: 'SKU-003', name: 'Ao So Mi Linen Minimal', category: 'apparel', priceVnd: 349000, stock: 60 },
  { sku: 'SKU-004', name: 'Quan Jeans Slim Fit', category: 'apparel', priceVnd: 520000, stock: 90 },
  { sku: 'SKU-005', name: 'Quan Short Kaki Travel', category: 'apparel', priceVnd: 260000, stock: 110 },
  { sku: 'SKU-006', name: 'Giay Sneaker Runner Air', category: 'footwear', priceVnd: 890000, stock: 45 },
  { sku: 'SKU-007', name: 'Giay Loafer Da Classic', category: 'footwear', priceVnd: 780000, stock: 35 },
  { sku: 'SKU-008', name: 'Balo Laptop Chongsoc 15in', category: 'accessories', priceVnd: 590000, stock: 80 },
  { sku: 'SKU-009', name: 'Tui Tote Canvas MiniShop', category: 'accessories', priceVnd: 145000, stock: 200 },
  { sku: 'SKU-010', name: 'Mu Luoi Trai Sport', category: 'accessories', priceVnd: 129000, stock: 150 },
  { sku: 'SKU-011', name: 'Binh Giu Nhiet Inox 750ml', category: 'lifestyle', priceVnd: 289000, stock: 95 },
  { sku: 'SKU-012', name: 'Tai Nghe Bluetooth Urban', category: 'electronics', priceVnd: 690000, stock: 50 },
]);

export const SEEDED_BUYERS = Object.freeze(
  Array.from({ length: 10 }, (_, idx) => {
    const num = String(idx + 1).padStart(2, '0');
    return Object.freeze({
      buyerId: `BUYER-${num}`,
      email: `buyer-${num}@minishop.test`,
      password: 'PerfPass!2026',
      tier: idx < 3 ? 'vip' : 'standard',
    });
  }),
);

const VALID_MODES = new Set(['none', 'slow_db', 'pool_exhaust', 'memory_leak']);
const MAX_LEAK_ENTRIES = 5000;
const TOKEN_TTL_SEC = 300;
const MAX_ACTIVE_TOKENS = 2000;
const MAX_TRACKED_PERF_RUNS = 50;
const MAX_ORDERS_PER_RUN = 2000;

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;

    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        reject(new Error('PAYLOAD_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('INVALID_JSON'));
      }
    });

    req.on('error', reject);
  });
}

/**
 * Create a controllable MiniShop performance target HTTP server.
 *
 * Supported bottleneckMode values:
 * - "none": fast baseline behavior (~1-5ms per request)
 * - "slow_db": simulates missing DB indexes (45-75ms catalog, 60-95ms search, 50-70ms order write)
 * - "pool_exhaust": holds DB pool slots for 60ms and returns HTTP 503 when activeDbConnections >= maxDbConnections
 * - "memory_leak": retains a bounded request buffer array (capped at 5000 entries) exposed via /metrics
 */
export function createMiniShopPerfServer({ bottleneckMode = 'none', maxDbConnections = 4 } = {}) {
  const mode = VALID_MODES.has(bottleneckMode) ? bottleneckMode : 'none';
  const poolLimit = Number.isInteger(maxDbConnections) && maxDbConnections > 0 ? maxDbConnections : 4;

  const startedAtMs = Date.now();
  const productBySku = new Map(SEEDED_PRODUCTS.map((item) => [item.sku, item]));
  const buyerByEmail = new Map(SEEDED_BUYERS.map((buyer) => [buyer.email.toLowerCase(), buyer]));
  const authTokens = new Map();
  const syntheticOrdersByRun = new Map();
  const leakRetentionBuffer = [];

  let requestSeq = 0;
  let totalRequests = 0;
  let error5xxCount = 0;
  let activeDbConnections = 0;
  let poolExhaustedCount = 0;

  function getSyntheticOrderCount() {
    let count = 0;
    for (const orders of syntheticOrdersByRun.values()) {
      count += orders.length;
    }
    return count;
  }

  function recordSyntheticOrder(perfRunId, orderMeta) {
    let bucket = syntheticOrdersByRun.get(perfRunId);
    if (!bucket) {
      if (syntheticOrdersByRun.size >= MAX_TRACKED_PERF_RUNS) {
        const oldestKey = syntheticOrdersByRun.keys().next().value;
        syntheticOrdersByRun.delete(oldestKey);
      }
      bucket = [];
      syntheticOrdersByRun.set(perfRunId, bucket);
    }

    if (bucket.length >= MAX_ORDERS_PER_RUN) {
      bucket.shift();
    }
    bucket.push(orderMeta);
  }

  function issueAuthToken(buyer) {
    const now = Date.now();
    if (authTokens.size >= MAX_ACTIVE_TOKENS) {
      for (const [tokenKey, tokenInfo] of authTokens.entries()) {
        if (tokenInfo.expiresAtMs <= now) {
          authTokens.delete(tokenKey);
        }
      }
      if (authTokens.size >= MAX_ACTIVE_TOKENS) {
        const oldestToken = authTokens.keys().next().value;
        authTokens.delete(oldestToken);
      }
    }

    const accessToken = `tok_${crypto.randomBytes(12).toString('hex')}`;
    authTokens.set(accessToken, {
      buyerId: buyer.buyerId,
      email: buyer.email,
      expiresAtMs: now + TOKEN_TTL_SEC * 1000,
    });
    return accessToken;
  }

  function resolveBuyerFromAuthHeader(req) {
    const rawHeader = req.headers.authorization;
    if (!rawHeader || typeof rawHeader !== 'string') {
      return { ok: true, buyerId: 'guest' };
    }

    const match = rawHeader.trim().match(/^Bearer\s+(\S+)$/i);
    if (!match) {
      return { ok: false, buyerId: null };
    }

    const token = match[1];
    const tokenInfo = authTokens.get(token);
    if (!tokenInfo || tokenInfo.expiresAtMs <= Date.now()) {
      if (tokenInfo) {
        authTokens.delete(token);
      }
      return { ok: false, buyerId: null };
    }

    return { ok: true, buyerId: tokenInfo.buyerId };
  }

  const server = http.createServer(async (req, res) => {
    requestSeq += 1;
    totalRequests += 1;

    const seq = requestSeq;
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const { pathname } = url;
    const method = (req.method || 'GET').toUpperCase();

    try {
      if (method === 'GET' && pathname === '/health') {
        sendJson(res, 200, {
          status: 'ok',
          mode,
          activeDbConnections,
          maxDbConnections: poolLimit,
        });
        return;
      }

      if (method === 'GET' && pathname === '/metrics') {
        const uptimeSec = Number(((Date.now() - startedAtMs) / 1000).toFixed(2));
        const heapUsedMb = Number((process.memoryUsage().heapUsed / (1024 * 1024)).toFixed(2));

        sendJson(res, 200, {
          uptimeSec,
          mode,
          totalRequests,
          error5xxCount,
          activeDbConnections,
          maxDbConnections: poolLimit,
          poolExhaustedCount,
          retainedLeakEntries: leakRetentionBuffer.length,
          syntheticOrderCount: getSyntheticOrderCount(),
          heapUsedMb,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/auth/login') {
        let payload;
        try {
          payload = await readJsonBody(req);
        } catch (err) {
          sendJson(res, 400, { error: err.message || 'INVALID_JSON' });
          return;
        }

        const email = typeof payload?.email === 'string' ? payload.email.trim().toLowerCase() : '';
        const password = typeof payload?.password === 'string' ? payload.password : '';
        const buyer = buyerByEmail.get(email);

        if (!buyer || buyer.password !== password) {
          sendJson(res, 401, {
            error: 'INVALID_CREDENTIALS',
            message: 'Invalid email or password.',
          });
          return;
        }

        const accessToken = issueAuthToken(buyer);
        sendJson(res, 200, {
          accessToken,
          buyerId: buyer.buyerId,
          expiresInSec: TOKEN_TTL_SEC,
        });
        return;
      }

      if (method === 'POST' && pathname === '/qa/perf-cleanup') {
        let payload = {};
        try {
          payload = await readJsonBody(req);
        } catch (err) {
          sendJson(res, 400, { error: err.message || 'INVALID_JSON' });
          return;
        }

        const rawRunId =
          (typeof payload?.perfRunId === 'string' && payload.perfRunId.trim()) ||
          (url.searchParams.get('runId') || '').trim() ||
          (url.searchParams.get('perfRunId') || '').trim();

        if (!rawRunId) {
          sendJson(res, 400, {
            error: 'MISSING_PERF_RUN_ID',
            message: 'Provide perfRunId in JSON body or ?runId=... query parameter.',
          });
          return;
        }

        const existingBucket = syntheticOrdersByRun.get(rawRunId);
        const deletedOrders = existingBucket ? existingBucket.length : 0;
        syntheticOrdersByRun.delete(rawRunId);

        sendJson(res, 200, {
          perfRunId: rawRunId,
          deletedOrders,
          remainingOrders: getSyntheticOrderCount(),
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/products') {
        if (mode === 'slow_db') {
          const simulatedDelayMs = 45 + ((seq * 7) % 31);
          await delay(simulatedDelayMs);
        }

        sendJson(res, 200, {
          items: SEEDED_PRODUCTS,
          total: SEEDED_PRODUCTS.length,
          mode,
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/search') {
        const rawQuery = (url.searchParams.get('q') || '').trim().toLowerCase();

        if (mode === 'slow_db') {
          const simulatedDelayMs = 60 + ((seq * 11) % 36);
          await delay(simulatedDelayMs);
        }

        const matched = rawQuery
          ? SEEDED_PRODUCTS.filter(
              (item) =>
                item.name.toLowerCase().includes(rawQuery) ||
                item.sku.toLowerCase().includes(rawQuery) ||
                item.category.toLowerCase().includes(rawQuery),
            )
          : SEEDED_PRODUCTS;

        sendJson(res, 200, {
          query: rawQuery,
          items: matched,
          total: matched.length,
          mode,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/orders') {
        const authResult = resolveBuyerFromAuthHeader(req);
        if (!authResult.ok) {
          sendJson(res, 401, {
            error: 'INVALID_ACCESS_TOKEN',
            message: 'Authorization Bearer token is invalid or expired.',
          });
          return;
        }

        const rawRunHeader = req.headers['x-perf-run-id'];
        const perfRunId =
          typeof rawRunHeader === 'string' && rawRunHeader.trim() ? rawRunHeader.trim() : 'default';

        let payload;
        try {
          payload = await readJsonBody(req);
        } catch (err) {
          sendJson(res, 400, { error: err.message || 'INVALID_JSON' });
          return;
        }

        const sku = typeof payload?.sku === 'string' ? payload.sku.trim() : '';
        const quantity = Number(payload?.quantity);

        if (!sku || !Number.isInteger(quantity) || quantity < 1 || quantity > 100) {
          sendJson(res, 400, {
            error: 'INVALID_ORDER_PAYLOAD',
            message: 'Required: valid sku (string) and quantity (integer 1..100).',
          });
          return;
        }

        const product = productBySku.get(sku);
        if (!product) {
          sendJson(res, 404, { error: 'PRODUCT_NOT_FOUND', sku });
          return;
        }

        if (mode === 'pool_exhaust') {
          if (activeDbConnections >= poolLimit) {
            poolExhaustedCount += 1;
            error5xxCount += 1;
            sendJson(res, 503, {
              error: 'DB_POOL_EXHAUSTED',
              activeDbConnections,
              maxDbConnections: poolLimit,
            });
            return;
          }

          activeDbConnections += 1;
          try {
            await delay(60);
          } finally {
            activeDbConnections -= 1;
          }
        } else if (mode === 'slow_db') {
          activeDbConnections += 1;
          try {
            const simulatedDelayMs = 50 + ((seq * 5) % 21);
            await delay(simulatedDelayMs);
          } finally {
            activeDbConnections -= 1;
          }
        } else if (mode === 'memory_leak') {
          if (leakRetentionBuffer.length < MAX_LEAK_ENTRIES) {
            leakRetentionBuffer.push({
              seq,
              sku,
              quantity,
              retainedAt: Date.now(),
              padding: Buffer.alloc(256, 0x61),
            });
          }
          await delay(1);
        } else {
          await delay(1);
        }

        const orderId = `ORD-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
        const totalVnd = product.priceVnd * quantity;
        const buyerId = authResult.buyerId;

        recordSyntheticOrder(perfRunId, {
          orderId,
          sku,
          quantity,
          totalVnd,
          buyerId,
          createdAt: Date.now(),
        });

        sendJson(res, 201, {
          orderId,
          sku,
          quantity,
          totalVnd,
          buyerId,
          perfRunId,
        });
        return;
      }

      sendJson(res, 404, { error: 'NOT_FOUND', path: pathname });
    } catch (err) {
      error5xxCount += 1;
      sendJson(res, 500, {
        error: 'INTERNAL_SERVER_ERROR',
        message: err instanceof Error ? err.message : 'Unexpected server error',
      });
    }
  });

  return server;
}

const isDirectExecution =
  Boolean(process.argv[1]) && pathToFileURL(process.argv[1]).href === import.meta.url;

if (isDirectExecution) {
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '127.0.0.1';
  const bottleneckMode = process.env.BOTTLENECK_MODE || 'none';
  const maxDbConnections = Number(process.env.MAX_DB_CONNECTIONS || 4);

  const server = createMiniShopPerfServer({ bottleneckMode, maxDbConnections });

  server.listen(port, host, () => {
    console.log(
      `[MiniShop Perf Server] Listening on http://${host}:${port} (mode=${bottleneckMode}, maxDbConnections=${maxDbConnections})`,
    );
  });

  const shutdown = (signal) => {
    console.log(`[MiniShop Perf Server] Received ${signal}, shutting down gracefully...`);
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 3000).unref();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}
