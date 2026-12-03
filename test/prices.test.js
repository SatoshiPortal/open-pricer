import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { createPriceFeed } from '../src/feed.js';
import { createPriceServer } from '../src/http.js';
import { createMarketObservations } from '../src/observations.js';
import { createProviders } from '../src/providers.js';

const START = Date.parse('2026-12-01T12:00:00Z');
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve())));
  return `http://127.0.0.1:${server.address().port}`;
}

async function setup(t, bullCurrencies = [], backups = false, warn) {
  let now = START;
  const calls = [];
  const upstream = {
    headers: {},
    ticker: { error: [], result: { XXBTZUSD: { a: ['50002'], b: ['49998'] } } },
    bitfinex: [52000, 1, 52002, 1],
    catalog: [
      { iso_code: 'USD', type: 'currency' },
      { iso_code: 'CAD', type: 'currency' },
      { iso_code: 'JPY', type: 'currency' },
      { iso_code: 'XAU', type: 'metal' },
      { iso_code: 'ETH', type: 'crypto' },
    ],
    fx: [
      { base: 'USD', quote: 'CAD', rate: 1.4, date: '2026-12-01' },
      { base: 'USD', quote: 'JPY', rate: 150, date: '2026-12-01' },
      { base: 'USD', quote: 'XAU', rate: 0.001, date: '2026-12-01' },
      { base: 'USD', quote: 'ETH', rate: 0.002, date: '2026-12-01' },
    ],
    fxBackup: { date: '2026-12-01', usd: { usd: 1, cad: 1.45, jpy: 151, eth: 0.002, xau: 0.001 } },
    fxBackupMirror: { date: '2026-12-01', usd: { usd: 1, cad: 1.46, jpy: 152, eth: 0.002, xau: 0.001 } },
    bull: {
      jsonrpc: '2.0', id: 1, result: { elements: [
        { fromCurrency: 'USD', toCurrency: 'BTC', priceCurrency: 'USD', indexPrice: 5_100_123, precision: 2, price: 10, createdAt: new Date(START).toISOString() },
        { fromCurrency: 'BTC', toCurrency: 'CAD', priceCurrency: 'CAD', indexPrice: 6_900_350, precision: 2, price: 10, createdAt: new Date(START).toISOString() },
      ] },
    },
  };
  const routes = {
    '/ticker?pair=XBTUSD': 'ticker',
    '/bitfinex': 'bitfinex',
    '/v2/currencies': 'catalog',
    '/v2/rates?base=USD': 'fx',
    '/fx-backup': 'fxBackup',
    '/fx-backup-mirror': 'fxBackupMirror',
    '/pricer': 'bull',
  };
  const upstreamUrl = await listen(t, createServer(async (req, res) => {
    const name = routes[req.url];
    const body = name === 'bull' ? JSON.parse(await Array.fromAsync(req).then((parts) => Buffer.concat(parts).toString())) : undefined;
    calls.push({ method: req.method, url: req.url, body });
    const data = upstream[name];
    res.writeHead(data ? 200 : 503, {
      'Content-Type': 'application/json', Date: new Date(now).toUTCString(), ...upstream.headers[name],
    });
    res.end(JSON.stringify(data ?? { error: 'offline' }));
  }));
  const clock = () => now;
  const providers = createProviders({
    krakenUrl: `${upstreamUrl}/ticker`,
    bitfinexUrl: backups ? `${upstreamUrl}/bitfinex` : undefined,
    frankfurterUrl: `${upstreamUrl}/v2`,
    fxBackupUrls: backups ? [`${upstreamUrl}/fx-backup`, `${upstreamUrl}/fx-backup-mirror`] : [],
    bullPricerUrl: bullCurrencies.length || backups ? `${upstreamUrl}/pricer` : undefined,
    bullCurrencies,
  }, clock);
  const feed = createPriceFeed(providers, bullCurrencies, { clock, warn });
  const { server, publish } = createPriceServer(feed, clock);
  const pricesUrl = `${await listen(t, server)}/v1/prices`;
  async function refresh(...sources) {
    const results = await Promise.allSettled(sources.map((source) => feed[source]()));
    publish();
    const failed = results.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
  }
  return { pricesUrl, upstream, calls, refresh, snapshot: () => feed.snapshot().body, advance: (ms) => { now += ms; } };
}

