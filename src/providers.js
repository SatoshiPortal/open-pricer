import { FX_FRESH_MS, FX_MAX_AGE_MS, fxPublishedAt } from './freshness.js';

const TIMEOUT_MS = 8_000;
const CLOCK_SKEW_MS = 60_000;
const MAX_JSON_BYTES = 1024 * 1024;

export const isPositiveNumber = (value) => Number.isFinite(value) && value > 0;

function decimalPrice(value) {
  if (typeof value === 'number') return value;
  return typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : NaN;
}

async function requestJson(url, options) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS), ...options });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`HTTP ${response.status}`);
  }
  if (!response.body) throw new Error('Empty JSON response');

  // Fetch exposes decoded chunks, so the limit also covers compressed responses.
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_JSON_BYTES) {
        await reader.cancel();
        throw new Error('Upstream JSON exceeds 1 MiB');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  return { body: JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')), headers: response.headers };
}

async function getJson(url, options) {
  return (await requestJson(url, options)).body;
}

function tickerAsOf(headers, now) {
  const age = headers.get('age');
  const seconds = age !== null && /^\d+$/.test(age) ? Number(age) : 0;
  // Date and Age can describe the same cache residence time. Use the oldest bound once.
  const date = Date.parse(headers.get('date') ?? '');
  const modified = Date.parse(headers.get('last-modified') ?? '');
  return Math.min(now, Math.max(0, now - seconds * 1000),
    Number.isFinite(date) ? date : now, Number.isFinite(modified) ? modified : now);
}

function spotMidpoint(bid, ask, pair = 'BTC/USD') {
  if (!isPositiveNumber(bid) || !isPositiveNumber(ask) || bid > ask) {
    throw new Error(`Invalid ${pair} ticker`);
  }
  const midpoint = Number((bid + (ask - bid) / 2).toPrecision(15));
  if (!isPositiveNumber(midpoint)) throw new Error(`Invalid ${pair} midpoint`);
  return midpoint;
}

function parseForex(currencies, rates, now) {
  const codes = new Set(currencies
    .filter((row) => row?.type === 'currency' && typeof row.iso_code === 'string' &&
      row.iso_code !== 'BTC' && /^[A-Z]{3}$/.test(row.iso_code))
    .map((row) => row.iso_code));
  if (!codes.has('USD')) throw new Error('Invalid fiat currency catalog');

  const quotes = new Map();
  for (const row of rates) {
    if (row?.base !== 'USD' || typeof row.quote !== 'string' || !/^[A-Z]{3}$/.test(row.quote) || !isPositiveNumber(row.rate)) continue;
    const date = row.date;
    const publishedAt = fxPublishedAt(date, now);
    if (publishedAt === undefined) continue;
    const previous = quotes.get(row.quote);
    if (!previous || publishedAt >= previous.publishedAt) {
      quotes.set(row.quote, { rate: row.rate, date, publishedAt });
    }
  }
  if (![...quotes.keys()].some((code) => codes.has(code))) throw new Error('No usable USD-to-fiat rates');
  return { codes, quotes };
}

function parseCurrencyApi(body, now) {
  const date = body?.date;
  const publishedAt = fxPublishedAt(date, now);
  if (publishedAt === undefined || body?.usd?.usd !== 1) {
    throw new Error('Invalid Currency API USD snapshot');
  }

  const quotes = new Map();
  for (const [code, rate] of Object.entries(body.usd)) {
    if (code !== 'usd' && /^[a-z]{3}$/.test(code) && isPositiveNumber(rate)) {
      quotes.set(code.toUpperCase(), { rate, date, publishedAt });
    }
  }
  if (quotes.size === 0) throw new Error('No usable Currency API rates');
  return { quotes, publishedAt };
}

function parseBullRates(body, currencies, now) {
  if (body?.jsonrpc !== '2.0' || body.id !== 1 || body.error || !Array.isArray(body.result?.elements)) {
    throw new Error('Invalid Bull Bitcoin listRates response');
  }

  const quotes = new Map();
  const allowed = new Set(currencies);
  for (const row of body.result.elements) {
    const code = row?.priceCurrency;
    if (!allowed.has(code)) continue;
    const direct = row.fromCurrency === 'BTC' && row.toCurrency === code;
    const reversed = row.toCurrency === 'BTC' && row.fromCurrency === code;
    if (!direct && !reversed) continue;
    if (!Number.isSafeInteger(row.indexPrice) || row.indexPrice <= 0 ||
        !Number.isInteger(row.precision) || row.precision < 0 || row.precision > 15) continue;
    const asOf = typeof row.createdAt === 'string' ? Date.parse(row.createdAt) : NaN;
    if (!Number.isFinite(asOf) || asOf > now + CLOCK_SKEW_MS) continue;
    const previous = quotes.get(code);
    if (!previous || asOf > previous.asOf || (asOf === previous.asOf && direct)) {
      quotes.set(code, { price: row.indexPrice / 10 ** row.precision, asOf });
    }
  }
  return quotes;
}

export function createProviders(config, clock = Date.now) {
  const {
    krakenUrl, bitfinexUrl, frankfurterUrl, fxBackupUrls = [], bullPricerUrl, bullCurrencies,
    aquanowUrl, coinbaseExchangeUrl, coinbaseSpotUrl,
  } = config;
  const krakenTicker = new URL(krakenUrl);
  krakenTicker.searchParams.set('pair', 'XBTUSD');
  const catalog = new URL(`${frankfurterUrl}/currencies`);
  const forexRates = new URL(`${frankfurterUrl}/rates`);
  forexRates.searchParams.set('base', 'USD');
  const bullQuoteCodes = ['USD', ...bullCurrencies];

  return {
    async kraken() {
      const { body, headers } = await requestJson(krakenTicker);
      if (!Array.isArray(body?.error) || body.error.length !== 0) throw new Error('Invalid Kraken ticker response');
      const ticker = body.result?.XXBTZUSD;
      return { price: spotMidpoint(decimalPrice(ticker?.b?.[0]), decimalPrice(ticker?.a?.[0])), asOf: tickerAsOf(headers, clock()) };
    },
    ...(bitfinexUrl && {
      async bitfinex() {
        const { body: ticker, headers } = await requestJson(bitfinexUrl);
        if (!Array.isArray(ticker)) throw new Error('Invalid Bitfinex ticker response');
        return { price: spotMidpoint(ticker[0], ticker[2]), asOf: tickerAsOf(headers, clock()) };
      },
    }),
    ...(aquanowUrl && {
      async aquanow(currency) {
        const pair = `BTC-${currency}`;
        const url = new URL(aquanowUrl);
        url.searchParams.set('symbol', pair);
        const body = await getJson(url);
        const asOf = body?.lastUpdated;
        if (body?.symbol !== pair || !Number.isSafeInteger(asOf) || asOf <= 0 || asOf > clock() + CLOCK_SKEW_MS) {
          throw new Error(`Invalid Aquanow ${pair} quote`);
        }
        const { bestBid: bid, bestAsk: ask } = body;
        return { kind: 'midpoint', price: spotMidpoint(bid, ask, pair), bid, ask, asOf };
      },
    }),
    ...(coinbaseExchangeUrl && coinbaseSpotUrl && {
      async coinbase(currency) {
        const pair = `BTC-${currency}`;
        if (currency === 'CAD') {
          const { data } = await getJson(new URL(`${pair}/spot`, coinbaseSpotUrl));
          const price = decimalPrice(data?.amount);
          if (data?.base !== 'BTC' || data.currency !== currency || !isPositiveNumber(price)) {
            throw new Error(`Invalid Coinbase ${pair} spot price`);
          }
          return { kind: 'spot', price, asOf: clock() };
        }

        const ticker = await getJson(new URL(`${pair}/ticker`, coinbaseExchangeUrl));
        const bid = decimalPrice(ticker?.bid);
        const ask = decimalPrice(ticker?.ask);
        return { kind: 'midpoint', price: spotMidpoint(bid, ask, pair), bid, ask, asOf: clock() };
      },
    }),
    async forex() {
      const [currencies, rates] = await Promise.all([getJson(catalog), getJson(forexRates)]);
      if (!Array.isArray(currencies) || !Array.isArray(rates)) throw new Error('Invalid Frankfurter response');
      return parseForex(currencies, rates, clock());
    },
    ...(fxBackupUrls.length > 0 && {
      async forexBackup() {
        let lastError;
        let newest;
        for (const url of fxBackupUrls) {
          try {
            const body = await getJson(url);
            const now = clock();
            const snapshot = parseCurrencyApi(body, now);
            if (now - snapshot.publishedAt < FX_FRESH_MS) return snapshot.quotes;
            if (!newest || snapshot.publishedAt > newest.publishedAt) newest = snapshot;
          } catch (error) {
            lastError = error;
          }
        }
        if (newest && clock() - newest.publishedAt < FX_MAX_AGE_MS) return newest.quotes;
        throw newest ? new Error('Currency API rates have expired') : lastError;
      },
    }),
    ...(bullPricerUrl && {
      async bull() {
        const body = await getJson(bullPricerUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'listRates', params: {} }),
        });
        return parseBullRates(body, bullQuoteCodes, clock());
      },
    }),
  };
}
