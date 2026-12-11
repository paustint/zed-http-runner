// Local HTTP server used by the tests and by `node scripts/demo-server.mjs`.
// Nothing in the test suite talks to any other host.
import http from 'node:http';
import { gzipSync } from 'node:zlib';

// 1x1 transparent PNG.
export const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010806000000' +
    '1f15c4890000000d49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);
const BOMB = gzipSync(Buffer.alloc(20 * 1024 * 1024));
export const BIG_JSON = '{"id":12345678901234567890,"price":1.10,"name":"caf\\u00e9","nested":{"list":[1,2,{"x":null}],"empty":{},"none":[]}}';

export function createServer() {
  return http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => route(req, res, Buffer.concat(chunks)));
  });
}

function json(res, status, value, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
  res.end(typeof value === 'string' ? value : JSON.stringify(value));
}

function route(req, res, body) {
  const url = new URL(req.url, 'http://localhost');
  const parts = url.pathname.split('/').filter(Boolean);
  switch (parts[0]) {
    case undefined:
    case 'echo':
      return json(res, 200, {
        method: req.method,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        headers: req.headers,
        body: body.toString('utf8'),
        bodyBytes: body.length,
      });
    case 'status': {
      const code = Number(parts[1]) || 500;
      return json(res, code, { status: code });
    }
    case 'redirect': {
      const n = Number(parts[1]) || 0;
      res.writeHead(302, { location: n > 1 ? `/redirect/${n - 1}` : '/echo?redirected=1' });
      return res.end('moved');
    }
    case 'see-other':
      res.writeHead(303, { location: '/echo?after=303' });
      return res.end();
    case 'big':
      return json(res, 200, BIG_JSON);
    case 'png':
      res.writeHead(200, { 'content-type': 'image/png' });
      return res.end(PNG);
    case 'large': {
      const bytes = Number(url.searchParams.get('bytes')) || 1024 * 1024;
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('x'.repeat(bytes - 1) + '\n');
    }
    case 'large-json': {
      const items = Number(url.searchParams.get('items')) || 1000;
      const list = Array.from({ length: items }, (_, i) => ({ i, name: `item ${i}` }));
      return json(res, 200, list);
    }
    case 'slow': {
      const ms = Number(url.searchParams.get('ms')) || 1000;
      return setTimeout(() => json(res, 200, { waited: ms }), ms);
    }
    case 'cookies':
      return json(res, 200, { cookie: req.headers.cookie ?? null }, { 'set-cookie': ['session=abc; Path=/; HttpOnly', 'theme=dark'] });
    case 'latin1':
      res.writeHead(200, { 'content-type': 'text/plain; charset=iso-8859-1' });
      return res.end(Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a])); // "café\n"
    case 'bomb': {
      // A few KB on the wire, 20 MB once decoded.
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-encoding': 'gzip' });
      return res.end(BOMB);
    }
    case 'gzip':
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
      return res.end(gzipSync(Buffer.from('{"compressed":true}')));
    case 'empty':
      res.writeHead(204);
      return res.end();
    case 'html':
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end('<!doctype html>\n<html><body><h1>Hello</h1></body></html>\n');
    case 'xml':
      res.writeHead(200, { 'content-type': 'application/xml' });
      return res.end('<?xml version="1.0"?><items><item id="1">widget</item></items>');
    case 'invalid-json':
      return json(res, 200, '{"truncated": [1, 2');
    default:
      return json(res, 404, { error: 'not found', path: url.pathname });
  }
}

/** Start on a free port; resolves to { server, url, close }. */
export function start(port = 0, host = '127.0.0.1') {
  const server = createServer();
  return new Promise((resolve) => {
    server.listen(port, host, () => {
      const { port: p } = server.address();
      resolve({ server, url: `http://${host}:${p}`, close: () => new Promise((r) => server.close(r)) });
    });
  });
}