test('one cached snapshot supplies all fiat prices and prefers Bull index rates for its pairs', async (t) => {
  const { pricesUrl, calls, refresh } = await setup(t, ['CAD', 'USD']);
  const startup = await fetch(pricesUrl);
  assert.equal(startup.status, 503);
  assert.equal(startup.headers.get('cache-control'), 'no-store');
  await startup.text();
  await refresh('refreshKraken', 'refreshForex', 'refreshBull');

  const response = await fetch(pricesUrl);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('access-control-allow-origin'), '*');
  const { base, coverage, rates } = await response.json();
  assert.equal(base, 'BTC');
  assert.equal(coverage, 'complete');
  assert.deepEqual(Object.keys(rates), ['CAD', 'JPY', 'USD']);
  const asOf = new Date(START).toISOString();
  assert.deepEqual(rates.CAD, {
    price: 69003.5, satsPerUnit: 100_000_000 / 69003.5, source: 'bullbitcoin', status: 'fresh', asOf,
    legs: [{ pair: 'BTC/CAD', rate: 69003.5, source: 'bullbitcoin', asOf }], exchangePair: true,
  });
  assert.equal(rates.USD.price, 51001.23);
  assert.equal(rates.USD.satsPerUnit, 100_000_000 / 51001.23);
  assert.deepEqual(rates.JPY, {
    price: 7_500_000, satsPerUnit: 100_000_000 / 7_500_000, source: 'kraken+frankfurter', status: 'fresh', asOf,
    legs: [
      { pair: 'BTC/USD', rate: 50_000, source: 'kraken', asOf },
      { pair: 'USD/JPY', rate: 150, source: 'frankfurter', date: '2026-12-01' },
    ],
    fxDate: '2026-12-01', exchangePair: false,
  });
  assert.deepEqual(calls.find((request) => request.url === '/pricer'), {
    url: '/pricer', method: 'POST', body: { jsonrpc: '2.0', id: 1, method: 'listRates', params: {} },
  });
  await fetch(pricesUrl).then((response) => response.json());
  assert.equal(calls.length, 4);
});

test('a missing Bull pair uses the public price when its cached quote ages out', async (t) => {
  const { pricesUrl, upstream, advance, refresh, snapshot } = await setup(t, ['CAD', 'EUR']);
  await refresh('refreshKraken', 'refreshForex', 'refreshBull');
  assert.deepEqual(snapshot().rates.EUR, { price: null, satsPerUnit: null, source: null, status: 'unavailable', asOf: null, legs: null, exchangePair: true });

  upstream.bull.result.elements = [];
  advance(2 * MINUTE);
  await refresh('refreshBull');
  assert.equal(snapshot().rates.CAD.status, 'stale');
  assert.equal(snapshot().rates.CAD.price, 69003.5);

  advance(13 * MINUTE);
  await refresh('refreshKraken');
  const { coverage, rates } = await fetch(pricesUrl).then((res) => res.json());
  assert.equal(coverage, 'partial');
  assert.equal(rates.CAD.price, 70_000);
  assert.equal(rates.CAD.source, 'kraken+frankfurter');
  assert.equal(rates.JPY.status, 'fresh');
  assert.equal(rates.USD.source, 'kraken');
});

