import { isPositiveNumber } from './providers.js';
import { FX_FRESH_MS, FX_MAX_AGE_MS, PRICE_FRESH_MS, PRICE_MAX_AGE_MS } from './freshness.js';

const BTC_DIVERGENCE = 0.05;
const BTC_AGREEMENT = 0.02;
const BTC_COMPARISON_SKEW_MS = 60_000;
const FX_BACKUP_TOLERANCE = 0.10;
const SATS_PER_BTC = 100_000_000;

// Reference fiat catalog for starting up while Frankfurter is unavailable.
const BOOTSTRAP_FIAT_CODES = new Set((
  'AED AFN ALL AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BHD BIF ' +
  'BMD BND BOB BRL BSD BTN BWP BYN BZD CAD CDF CHF CLP CMD CNH ' +
  'CNY COP CRC CUP CVE CZK DJF DKK DOP DZD EGP ERN ETB EUR FJD ' +
  'FKP GBP GEL GGP GHS GIP GMD GNF GTQ GYD HKD HNL HTG HUF IDR ' +
  'ILS IMP INR IQD IRR ISK JEP JMD JOD JPY KES KGS KHR KMF KPW ' +
  'KRW KWD KYD KZT LAK LBP LKR LRD LSL LYD MAD MDL MGA MKD MMK ' +
  'MNT MOP MRU MUR MVR MWK MXN MYR MZN NAD NGN NIO NOK NPR NZD ' +
  'OMR PAB PEN PGK PHP PKR PLN PYG QAR RON RSD RUB RWF SAR SBD ' +
  'SCR SDG SEK SGD SHP SLE SOS SRD SSP STN SVC SYP SZL THB TJS ' +
  'TMT TND TOP TRY TTD TWD TZS UAH UGX USD UYU UZS VES VND VUV ' +
  'WST XAF XCD XCG XDR XOF XPF YER ZAR ZMW ZWG'
).split(' '));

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

function saveQuotes(state, quotes, timestamp) {
  state.current = quotes;
  for (const [code, quote] of quotes) {
    const previous = state.quotes.get(code);
    if (!previous || quote[timestamp] >= previous[timestamp]) state.quotes.set(code, quote);
  }
}

function spotCandidate(state) {
  return { quote: state.quote, source: state.source, healthy: state.healthy && state.latest === state.quote };
}

function currencyCandidate(state, code) {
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
  const fresh = candidates.filter(({ quote, healthy }) => healthy && quote && now - quote.asOf < PRICE_FRESH_MS);
  if (fresh.length < 2) return { fresh };
  const prices = fresh.map(({ quote }) => quote.price);
  const difference = spread(Math.min(...prices), Math.max(...prices));
  const times = fresh.map(({ quote }) => quote.asOf);
  const comparable = Math.max(...times) - Math.min(...times) <= BTC_COMPARISON_SKEW_MS;
  const diverged = !withinTolerance(difference, BTC_DIVERGENCE);
  if (!comparable || !diverged) return { fresh, diverged };

  const outlier = fresh.length === 3 ? fresh.find((candidate) => {
    const [a, b] = fresh.filter((other) => other !== candidate);
    return quotesAgree(a, b) &&
      !withinTolerance(spread(candidate.quote.price, a.quote.price), BTC_DIVERGENCE) &&
      !withinTolerance(spread(candidate.quote.price, b.quote.price), BTC_DIVERGENCE);
  }) : undefined;
  return { fresh, diverged, outlier };
}

function selectQuote(candidates, statusAt, timestamp, freshFor, retainFor) {
  let cached;
  for (const { quote, source, healthy } of candidates) {
    if (!quote) continue;
    const status = statusAt(quote[timestamp], freshFor, retainFor);
    if (status === 'unavailable') continue;

    const candidate = { quote, source, status };
    if (healthy && status === 'fresh') return candidate;
    if (!cached || quote[timestamp] > cached.quote[timestamp]) cached = candidate;
  }
  return cached;
}

function rate(price, source, status, asOf) {
  const satsPerUnit = SATS_PER_BTC / price;
  if (status === 'unavailable' || !isPositiveNumber(price) || !isPositiveNumber(satsPerUnit)) {
    return { price: null, satsPerUnit: null, source, status: 'unavailable', asOf: null };
  }
  return { price, satsPerUnit, source, status, asOf: new Date(asOf).toISOString() };
}

function marketRate(code, btc, fx) {
  const btcSource = btc?.source ?? 'kraken';
  if (code === 'USD') return rate(btc?.quote.price, btcSource, btc?.status ?? 'unavailable', btc?.quote.asOf);

  const source = btcSource + '+' + (fx?.source ?? 'frankfurter');
  const price = Number((btc?.quote.price * fx?.quote.rate).toPrecision(15));
  if (!btc || !fx || !isPositiveNumber(price)) {
    return { ...rate(null, source, 'unavailable'), fxDate: null };
  }
  const status = btc.status === 'stale' || fx.status === 'stale' ? 'stale' : 'fresh';
  const result = rate(price, source, status, btc.quote.asOf);
  return { ...result, fxDate: result.price === null ? null : fx.quote.date };
}

