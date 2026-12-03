import assert from 'node:assert/strict';
import test from 'node:test';
import { createPriceFeed } from '../src/feed.js';

const START = Date.parse('2026-12-01T12:00:00Z');
const SATS_PER_BTC = 100_000_000;
const BOARD = { USD: 60_100, USD_US: 60_100, CAD: 85_250, EUR: 55_450 };
const PRIMARY_FX = { CAD: 1.4, EUR: 0.92, JPY: 160 };
const BACKUP_FX = { CAD: 1.41, EUR: 0.93, JPY: 161 };
const SOURCES = ['refreshKraken', 'refreshBull', 'refreshBitfinex', 'refreshForex', 'refreshForexBackup'];

function fxQuotes(rates, timestamp = START) {
  const date = new Date(timestamp).toISOString().slice(0, 10);
  return new Map(Object.entries(rates).map(([code, rate]) => [code, {
    rate, date, publishedAt: Date.parse(date),
  }]));
}

function market({ configured = [], primary = PRIMARY_FX, backup = BACKUP_FX, krakenPrice = 60_000, initialFx } = {}) {
  let now = START;
  const bull = { ...BOARD };
  const available = Object.fromEntries(SOURCES.map((source) => [source, true]));
  const prices = { kraken: krakenPrice, bitfinex: 60_200 };
  const warnings = [];
  function load(source, value) {
    if (!available[source]) throw new Error(`${source} offline`);
    return value;
  }
  const feed = createPriceFeed({
    kraken: async () => load('refreshKraken', { price: prices.kraken, asOf: now }),
    bitfinex: async () => load('refreshBitfinex', { price: prices.bitfinex, asOf: now }),
    bull: async () => load('refreshBull', new Map(Object.entries(bull).map(([code, price]) => [code, { price, asOf: now }]))),
    forex: async () => load('refreshForex', { codes: new Set(['USD', ...Object.keys(primary)]), quotes: fxQuotes(primary) }),
    forexBackup: async () => load('refreshForexBackup', fxQuotes(backup)),
  }, configured, { clock: () => now, warn: (message) => warnings.push(message), initialFx });
  return {
    feed, available, prices, bull, warnings,
    advance(ms) { now += ms; },
  };
}

function close(actual, expected) {
  assert.ok(Math.abs(actual / expected - 1) < 2e-14, `${actual} differs from ${expected}`);
}

function assertQuote(quote, expected, source) {
  if (expected === null) {
    if (quote) {
      assert.equal(quote.price, null);
      assert.equal(quote.satsPerUnit, null);
      assert.equal(quote.status, 'unavailable');
    }
    return;
  }
  assert.equal(quote.source, source);
  assert.equal(quote.status, 'fresh');
  close(quote.price, expected);
  close(quote.satsPerUnit * quote.price, SATS_PER_BTC);
}

test('128 first-boot and restart combinations conserve valuation units across provider outages', async () => {
  const saved = { codes: new Set(['USD', ...Object.keys(PRIMARY_FX)]), quotes: fxQuotes(PRIMARY_FX), catalogComplete: true };
  const scenarios = [undefined, saved].flatMap((initialFx) => [[], Object.keys(BOARD)].map((configured) => ({ initialFx, configured })));
  for (const { configured, initialFx } of scenarios) {
    for (let mask = 0; mask < 2 ** SOURCES.length; mask++) {
      const { feed, available } = market({ configured, initialFx });
      SOURCES.forEach((source, index) => { available[source] = Boolean(mask & (1 << index)); });
      await Promise.allSettled(SOURCES.map((source) => feed[source]()));
      const { rates } = feed.snapshot().body;

      const spot = available.refreshKraken ? { price: 60_000, source: 'kraken' }
        : available.refreshBitfinex ? { price: 60_200, source: 'bitfinex' } : null;
      const bull = available.refreshBull ? { price: BOARD.USD, source: 'bullbitcoin' } : null;
      const anchor = available.refreshKraken ? spot : bull ?? spot;
      const useBackup = !available.refreshForex && initialFx && available.refreshForexBackup;
      const fx = useBackup ? BACKUP_FX : available.refreshForex || initialFx ? PRIMARY_FX : null;
      const fxSource = useBackup ? 'currency-api' : 'frankfurter';

      if (configured.length) {
        for (const code of ['USD', 'USD_US']) {
          assert.ok(Object.hasOwn(rates, code));
          const expected = bull ?? spot;
          assertQuote(rates[code], expected?.price ?? null, expected?.source);
        }
        for (const code of ['CAD', 'EUR']) {
          assert.ok(Object.hasOwn(rates, code));
          const expected = bull ? BOARD[code] : spot && fx ? spot.price * fx[code] : null;
          assertQuote(rates[code], expected, bull ? 'bullbitcoin' : `${spot?.source}+${fxSource}`);
        }
      } else {
        assert.ok(Object.hasOwn(rates, 'USD'));
        assertQuote(rates.USD, anchor?.price ?? null, anchor?.source);
      }
      if (fx) assert.ok(Object.hasOwn(rates, 'JPY'));
      assertQuote(rates.JPY, anchor && fx ? anchor.price * fx.JPY : null, `${anchor?.source}+${fxSource}`);
    }
  }
});