test('configured wallet prices switch to public rates when Bull is unreachable and recover with it', async (t) => {
  const { pricesUrl, upstream, refresh, advance } = await setup(t, ['CAD', 'USD', 'USD_US'], true);
  const bull = upstream.bull;
  bull.result.elements.push({
    ...bull.result.elements[0], fromCurrency: 'USD_US', priceCurrency: 'USD_US',
  });
  upstream.bull = null;
  const getRates = async () => (await fetch(pricesUrl).then((response) => response.json())).rates;
  await assert.rejects(refresh('refreshKraken', 'refreshForex', 'refreshBitfinex', 'refreshBull'), /HTTP 503/);
  const startup = await getRates();
  assert.equal(startup.CAD.source, 'kraken+frankfurter');
  assert.equal(startup.CAD.exchangePair, true);
  assert.equal(startup.JPY.exchangePair, false);
  assert.equal(startup.CAD.price, 70_000);
  assert.deepEqual(startup.USD_US, startup.USD);

  upstream.bull = bull;
  await refresh('refreshBull');
  const restored = await getRates();
  assert.equal(restored.CAD.source, 'bullbitcoin');
  assert.equal(restored.CAD.price, 69003.5);
  assert.equal(restored.USD_US.source, 'bullbitcoin');
  assert.equal(restored.USD_US.price, 51001.23);

  upstream.bull = null;
  await assert.rejects(refresh('refreshBull'), /HTTP 503/);
  assert.equal((await getRates()).CAD.source, 'bullbitcoin');

  advance(2 * MINUTE);
  await refresh('refreshKraken', 'refreshBitfinex');
  const kraken = await getRates();
  assert.equal(kraken.CAD.source, 'kraken+frankfurter');
  assert.equal(kraken.USD_US.source, 'kraken');

  upstream.ticker = null;
  await assert.rejects(refresh('refreshKraken'), /HTTP 503/);
  const bitfinex = await getRates();
  assert.equal(bitfinex.CAD.source, 'bitfinex+frankfurter');
  assert.equal(bitfinex.CAD.exchangePair, true);
  assert.equal(bitfinex.CAD.price, 72_801.4);
  assert.equal(bitfinex.USD_US.source, 'bitfinex');
  assert.equal(bitfinex.USD_US.price, 52_001);
});

test('the standalone feed survives an FX outage and expires indicative prices by their FX date', async (t) => {
  const { pricesUrl, upstream, calls, advance, refresh, snapshot } = await setup(t);
  await refresh('refreshKraken', 'refreshForex');
  assert.equal(snapshot().rates.CAD.price, 70_000);
  assert.equal(snapshot().rates.USD.price, 50_000);

  upstream.ticker.result.XXBTZUSD = { a: ['60257.4'], b: ['60257.3'] };
  upstream.fx[1].rate = 159.79;
  await refresh('refreshKraken', 'refreshForex');
  assert.equal(snapshot().rates.USD.price, 60_257.35);
  assert.equal(snapshot().rates.JPY.price, 9_628_521.9565);

  upstream.fx = null;
  advance(4 * DAY);
  await assert.rejects(refresh('refreshForex'), /HTTP 503/);
  await refresh('refreshKraken');
  assert.equal(snapshot().rates.JPY.status, 'stale');

  advance(3 * DAY);
  await refresh('refreshKraken');
  assert.equal(snapshot().rates.JPY.price, null);
  assert.equal(snapshot().rates.USD.status, 'fresh');
  assert.equal(calls.some((request) => request.url === '/pricer'), false);

  advance(15 * MINUTE);
  const unavailable = await fetch(pricesUrl);
  assert.equal(unavailable.status, 503);
  assert.equal((await unavailable.json()).rates.USD.status, 'unavailable');
});

