import { isPositiveNumber } from './providers.js';
import { FX_FRESH_MS, FX_MAX_AGE_MS, PRICE_FRESH_MS, PRICE_MAX_AGE_MS } from './freshness.js';

const BTC_DIVERGENCE = 0.05;
const BTC_AGREEMENT = 0.02;
const BTC_COMPARISON_SKEW_MS = 60_000;
const FX_BACKUP_TOLERANCE = 0.10;
const SATS_PER_BTC = 100_000_000;
const USD_CODES = new Set(['USD', 'USD_US']);
const UNAVAILABLE = { price: null, satsPerUnit: null, source: null, status: 'unavailable', asOf: null, legs: null };

async function refresh(state, load, save) {
  try {
    const result = save(await load());
    state.healthy = true;
    return result;
  } catch (error) {
    state.healthy = false;
    throw error;
  }
}

// Keeps the newest quote per currency and remembers which quotes the latest refresh supplied.
function saveQuotes(state, quotes, timestamp) {
  state.current = quotes;
  for (const [code, quote] of quotes) {
    const previous = state.quotes.get(code);
    if (!previous || quote[timestamp] >= previous[timestamp]) state.quotes.set(code, quote);
  }
}

function candidate(state, code) {
  const quote = state.quotes.get(code);
  return {
    quote,
    source: state.source,
    healthy: Boolean(state.healthy && quote && state.current.get(code) === quote),
  };
}

function spread(a, b) {
  return Math.abs(a - b) / Math.min(a, b);
}

function withinTolerance(change, limit) {
  return change <= limit + 2 * Number.EPSILON;
}

function quotesAgree(a, b) {
  return Math.abs(a.quote.asOf - b.quote.asOf) <= BTC_COMPARISON_SKEW_MS &&
    withinTolerance(spread(a.quote.price, b.quote.price), BTC_AGREEMENT);
}

function findSpotDivergence(candidates, now) {
  const fresh = candidates.filter(({ quote, healthy }) => healthy && now - quote.asOf < PRICE_FRESH_MS);
  if (fresh.length < 2) return { fresh };
  const prices = fresh.map(({ quote }) => quote.price);
  const times = fresh.map(({ quote }) => quote.asOf);
  const comparable = Math.max(...times) - Math.min(...times) <= BTC_COMPARISON_SKEW_MS;
  const diverged = !withinTolerance(spread(Math.min(...prices), Math.max(...prices)), BTC_DIVERGENCE);
  if (!comparable || !diverged || fresh.length < 3) return { fresh, diverged };

  const outlier = fresh.find((suspect) => {
    const [a, b] = fresh.filter((other) => other !== suspect);
    return quotesAgree(a, b) &&
      !withinTolerance(spread(suspect.quote.price, a.quote.price), BTC_DIVERGENCE) &&
      !withinTolerance(spread(suspect.quote.price, b.quote.price), BTC_DIVERGENCE);
  });
  return { fresh, diverged, outlier };
}

// Prefers a fresh quote that the source's latest refresh supplied, then the newest unexpired one.
function selectQuote(candidates, statusAt, timestamp, freshFor, retainFor) {
  let cached;
  for (const { quote, source, healthy } of candidates) {
    if (!quote) continue;
    const status = statusAt(quote[timestamp], freshFor, retainFor);
    if (status === 'unavailable') continue;

    const selected = { quote, source, status };
    if (healthy && status === 'fresh') return selected;
    if (!cached || quote[timestamp] > cached.quote[timestamp]) cached = selected;
  }
  return cached;
}

// A leg is one market rate the price multiplies in. A direct quote has a single leg.
function leg(pair, rate, source, asOf) {
  return { pair, rate, source, asOf: new Date(asOf).toISOString() };
}

function rate(price, source, status, asOf, legs) {
  const satsPerUnit = SATS_PER_BTC / price;
  if (status === 'unavailable' || !isPositiveNumber(price) || !isPositiveNumber(satsPerUnit)) return UNAVAILABLE;
  return { price, satsPerUnit, source, status, asOf: new Date(asOf).toISOString(), legs };
}