function decimal(numerator, scale) {
  const digits = numerator.toString().padStart(scale + 1, '0');
  return Number(`${digits.slice(0, -scale)}.${digits.slice(-scale)}`);
}

test('3,072 fiat quotes and wallet amounts match an independent integer-arithmetic model', async () => {
  let seed = 0x20261202;
  function uniform(min, max) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return BigInt(min + Math.floor(seed / 2 ** 32 * (max - min + 1)));
  }

  for (let sample = 0; sample < 768; sample++) {
    const cents = uniform(100_000, 100_000_000);
    const millionths = {
      EUR: uniform(300_000, 2_000_000),
      JPY: uniform(25_000_000, 300_000_000),
      VND: uniform(5_000_000_000, 40_000_000_000),
    };
    const primary = Object.fromEntries(Object.entries(millionths).map(([code, value]) => [code, decimal(value, 6)]));
    const { feed } = market({ primary, krakenPrice: decimal(cents, 2) });
    await Promise.all([feed.refreshKraken(), feed.refreshForex()]);
    const { rates } = feed.snapshot().body;

    for (const [code, fx] of Object.entries({ USD: 1_000_000n, ...millionths })) {
      const rate = rates[code];
      close(rate.price, decimal(cents * fx, 8));
      close(rate.price * rate.satsPerUnit, SATS_PER_BTC);
      for (const sats of [1n, 1_000_000n, 100_000_000n, 25_000_000_000n]) {
        const expected = decimal(sats * cents * fx, 16);
        close(Number(sats) / rate.satsPerUnit, expected);
        close(Number(sats) / SATS_PER_BTC * rate.price, expected);
      }
    }
  }
});

test('a genuine market shock reaches wallet valuations when a second venue confirms it', async () => {
  const { advance, prices, bull, feed, warnings } = market({ configured: ['USD', 'USD_US'] });
  await Promise.all(SOURCES.map((source) => feed[source]()));
  advance(30_000);
  prices.kraken = 66_000;
  await feed.refreshKraken();
  assertQuote(feed.snapshot().body.rates.JPY, 60_100 * 160, 'bullbitcoin+frankfurter');
  assert.match(warnings.at(-1), /excluded kraken/);

  advance(10_000);
  prices.bitfinex = 66_010;
  await feed.refreshBitfinex();
  const marketRates = feed.snapshot().body.rates;
  assertQuote(marketRates.USD, 66_000, 'kraken');
  assert.deepEqual(marketRates.USD_US, marketRates.USD);
  assertQuote(marketRates.JPY, 66_000 * 160, 'kraken+frankfurter');
  assert.match(warnings.at(-1), /excluded bullbitcoin/);

  advance(10_000);
  bull.USD = bull.USD_US = 66_015;
  await feed.refreshBull();
  assertQuote(feed.snapshot().body.rates.USD, 66_015, 'bullbitcoin');
});

test('a previously identified BTC outlier needs fresh corroboration to reenter the feed', async () => {
  const { feed, prices, available, advance } = market({ krakenPrice: 80_000 });
  await Promise.all(SOURCES.map((source) => feed[source]()));
  assertQuote(feed.snapshot().body.rates.USD, 60_100, 'bullbitcoin');

  available.refreshBull = false;
  await assert.rejects(feed.refreshBull());
  prices.kraken = 79_999;
  await feed.refreshKraken();
  assertQuote(feed.snapshot().body.rates.USD, 60_200, 'bitfinex');

  available.refreshBitfinex = false;
  await assert.rejects(feed.refreshBitfinex());
  advance(15 * 60_000);
  await feed.refreshKraken();
  assertQuote(feed.snapshot().body.rates.USD, null);

  available.refreshBitfinex = true;
  prices.kraken = 60_201;
  await Promise.all([feed.refreshKraken(), feed.refreshBitfinex()]);
  assertQuote(feed.snapshot().body.rates.USD, 60_201, 'kraken');
});

test('exact 5% divergence and 10% FX limits do not flip due to binary rounding', async () => {
  const { feed, available, warnings, prices } = market({ primary: { CAD: 1.4 }, backup: { CAD: 1.54 }, krakenPrice: 63_000 });
  prices.bitfinex = 60_000;
  await Promise.all(SOURCES.map((source) => feed[source]()));
  assert.equal(feed.snapshot().body.rates.USD.source, 'kraken');
  assert.deepEqual(warnings, []);

  available.refreshForex = false;
  await assert.rejects(feed.refreshForex());
  assertQuote(feed.snapshot().body.rates.CAD, 63_000 * 1.54, 'kraken+currency-api');
});

test('an unrepresentable reciprocal yields an unavailable quote in both directions', async () => {
  const { feed } = market({ primary: { EUR: Number.MIN_VALUE }, krakenPrice: 60_000 });
  await Promise.all([feed.refreshKraken(), feed.refreshForex()]);
  assertQuote(feed.snapshot().body.rates.EUR, null);
  assert.equal(feed.snapshot().body.rates.EUR.fxDate, null);
});
