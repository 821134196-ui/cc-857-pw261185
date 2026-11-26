import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RelationalDatabase } from './database.js';
import { HttpError } from './errors.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const publicDir = path.join(__dirname, '..', 'public');

export function createServer(database = new RelationalDatabase()) {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const pathname = url.pathname;

      if (pathname.startsWith('/api/')) {
        await handleApi(req, res, url, database);
        return;
      }

      await serveStatic(req, res, pathname);
    } catch (error) {
      sendError(res, error);
    }
  });
}

async function handleApi(req, res, url, db) {
  const parts = url.pathname.split('/').filter(Boolean);
  // ['api', ...]
  if (req.method === 'GET' && url.pathname === '/api/health') {
    sendJson(res, 200, { ok: true, service: 'cyclic-relational-lab' });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/state') {
    sendJson(res, 200, db.state());
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/reset') {
    const committed = db.reset();
    sendJson(res, 200, { ok: true, committed, state: db.state() });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/tx') {
    sendJson(res, 201, { ok: true, transaction: db.begin() });
    return;
  }

  const txIndex = parts.indexOf('tx');
  if (txIndex !== -1 && parts[txIndex + 1]) {
    const txId = parts[txIndex + 1];
    const action = parts[txIndex + 2] ?? null;

    if (req.method === 'GET' && action === null) {
      const tx = db.transactions.get(txId);
      if (!tx) throw new HttpError(404, 'TRANSACTION_NOT_FOUND', '事务不存在或已结束');
      sendJson(res, 200, { ok: true, transaction: tx.view() });
      return;
    }

    const body = await readJsonBody(req);

    if (req.method === 'POST' && action === 'deletions') {
      const transaction = db.requestDelete(txId, body);
      sendJson(res, 200, { ok: true, transaction });
      return;
    }

    if (req.method === 'POST' && action === 'constraints') {
      const transaction = db.setConstraintMode(txId, body);
      sendJson(res, 200, { ok: true, transaction });
      return;
    }

    if (req.method === 'POST' && action === 'rollback') {
      sendJson(res, 200, db.rollback(txId));
      return;
    }

    if (req.method === 'POST' && action === 'commit') {
      const result = db.commit(txId, body ?? {});
      if (result.ok) {
        sendJson(res, 200, result);
      } else if (result.kind === 'validation') {
        sendJson(res, 422, result);
      } else {
        sendJson(res, 409, result);
      }
      return;
    }
  }

  throw new HttpError(404, 'NOT_FOUND', `未知 API：${req.method} ${url.pathname}`);
}

async function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', '只支持 GET/HEAD 静态资源');
  }

  const requested = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const filePath = path.normalize(path.join(publicDir, requested));
  if (!filePath.startsWith(publicDir)) {
    throw new HttpError(403, 'FORBIDDEN', '非法路径');
  }

  try {
    const data = await readFile(filePath);
    const ext = path.extname(filePath);
    res.writeHead(200, {
      'content-type': contentType(ext),
      'cache-control': 'no-store',
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      const fallback = await readFile(path.join(publicDir, 'index.html'));
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(fallback);
      return;
    }
    throw error;
  }
}

function contentType(ext) {
  return {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
  }[ext] ?? 'application/octet-stream';
}

async function readJsonBody(req) {
  if (req.method === 'GET' || req.method === 'HEAD') return {};
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1_000_000) {
      throw new HttpError(413, 'BODY_TOO_LARGE', '请求体过大');
    }
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'BAD_JSON', '请求体不是合法 JSON');
  }
}

function sendJson(res, status, payload) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(payload, null, 2));
}

function sendError(res, error) {
  const status = error.status ?? 500;
  if (status >= 500) console.error(error);
  const payload = {
    ok: false,
    code: error.code ?? 'INTERNAL_ERROR',
    error: {
      code: error.code ?? 'INTERNAL_ERROR',
      message: error.message ?? '服务器内部错误',
      details: error.details,
      violations: error.violations,
    },
  };
  if (error.violations) {
    payload.kind = 'constraint';
    payload.code = error.code ?? 'CONSTRAINT_VIOLATION';
    payload.violations = error.violations;
    payload.validation = error.report;
  }
  sendJson(res, status, payload);
}

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '0.0.0.0';

if (import.meta.url === `file://${process.argv[1]}`) {
  const server = createServer();
  server.listen(port, host, () => {
    console.log(`Cyclic relational lab listening on http://${host}:${port}`);
  });
}