function marketRate(code, btc, fx) {
  if (!btc) return UNAVAILABLE;
  const btcUsd = leg('BTC/USD', btc.quote.price, btc.source, btc.quote.asOf);
  if (USD_CODES.has(code)) return rate(btc.quote.price, btc.source, btc.status, btc.quote.asOf, [btcUsd]);
  if (!fx) return UNAVAILABLE;

  const price = Number((btc.quote.price * fx.quote.rate).toPrecision(15));
  const status = btc.status === 'stale' || fx.status === 'stale' ? 'stale' : 'fresh';
  const usdFiat = { pair: `USD/${code}`, rate: fx.quote.rate, source: fx.source, date: fx.quote.date };
  const result = rate(price, `${btc.source}+${fx.source}`, status, btc.quote.asOf, [btcUsd, usdFiat]);
  return result.price === null ? result : { ...result, fxDate: fx.quote.date };
}

export function createPriceFeed(providers, bullCurrencies, { clock = Date.now, warn = console.warn, initialFx } = {}) {
  const bullCodes = new Set(bullCurrencies);
  const bull = { source: 'bullbitcoin', quotes: new Map() };
  const bitso = { source: 'bitso', quotes: new Map() };
  const ripio = { source: 'ripio', quotes: new Map() };
  const wazirx = { source: 'wazirx', quotes: new Map() };
  // Each local exchange prices its own currencies directly.
  const exchanges = [bitso, ripio, wazirx];
  const kraken = { source: 'kraken', quotes: new Map() };
  const bitfinex = { source: 'bitfinex', quotes: new Map() };
  const forex = {
    source: 'frankfurter',
    quotes: new Map(initialFx?.quotes),
    codes: new Set(initialFx?.codes),
    catalogComplete: initialFx?.catalogComplete ?? false,
  };
  const forexBackup = { source: 'currency-api', quotes: new Map(), raw: new Map() };
  let lastDivergence;
  let flaggedSource;

  function refreshSpot(state, load) {
    return refresh(state, load, (quote) => saveQuotes(state, new Map([['USD', quote]]), 'asOf'));
  }

  function refreshDirect(state, load) {
    return refresh(state, load, (quotes) => saveQuotes(state, quotes, 'asOf'));
  }

  function backupIsCompatible(code, quote, now) {
    const baseline = forex.quotes.get(code);
    return baseline && now < baseline.publishedAt + FX_MAX_AGE_MS &&
      withinTolerance(Math.abs(quote.rate - baseline.rate) / baseline.rate, FX_BACKUP_TOLERANCE);
  }

  function validateBackup() {
    const now = clock();
    const accepted = new Map([...forexBackup.raw].filter(([code, quote]) => backupIsCompatible(code, quote, now)));
    saveQuotes(forexBackup, accepted, 'publishedAt');
  }

  function saveForex({ codes, quotes }) {
    // A currency missing from a shortened catalog stays listed until its last rate expires.
    const now = clock();
    const retained = [...forex.codes].filter((code) =>
      !codes.has(code) && now < (forex.quotes.get(code)?.publishedAt ?? -Infinity) + FX_MAX_AGE_MS);
    forex.codes = new Set([...codes, ...retained]);
    forex.catalogComplete = retained.length === 0;
    for (const code of forex.quotes.keys()) {
      if (!forex.codes.has(code)) forex.quotes.delete(code);
    }
    saveQuotes(forex, new Map([...quotes].filter(([code]) => forex.codes.has(code))), 'publishedAt');
    validateBackup();
    return { codes: forex.codes, quotes: forex.quotes, catalogComplete: forex.catalogComplete };
  }

  return {
    refreshKraken: () => refreshSpot(kraken, providers.kraken),
    ...(providers.bitfinex && {
      refreshBitfinex: () => refreshSpot(bitfinex, providers.bitfinex),
    }),
    refreshForex: () => refresh(forex, providers.forex, saveForex),
    ...(providers.forexBackup && {
      refreshForexBackup: () => refresh(forexBackup, providers.forexBackup, (quotes) => {
        forexBackup.raw = quotes;
        validateBackup();
      }),
    }),
    ...(providers.bitso && { refreshBitso: () => refreshDirect(bitso, providers.bitso) }),
    ...(providers.ripio && { refreshRipio: () => refreshDirect(ripio, providers.ripio) }),
    ...(providers.wazirx && { refreshWazirx: () => refreshDirect(wazirx, providers.wazirx) }),
    ...(providers.bull && { refreshBull: () => refreshDirect(bull, providers.bull) }),
    snapshot() {
      const now = clock();
      let expiresAt = Infinity;

      function statusAt(asOf, freshFor, retainFor) {
        if (asOf === undefined || now >= asOf + retainFor) return 'unavailable';
        if (now >= asOf + freshFor) {
          expiresAt = Math.min(expiresAt, asOf + retainFor);
          return 'stale';
        }
        expiresAt = Math.min(expiresAt, asOf + freshFor);
        return 'fresh';
      }

      const krakenCandidate = candidate(kraken, 'USD');
      const bitfinexCandidate = candidate(bitfinex, 'USD');
      const candidates = [krakenCandidate, candidate(bull, 'USD'), bitfinexCandidate];
      const { fresh, diverged, outlier } = findSpotDivergence(candidates, now);
      if (outlier) {
        flaggedSource = outlier.source;
      } else if (flaggedSource) {
        const flagged = fresh.find(({ source }) => source === flaggedSource);
        if (flagged && fresh.some((other) => other !== flagged && quotesAgree(flagged, other))) {
          flaggedSource = undefined;
        }
      }
      const divergence = diverged
        ? `${fresh.map(({ source }) => source).join(',')}:${outlier?.source ?? ''}` : undefined;
      if (divergence && divergence !== lastDivergence) {
        const values = fresh.map(({ source, quote }) => `${source}=${quote.price}`).join(', ');
        warn(`BTC/USD providers diverged (${values})${outlier ? `; excluded ${outlier.source}` : ''}`);
      }
      lastDivergence = divergence;

      const selectBtc = (options) => selectQuote(options.filter(({ source }) => source !== flaggedSource),
        statusAt, 'asOf', PRICE_FRESH_MS, PRICE_MAX_AGE_MS);
      const btc = selectBtc(candidates);
      const publicBtc = selectBtc([krakenCandidate, bitfinexCandidate]);

      function fxRate(code) {
        const options = [candidate(forex, code)];
        const backup = candidate(forexBackup, code);
        if (backup.quote && backupIsCompatible(code, backup.quote, now)) options.push(backup);
        return selectQuote(options, statusAt, 'publishedAt', FX_FRESH_MS, FX_MAX_AGE_MS);
      }

      function directRate(state, code) {
        const quote = state.quotes.get(code);
        if (!quote) return UNAVAILABLE;
        const legs = (quote.legs ?? [{ pair: `BTC/${code}`, ...quote }])
          .map(({ pair, price, asOf }) => leg(pair, price, state.source, asOf));
        return rate(quote.price, state.source, statusAt(quote.asOf, PRICE_FRESH_MS, PRICE_MAX_AGE_MS), quote.asOf, legs);
      }

      // Uses a direct BTC/fiat price while it is fresh, then whichever of the two prices is newer.
      function prefer(direct, fallback) {
        if (direct.status === 'fresh' || fallback.price === null) return direct;
        if (direct.price === null) return fallback;
        return Date.parse(fallback.asOf) > Date.parse(direct.asOf) ? fallback : direct;
      }

      // Configured pairs prefer Bull Bitcoin. Public prices prefer the currency's local exchange, then BTC/USD × FX.
      function displayRate(code) {
        const exchangePair = bullCodes.has(code);
        let market = marketRate(code, exchangePair ? publicBtc : btc, USD_CODES.has(code) ? undefined : fxRate(code));
        const exchange = exchanges.find((state) => state.quotes.has(code));
        if (exchange) market = prefer(directRate(exchange, code), market);
        if (!exchangePair) return market;
        const bullUsdExcluded = flaggedSource === 'bullbitcoin' && USD_CODES.has(code);
        return prefer(bullUsdExcluded ? UNAVAILABLE : directRate(bull, code), market);
      }

      const codes = [...new Set(['USD', ...bullCodes, ...forex.codes, ...exchanges.flatMap((state) => [...state.quotes.keys()])])].sort();
      const rates = Object.fromEntries(codes.map((code) => [code, { ...displayRate(code), exchangePair: bullCodes.has(code) }]));

      return {
        expiresAt,
        body: {
          base: 'BTC',
          generatedAt: new Date(now).toISOString(),
          coverage: forex.catalogComplete && Object.values(rates).every(({ price }) => price !== null) ? 'complete' : 'partial',
          rates,
        },
      };
    },
  };
}