test('responses reuse the same snapshot across encodings and support cache revalidation', async (t) => {
  const { pricesUrl, advance, refresh } = await setup(t);
  await refresh('refreshKraken', 'refreshForex');

  const plain = await fetch(pricesUrl, { headers: { 'Accept-Encoding': 'gzip;q=0, identity' } });
  const plainBody = await plain.text();
  assert.equal(plain.headers.get('content-encoding'), null);
  assert.equal(plain.headers.get('content-length'), String(Buffer.byteLength(plainBody)));
  assert.equal(plain.headers.get('vary'), 'Accept-Encoding');
  assert.match(plain.headers.get('cache-control'), /public, max-age=0, s-maxage=15/);
  const etag = plain.headers.get('etag');
  assert.match(etag, /^W\/"/);

  advance(5000);
  await refresh('refreshForex');
  const gzip = await fetch(pricesUrl, { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(gzip.headers.get('content-encoding'), 'gzip');
  assert.equal(gzip.headers.get('etag'), etag);
  assert.ok(Number(gzip.headers.get('content-length')) < Buffer.byteLength(plainBody));
  assert.equal(await gzip.text(), plainBody);

  const head = await fetch(pricesUrl, { method: 'HEAD', headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(head.headers.get('content-length'), gzip.headers.get('content-length'));
  assert.equal(await head.text(), '');

  const unchanged = await fetch(pricesUrl, { headers: { 'If-None-Match': `"older", ${etag}` } });
  assert.equal(unchanged.status, 304);
  assert.equal(unchanged.headers.get('etag'), etag);
  assert.equal(await unchanged.text(), '');

  const brotli = await fetch(pricesUrl, { headers: { 'Accept-Encoding': 'br' } });
  assert.equal(brotli.headers.get('content-encoding'), null);
  assert.equal(await brotli.text(), plainBody);
});

test('a cached response expires by the next price-age transition even during a provider outage', async (t) => {
  const { pricesUrl, advance, refresh } = await setup(t);
  await refresh('refreshKraken', 'refreshForex');
  advance(2 * MINUTE - 2200);

  const fresh = await fetch(pricesUrl);
  const etag = fresh.headers.get('etag');
  assert.match(fresh.headers.get('cache-control'), /s-maxage=2\b/);
  assert.equal((await fresh.json()).rates.JPY.status, 'fresh');

  advance(2200);
  const stale = await fetch(pricesUrl, { headers: { 'If-None-Match': etag } });
  assert.equal(stale.status, 200);
  assert.notEqual(stale.headers.get('etag'), etag);
  assert.equal((await stale.json()).rates.JPY.status, 'stale');

  advance(13 * MINUTE);
  const offline = await fetch(pricesUrl, { headers: { 'If-None-Match': '*' } });
  assert.equal(offline.status, 503);
  assert.equal(offline.headers.get('cache-control'), 'no-store');
  assert.equal((await offline.json()).rates.JPY.price, null);
});

test('the BTC anchor fails over to Bull Bitcoin and Bitfinex, then returns to Kraken', async (t) => {
  const { pricesUrl, upstream, advance, refresh } = await setup(t, ['CAD'], true);
  await refresh('refreshKraken', 'refreshBull', 'refreshBitfinex', 'refreshForex', 'refreshForexBackup');
  const getRates = async () => (await fetch(pricesUrl).then((response) => response.json())).rates;
  assert.equal((await getRates()).JPY.source, 'kraken+frankfurter');

  const firstTicker = upstream.ticker;
  upstream.ticker = null;
  await assert.rejects(refresh('refreshKraken'), /HTTP 503/);
  const bull = await getRates();
  assert.equal(bull.USD.source, 'bullbitcoin');
  assert.equal(bull.USD.exchangePair, false);
  assert.equal(bull.USD.price, 51001.23);
  assert.equal(bull.JPY.source, 'bullbitcoin+frankfurter');
  assert.equal(bull.JPY.price, 7_650_184.5);

  upstream.bull.result.elements = upstream.bull.result.elements.filter((row) => row.priceCurrency !== 'USD');
  await refresh('refreshBull');
  const bitfinex = await getRates();
  assert.equal(bitfinex.USD.source, 'bitfinex');
  assert.equal(bitfinex.JPY.price, 7_800_150);
  assert.equal(bitfinex.JPY.source, 'bitfinex+frankfurter');
  assert.equal(bitfinex.CAD.source, 'bullbitcoin');
  assert.equal(bitfinex.CAD.price, 69003.5);

  upstream.ticker = firstTicker;
  await refresh('refreshKraken');
  assert.equal((await getRates()).USD.source, 'kraken');

  upstream.ticker = null;
  upstream.bitfinex = [53000, 1, 52000, 1];
  await assert.rejects(refresh('refreshKraken'), /HTTP 503/);
  await assert.rejects(refresh('refreshBitfinex'), /Invalid BTC\/USD ticker/);
  advance(2 * MINUTE);
  assert.equal((await getRates()).JPY.status, 'stale');
  advance(13 * MINUTE);
  assert.equal((await getRates()).JPY.status, 'unavailable');
});

test('FX failover is per currency and the primary resumes after recovery', async (t) => {
  const { pricesUrl, upstream, refresh } = await setup(t, [], true);
  const firstFx = upstream.fx;
  await refresh('refreshKraken', 'refreshForex', 'refreshForexBackup');
  const getRates = async () => (await fetch(pricesUrl).then((response) => response.json())).rates;

  upstream.fx = null;
  await assert.rejects(refresh('refreshForex'), /HTTP 503/);
  const backup = await getRates();
  assert.equal(backup.JPY.source, 'kraken+currency-api');
  assert.equal(backup.JPY.price, 7_550_000);
  assert.equal(backup.JPY.fxDate, '2026-12-01');
  assert.equal(backup.USD.source, 'kraken');

  upstream.fx = firstFx.filter((row) => row.quote !== 'JPY');
  await refresh('refreshForex');
  const partial = await getRates();
  assert.equal(partial.CAD.source, 'kraken+frankfurter');
  assert.equal(partial.JPY.source, 'kraken+currency-api');
  upstream.fx = firstFx;
  await refresh('refreshForex');
  assert.equal((await getRates()).JPY.source, 'kraken+frankfurter');
});

test('a first boot uses the backup BTC price and withholds FX without a baseline', async (t) => {
  const { calls, pricesUrl, upstream, refresh } = await setup(t, [], true);
  upstream.ticker = null;
  upstream.bull = null;
  upstream.catalog = null;
  upstream.fxBackup.date = '2026-12-31';
  await assert.rejects(refresh('refreshKraken', 'refreshBull', 'refreshForex'), /HTTP 503/);
  await refresh('refreshBitfinex', 'refreshForexBackup');

  const response = await fetch(pricesUrl);
  assert.equal(response.status, 200);
  const { rates, coverage } = await response.json();
  assert.equal(coverage, 'partial');
  assert.deepEqual(Object.keys(rates), ['USD']);
  assert.equal(rates.USD.source, 'bitfinex');
  assert.equal(rates.USD.price, 52_001);
  assert.ok(calls.some((request) => request.url === '/fx-backup-mirror'));
});

test('FX failover keeps validated rates and blocks known incompatible denominations', async (t) => {
  const { upstream, refresh, snapshot, advance } = await setup(t, [], true);
  for (const [iso, rate] of [['SYP', 122.09], ['KPW', 130]]) {
    upstream.catalog.push({ iso_code: iso, type: 'currency' });
    upstream.fx.push({ base: 'USD', quote: iso, rate, date: '2026-12-01' });
  }
  upstream.fxBackup.usd.syp = 13036;
  upstream.fxBackup.usd.kpw = 902;
  upstream.fxBackup.usd.jpy = 16000;

  await refresh('refreshKraken', 'refreshForexBackup');
  assert.deepEqual(Object.keys(snapshot().rates), ['USD']);

  await refresh('refreshForex');
  upstream.fx = null;
  await assert.rejects(refresh('refreshForex'), /HTTP 503/);
  const fallback = snapshot().rates;
  assert.equal(fallback.SYP.price, 6_104_500);
  assert.equal(fallback.SYP.source, 'kraken+frankfurter');
  assert.equal(fallback.KPW.price, 6_500_000);
  assert.equal(fallback.JPY.price, 7_500_000);
  assert.equal(fallback.CAD.source, 'kraken+currency-api');

  advance(7 * DAY);
  upstream.fxBackup.date = '2026-12-08';
  await refresh('refreshKraken', 'refreshForexBackup');
  assert.equal(snapshot().rates.SYP.status, 'unavailable');
  assert.equal(snapshot().rates.KPW.status, 'unavailable');
});

test('the backup FX collector checks its mirror when the first snapshot is expired', async (t) => {
  const { upstream, refresh, calls, snapshot } = await setup(t, [], true);
  await refresh('refreshForex');
  upstream.fx = null;
  await assert.rejects(refresh('refreshForex'), /HTTP 503/);
  upstream.fxBackup.date = '2026-11-20';
  await refresh('refreshKraken', 'refreshForexBackup');
  assert.ok(calls.some((request) => request.url === '/fx-backup-mirror'));
  assert.equal(snapshot().rates.JPY.price, 7_600_000);
  assert.equal(snapshot().rates.JPY.fxDate, '2026-12-01');
});

test('a shortened FX catalog keeps previously observed currencies visible', async (t) => {
  const { upstream, refresh, snapshot } = await setup(t);
  await refresh('refreshKraken', 'refreshForex');
  const initialCatalog = upstream.catalog;
  upstream.catalog = initialCatalog.filter(({ iso_code }) => iso_code !== 'JPY');
  await refresh('refreshForex');
  assert.equal(snapshot().coverage, 'partial');
  assert.equal(snapshot().rates.JPY.price, 7_500_000);
  upstream.catalog = initialCatalog;
  await refresh('refreshForex');
  assert.equal(snapshot().coverage, 'complete');
});

test('a currency removed from the FX catalog is dropped once its last rate expires', async (t) => {
  const { upstream, advance, refresh, snapshot } = await setup(t);
  await refresh('refreshKraken', 'refreshForex');
  upstream.catalog = upstream.catalog.filter(({ iso_code }) => iso_code !== 'JPY');
  upstream.fx = upstream.fx.filter(({ quote }) => quote !== 'JPY');
  advance(7 * DAY);
  for (const row of upstream.fx) row.date = '2026-12-08';
  await refresh('refreshKraken', 'refreshForex');
  const { coverage, rates } = snapshot();
  assert.equal(coverage, 'complete');
  assert.deepEqual(Object.keys(rates), ['CAD', 'USD']);
});

test('cached HTTP tickers do not reset the underlying quote age', async (t) => {
  const { upstream, refresh, snapshot } = await setup(t, [], true);
  upstream.headers.ticker = { Age: '900', 'Last-Modified': new Date(START - 15 * MINUTE).toUTCString() };
  await refresh('refreshKraken');
  assert.equal(snapshot().rates.USD.status, 'unavailable');
  await refresh('refreshBitfinex');
  assert.equal(snapshot().rates.USD.source, 'bitfinex');
  assert.equal(snapshot().rates.USD.status, 'fresh');
});

test('ticker values do not coerce booleans or arrays into prices', async (t) => {
  const { upstream, refresh, snapshot } = await setup(t, [], true);
  upstream.ticker.result.XXBTZUSD = { a: [true], b: [['1']] };
  await assert.rejects(refresh('refreshKraken'), /Invalid BTC\/USD ticker/);
  assert.equal(snapshot().rates.USD.satsPerUnit, null);
  await refresh('refreshBitfinex');
  assert.equal(snapshot().rates.USD.satsPerUnit, 100_000_000 / 52_001);
});

test('a BTC outlier is excluded when the other fresh feeds agree and logs ambiguous disagreement', async (t) => {
  const warnings = [];
  const { upstream, refresh, snapshot } = await setup(t, [], true, (message) => warnings.push(message));
  upstream.ticker.result.XXBTZUSD = { a: ['80002'], b: ['79998'] };
  await refresh('refreshKraken', 'refreshBitfinex');
  assert.equal(snapshot().rates.USD.price, 80_000);
  assert.match(warnings[0], /providers diverged/);
  assert.doesNotMatch(warnings[0], /excluded/);

  upstream.bull.result.elements[0].createdAt = new Date(START - 90_000).toISOString();
  await refresh('refreshBull');
  assert.equal(snapshot().rates.USD.source, 'kraken');
  assert.doesNotMatch(warnings.at(-1), /excluded/);

  upstream.bull.result.elements[0].createdAt = new Date(START).toISOString();
  await refresh('refreshBull');
  assert.equal(snapshot().rates.USD.price, 51001.23);
  assert.equal(snapshot().rates.USD.source, 'bullbitcoin');
  assert.match(warnings.at(-1), /excluded kraken/);
  upstream.bull = null;
  await assert.rejects(refresh('refreshBull'), /HTTP 503/);
  assert.equal(snapshot().rates.USD.source, 'bitfinex');

  upstream.ticker.result.XXBTZUSD = { a: ['52001'], b: ['51999'] };
  await refresh('refreshKraken');
  assert.equal(snapshot().rates.USD.source, 'kraken');
});

test('the provider HTTP client caps bytes after decompression', async (t) => {
  const body = gzipSync(JSON.stringify({ padding: 'x'.repeat(1024 * 1024) }));
  const url = await listen(t, createServer((request, response) => {
    response.writeHead(200, { 'Content-Encoding': 'gzip', 'Content-Length': body.length });
    response.end(body);
  }));
  const providers = createProviders({ krakenUrl: url, frankfurterUrl: url, bullCurrencies: [] });
  await assert.rejects(providers.kraken(), /Upstream JSON exceeds 1 MiB/);
});

test('Aquanow and Coinbase keep their last observations for each pair outside wallet prices', async (t) => {
  let now = START;
  const quotes = {
    '/aquanow?symbol=BTC-USD': { symbol: 'BTC-USD', bestBid: 50000, bestAsk: 50002, lastUpdated: START },
    '/aquanow?symbol=BTC-CAD': { symbol: 'BTC-CAD', bestBid: 70000, bestAsk: 70002, lastUpdated: START },
    '/aquanow?symbol=BTC-EUR': { symbol: 'BTC-EUR', bestBid: 45000, bestAsk: 45002, lastUpdated: START },
    '/exchange/BTC-USD/ticker': { bid: '51000', ask: '51002' },
    '/exchange/BTC-EUR/ticker': { bid: '46000', ask: '46002' },
    '/spot/BTC-CAD/spot': { data: { base: 'BTC', currency: 'CAD', amount: '71500.25' } },
  };
  const url = await listen(t, createServer((request, response) => {
    const quote = quotes[request.url];
    response.writeHead(quote ? 200 : 503, { 'Content-Type': 'application/json' });
    response.end(quote ? JSON.stringify(quote) : '{}');
  }));
  const providers = createProviders({
    krakenUrl: url, frankfurterUrl: url, bullCurrencies: [],
    aquanowUrl: `${url}/aquanow`, coinbaseExchangeUrl: `${url}/exchange/`, coinbaseSpotUrl: `${url}/spot/`,
  }, () => now);
  const observations = createMarketObservations(providers);
  const feed = createPriceFeed({ ...providers, kraken: async () => ({ price: 49000, asOf: START }) }, [], { clock: () => now });
  await feed.refreshKraken();
  const { server } = createPriceServer(feed, () => now);
  const pricesUrl = `${await listen(t, server)}/v1/prices`;
  const original = await fetch(pricesUrl);
  const etag = original.headers.get('etag');
  assert.equal((await original.json()).rates.USD.price, 49000);

  await Promise.all([observations.refresh('aquanow'), observations.refresh('coinbase')]);
  const observed = observations.snapshot();
  assert.deepEqual(Object.keys(observed.aquanow).sort(), ['BTC-CAD', 'BTC-EUR', 'BTC-USD']);
  assert.deepEqual(Object.keys(observed.coinbase).sort(), ['BTC-CAD', 'BTC-EUR', 'BTC-USD']);
  assert.deepEqual(observed.aquanow['BTC-CAD'], { kind: 'midpoint', price: 70001, bid: 70000, ask: 70002, asOf: START });
  assert.deepEqual(observed.coinbase['BTC-CAD'], { kind: 'spot', price: 71500.25, asOf: START });
  assert.deepEqual(observed.coinbase['BTC-EUR'], { kind: 'midpoint', price: 46001, bid: 46000, ask: 46002, asOf: START });

  now += MINUTE;
  quotes['/aquanow?symbol=BTC-USD'] = { symbol: 'BTC-USD', bestBid: 51000, bestAsk: 51002, lastUpdated: now };
  quotes['/aquanow?symbol=BTC-CAD'] = null;
  quotes['/aquanow?symbol=BTC-EUR'].lastUpdated = START - MINUTE;
  await assert.rejects(observations.refresh('aquanow'), /BTC-CAD HTTP 503/);
  const refreshed = observations.snapshot();
  assert.equal(refreshed.aquanow['BTC-USD'].price, 51001);
  assert.deepEqual(refreshed.aquanow['BTC-CAD'], observed.aquanow['BTC-CAD']);
  assert.deepEqual(refreshed.aquanow['BTC-EUR'], observed.aquanow['BTC-EUR']);
  assert.equal((await fetch(pricesUrl, { headers: { 'If-None-Match': etag } })).status, 304);
});

test('Bitso prices local fiat from its BTC/USDT and USDT/fiat midpoints', async (t) => {
  const created = new Date(START).toISOString().replace('Z', '+00:00');
  const books = {
    btc_usdt: { bid: '53354', ask: '53402' },
    usdt_ars: { bid: '1745.8', ask: '1745.81' },
    usdt_cop: { bid: '3509.3', ask: '3513.5' },
    usdt_mxn: { bid: '19.686', ask: '19.69' },
  };
  const url = await listen(t, createServer((request, response) => {
    const book = new URL(request.url, 'http://x').searchParams.get('book');
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ success: true, payload: { book, created_at: created, ...books[book] } }));
  }));
  const providers = createProviders({ krakenUrl: url, frankfurterUrl: url, bullCurrencies: [], bitsoUrl: `${url}/v3/ticker/` }, () => START);
  const quotes = await providers.bitso();
  assert.deepEqual(quotes.get('ARS'), {
    price: Number((53_378 * 1745.805).toPrecision(15)),
    asOf: START,
    legs: [{ pair: 'BTC/USDT', price: 53_378, asOf: START }, { pair: 'USDT/ARS', price: 1745.805, asOf: START }],
  });
  assert.equal(quotes.get('COP').price, Number((53_378 * 3511.4).toPrecision(15)));
  assert.equal(quotes.get('MXN').price, Number((53_378 * 19.688).toPrecision(15)));

  books.usdt_cop = { bid: '3513.5', ask: '3509.3' };
  await assert.rejects(providers.bitso(), /Invalid usdt_cop ticker/);
});

test('Ripio prices BRL and WazirX prices INR from their stablecoin midpoints', async (t) => {
  const ripio = [
    { pair: 'BTC_USDC', bid: 52563.71, ask: 52850.3, date: new Date(START - 130_000).toISOString(), is_frozen: false },
    { pair: 'USDC_BRL', bid: 5.649, ask: 5.663, date: new Date(START - 15_000).toISOString(), is_frozen: false },
  ];
  const wazirx = [
    { symbol: 'btcusdt', bidPrice: '52617.0', askPrice: '52942.0', at: START - 1_000 },
    { symbol: 'usdtinr', bidPrice: '102.35', askPrice: '103.6', at: START },
  ];
  const url = await listen(t, createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json', Date: new Date(START - 3_000).toUTCString() });
    response.end(JSON.stringify(request.url === '/ripio' ? { data: ripio, error_code: null, message: null } : wazirx));
  }));
  const providers = createProviders({
    krakenUrl: url, frankfurterUrl: url, bullCurrencies: [], ripioUrl: `${url}/ripio`, wazirxUrl: `${url}/wazirx`,
  }, () => START);

  assert.deepEqual(await providers.ripio(), new Map([['BRL', {
    price: Number((52_707.005 * 5.656).toPrecision(15)),
    asOf: START - 3_000,
    legs: [{ pair: 'BTC/USDC', price: 52_707.005, asOf: START - 3_000 }, { pair: 'USDC/BRL', price: 5.656, asOf: START - 3_000 }],
  }]]));
  assert.deepEqual(await providers.wazirx(), new Map([['INR', {
    price: Number((52_779.5 * 102.975).toPrecision(15)),
    asOf: START - 1_000,
    legs: [{ pair: 'BTC/USDT', price: 52_779.5, asOf: START - 1_000 }, { pair: 'USDT/INR', price: 102.975, asOf: START }],
  }]]));

  ripio[1].is_frozen = true;
  await assert.rejects(providers.ripio(), /Invalid Ripio USDC_BRL ticker/);
  wazirx.pop();
  await assert.rejects(providers.wazirx(), /Invalid WazirX usdtinr ticker/);
});
