import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
const MAX_BODY_BYTES = 2 * 1024 * 1024;

/*
 * v79: JSON is gzipped when the client accepts it (the chat list was 280 KB
 * raw on every view switch), and a successful GET carries an ETag with
 * `no-cache`: the browser keeps a copy but must revalidate EVERY time, so an
 * unchanged list costs a bodiless 304 and a changed one is never served
 * stale. Anything else stays `no-store`.
 */
const GZIP_MIN_BYTES = 1024;

export function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload));
  const req = res.req;
  const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
  if (status === 200 && req?.method === 'GET') {
    headers['Cache-Control'] = 'no-cache';
    headers.ETag = `W/"${createHash('sha1').update(body).digest('base64url').slice(0, 22)}"`;
    headers.Vary = 'Accept-Encoding';
    if (req.headers['if-none-match'] === headers.ETag) {
      res.writeHead(304, { ETag: headers.ETag, 'Cache-Control': 'no-cache', Vary: 'Accept-Encoding' });
      res.end();
      return;
    }
  }
  let out = body;
  if (body.length > GZIP_MIN_BYTES && /\bgzip\b/.test(req?.headers['accept-encoding'] ?? '')) {
    out = gzipSync(body);
    headers['Content-Encoding'] = 'gzip';
  }
  headers['Content-Length'] = out.length;
  res.writeHead(status, headers);
  res.end(out);
}

export function sendError(res, status, message) {
  sendJson(res, status, { error: message });
}

export async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      const err = new Error('Request body too large');
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    const err = new Error('Invalid JSON body');
    err.status = 400;
    throw err;
  }
}

export async function readRawBody(req, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) {
      const err = new Error(`File exceeds the ${Math.round(maxBytes / 1024 / 1024)}MB limit`);
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function openSseStream(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
    Connection: 'keep-alive',
    // Belt and braces against any intermediary that might buffer the stream.
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();
  // Retry hint honoured by EventSource on reconnect.
  res.write('retry: 2000\n\n');
}

export function writeSseEvent(res, { seq, type, data }) {
  if (res.writableEnded) return;
  res.write(`id: ${seq}\nevent: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
}

export function writeSseComment(res, text) {
  if (res.writableEnded) return;
  res.write(`: ${text}\n\n`);
}
