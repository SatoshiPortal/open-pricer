import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';

const SHARED_CACHE_SECONDS = 15;
const CACHE_HEADERS = Array.from({ length: SHARED_CACHE_SECONDS + 1 }, (_, seconds) =>
  ['public', 'max-age=0', 's-maxage=' + seconds, 'must-revalidate'].join(', '));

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

function preferredEncoding(header) {
  if (!header) return 'identity';
  if (header === 'gzip') return 'gzip';

  const weights = new Map();
  for (const entry of header.toLowerCase().split(',')) {
    const [coding, q] = entry.trim().split(/\s*;\s*/, 2);
    if (!['gzip', 'identity', '*'].includes(coding)) continue;
    const quality = /^q=([01](?:\.\d{0,3})?)$/.exec(q)?.[1];
    const weight = q === undefined ? 1 : Number(quality ?? 0);
    weights.set(coding, weight <= 1 ? weight : 0);
  }

  const wildcard = weights.get('*');
  const gzip = weights.get('gzip') ?? wildcard ?? 0;
  const identity = weights.get('identity') ?? (wildcard === 0 ? 0 : 1);
  if (gzip > 0 && gzip >= identity) return 'gzip';
  return identity > 0 ? 'identity' : null;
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
    if (request.url !== '/v1/prices' && !request.url.startsWith('/v1/prices?')) {
      const asset = docsAssets.get(request.url.split('?')[0]);
      if (!asset) {
        writeError(response, 404, 'Not found');
      } else if (request.method !== 'GET' && request.method !== 'HEAD') {
        writeError(response, 405, 'Method not allowed', { Allow: 'GET, HEAD' });
      } else {
        response.writeHead(200, asset.headers).end(request.method === 'HEAD' ? undefined : asset.body);
      }
      return;
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      writeError(response, 405, 'Method not allowed', { Allow: 'GET, HEAD' });
      return;
    }

    const encoding = preferredEncoding(request.headers['accept-encoding']);
    if (!encoding) {
      writeError(response, 406, 'Supported encodings are gzip and identity', { Vary: 'Accept-Encoding' });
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
      'Cache-Control': status === 200 ? CACHE_HEADERS[ttl] : 'no-store',
    };
    if (status === 200) {
      headers.ETag = 'W/' + tag;
      if (matchesTag(request.headers['if-none-match'], tag)) {
        response.writeHead(304, headers).end();
        return;
      }
    }

    const body = published[encoding];
    headers['Content-Length'] = body.length;
    if (encoding === 'gzip') headers['Content-Encoding'] = 'gzip';
    response.writeHead(status, headers).end(request.method === 'HEAD' ? undefined : body);
  });

  publish();
  server.once('close', () => clearTimeout(timer));
  return { server, publish };
}