export function createPriceFeed(providers, bullCurrencies, { clock = Date.now, warn = console.warn, initialFx } = {}) {
  const bullCodes = new Set(bullCurrencies);
  const bull = { source: 'bullbitcoin', quotes: new Map() };
  const kraken = { source: 'kraken' };
  const bitfinex = { source: 'bitfinex' };
  const forex = {
    source: 'frankfurter',
    quotes: new Map(initialFx?.quotes),
    codes: initialFx?.codes && new Set(initialFx.codes),
    catalogComplete: initialFx?.catalogComplete,
  };
  const forexBackup = { source: 'currency-api', quotes: new Map(), raw: new Map() };
  let lastDivergence;
  let flaggedSource;

  function refreshSpot(state, load) {
    return refresh(state, load, (quote) => {
      state.latest = quote;
      if (!state.quote || quote.asOf >= state.quote.asOf) state.quote = quote;
    });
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

  return {
    refreshKraken: () => refreshSpot(kraken, providers.kraken),
    ...(providers.bitfinex && {
      refreshBitfinex: () => refreshSpot(bitfinex, providers.bitfinex),
    }),
    refreshForex: () => refresh(forex, providers.forex, ({ codes, quotes }) => {
      forex.codes = new Set([...(forex.codes ?? []), ...codes]);
      forex.catalogComplete = codes.size === forex.codes.size;
      saveQuotes(forex, new Map([...quotes].filter(([code]) => forex.codes.has(code))), 'publishedAt');
      validateBackup();
      return { codes: forex.codes, quotes: forex.quotes, catalogComplete: forex.catalogComplete };
    }),
    ...(providers.forexBackup && {
      refreshForexBackup: () => refresh(forexBackup, providers.forexBackup, (quotes) => {
        forexBackup.raw = quotes;
        validateBackup();
      }),
    }),
    ...(providers.bull && {
      refreshBull: () => refresh(bull, providers.bull, (quotes) => saveQuotes(bull, quotes, 'asOf')),
    }),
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

      const krakenCandidate = spotCandidate(kraken);
      const bitfinexCandidate = spotCandidate(bitfinex);
      const bullCandidate = currencyCandidate(bull, 'USD');
      const candidates = [krakenCandidate, bullCandidate, bitfinexCandidate];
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

      function eligible(candidate) {
        return candidate.quote && candidate.source !== flaggedSource;
      }

      const btc = selectQuote(
        candidates.filter(eligible),
        statusAt, 'asOf', PRICE_FRESH_MS, PRICE_MAX_AGE_MS,
      );
      const publicBtc = bullCodes.size > 0 ? selectQuote(
        [krakenCandidate, bitfinexCandidate].filter(eligible), statusAt, 'asOf', PRICE_FRESH_MS, PRICE_MAX_AGE_MS,
      ) : undefined;
      const bullUsdFlagged = bullCandidate.quote && !eligible(bullCandidate);

      function displayMarketRate(code, anchor) {
        if (code === 'USD' || code === 'USD_US') return marketRate('USD', anchor);

        const backup = currencyCandidate(forexBackup, code);
        const fxCandidates = [currencyCandidate(forex, code)];
        if (backup.quote && backupIsCompatible(code, backup.quote, now)) fxCandidates.push(backup);
        const fx = selectQuote(fxCandidates, statusAt, 'publishedAt', FX_FRESH_MS, FX_MAX_AGE_MS);
        return marketRate(code, anchor, fx);
      }

      function displayRate(code, exchangePair) {
        if (!exchangePair) return displayMarketRate(code, btc);
        const quote = bullUsdFlagged && (code === 'USD' || code === 'USD_US') ? undefined : bull.quotes.get(code);
        const status = statusAt(quote?.asOf, PRICE_FRESH_MS, PRICE_MAX_AGE_MS);
        if (bull.healthy && status === 'fresh') return rate(quote.price, 'bullbitcoin', status, quote.asOf);
        if (publicBtc) {
          const fallback = displayMarketRate(code, publicBtc);
          if (fallback.price !== null && (!bull.healthy || fallback.status === 'fresh' || status === 'unavailable')) {
            return fallback;
          }
        }
        return rate(quote?.price, 'bullbitcoin', status, quote?.asOf);
      }

      const fiatCodes = forex.codes ?? BOOTSTRAP_FIAT_CODES;
      const codes = [...new Set(['USD', ...bullCodes, ...fiatCodes])].sort();
      const rates = Object.fromEntries(codes.map((code) => {
        const exchangePair = bullCodes.has(code);
        return [code, { ...displayRate(code, exchangePair), exchangePair }];
      }));

      return {
        expiresAt,
        body: {
          base: 'BTC',
          generatedAt: new Date(now).toISOString(),
          coverage: forex.catalogComplete && Object.values(rates).every((quote) => quote.price !== null) ? 'complete' : 'partial',
          rates,
        },
      };
    },
  };
}
