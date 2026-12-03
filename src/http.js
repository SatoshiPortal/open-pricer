import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';

const SHARED_CACHE_SECONDS = 15;

const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Access-Control-Allow-Origin': '*',
};

const DOCS_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'";
const docsAssets = new Map([
  ['/', 'index.html', 'text/html'],
  ['/assets/docs.css', 'docs.css', 'text/css'],
  ['/assets/docs.js', 'docs.js', 'text/javascript'],
].map(([path, file, type]) => {
  const body = readFileSync(new URL(`../public/${file}`, import.meta.url));
  return [path, {
    body,
    headers: {
      'Content-Type': `${type}; charset=utf-8`,
      'Content-Length': body.length,
      'Cache-Control': 'public, max-age=300',
      'Content-Security-Policy': DOCS_CSP,
      'X-Content-Type-Options': 'nosniff',
    },
  }];
}));

function acceptsGzip(header = '') {
  return header.split(',').some((entry) => {
    const [coding, ...parameters] = entry.split(';').map((part) => part.trim().toLowerCase());
    return coding === 'gzip' && !parameters.some((parameter) => /^q=0(?:\.0*)?$/.test(parameter));
  });
}

function matchesTag(header, tag) {
  return header?.split(',').some((value) => {
    const candidate = value.trim();
    return candidate === '*' || candidate.replace(/^W\//, '') === tag;
  });
}

function writeError(response, status, message, headers = {}) {
  response.writeHead(status, { ...JSON_HEADERS, 'Cache-Control': 'no-store', ...headers });
  response.end(JSON.stringify({ error: message }));
}

export function createPriceServer(feed, clock = Date.now) {
  let published;
  let timer;

  function publish() {
    const { body, expiresAt } = feed.snapshot();
    const content = JSON.stringify({ ...body, generatedAt: undefined });
    if (published?.content === content) {
      published.expiresAt = expiresAt;
    } else {
      const identity = Buffer.from(JSON.stringify(body));
      published = {
        status: Object.values(body.rates).some((rate) => rate.price !== null) ? 200 : 503,
        expiresAt,
        content,
        identity,
        gzip: gzipSync(identity),
        tag: '"' + createHash('sha256').update(identity).digest('base64url') + '"',
      };
    }

    clearTimeout(timer);
    if (Number.isFinite(expiresAt)) {
      const delay = Math.max(0, expiresAt - clock());
      timer = setTimeout(publish, delay);
      timer.unref();
    }
  }

  const server = createServer((request, response) => {
    const path = request.url.split('?')[0];
    const asset = docsAssets.get(path);
    if (path !== '/v1/prices' && !asset) {
      writeError(response, 404, 'Not found');
      return;
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      writeError(response, 405, 'Method not allowed', { Allow: 'GET, HEAD' });
      return;
    }
    if (asset) {
      response.writeHead(200, asset.headers).end(request.method === 'HEAD' ? undefined : asset.body);
      return;
    }

    const now = clock();
    // An incoming request can reach the deadline before the timer callback.
    if (now >= published.expiresAt) publish();
    const { status, expiresAt, tag } = published;
    const ttl = Math.min(SHARED_CACHE_SECONDS, Math.max(0, Math.floor((expiresAt - now) / 1000)));
    const headers = {
      ...JSON_HEADERS,
      Vary: 'Accept-Encoding',
      'Cache-Control': status === 200 ? `public, max-age=0, s-maxage=${ttl}, must-revalidate` : 'no-store',
    };
    if (status === 200) {
      headers.ETag = 'W/' + tag;
      if (matchesTag(request.headers['if-none-match'], tag)) {
        response.writeHead(304, headers).end();
        return;
      }
    }

    const gzip = acceptsGzip(request.headers['accept-encoding']);
    const body = gzip ? published.gzip : published.identity;
    headers['Content-Length'] = body.length;
    if (gzip) headers['Content-Encoding'] = 'gzip';
    response.writeHead(status, headers).end(request.method === 'HEAD' ? undefined : body);
  });

  publish();
  server.once('close', () => clearTimeout(timer));
  return { server, publish };
}
