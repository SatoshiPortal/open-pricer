import { createPriceFeed } from './feed.js';
import { readPrimaryFx, writePrimaryFx } from './fx-state.js';
import { createPriceServer } from './http.js';
import { createMarketObservations } from './observations.js';
import { createProviders } from './providers.js';

// Bull Bitcoin publishes a new index about once a minute. Polling every 30 seconds keeps its
// quotes under the two-minute freshness limit between polls.
const PRICE_REFRESH_MS = 30_000;
const OBSERVATION_REFRESH_MS = 60_000;
const FX_REFRESH_MS = 60 * 60_000;
const RETRY_MS = 60_000;

function endpoint(name, value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be an HTTP or HTTPS URL`);
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new Error(`${name} must be an HTTP or HTTPS URL without credentials or a fragment`);
  }
  return url;
}

// An empty value disables the source.
function optionalEndpoint(env, name, fallback) {
  const value = env[name] ?? fallback;
  return value ? endpoint(name, value).href : undefined;
}

function readConfig(env) {
  const port = Number(env.PORT ?? 8080);
  if (!Number.isInteger(port) || port < 0 || port > 65_535 || env.PORT === '') {
    throw new Error('PORT must be an integer from 0 to 65535');
  }

  const bullPricerUrl = optionalEndpoint(env, 'BULL_PRICER_URL', 'https://api.bullbitcoin.com/public/price');
  const bitsoUrl = optionalEndpoint(env, 'BITSO_URL', 'https://api.bitso.com/v3/ticker/');
  const ripioUrl = optionalEndpoint(env, 'RIPIO_URL', 'https://api.ripiotrade.co/v4/public/tickers');
  const wazirxUrl = optionalEndpoint(env, 'WAZIRX_URL', 'https://api.wazirx.com/sapi/v1/tickers/24hr');
  const bullCurrencies = env.BULL_FIAT_CURRENCIES?.trim() ? env.BULL_FIAT_CURRENCIES.split(',').map((code) => code.trim().toUpperCase()) : [];
  if (bullCurrencies.some((code) => !/^[A-Z]{3}(?:_[A-Z]{2})?$/.test(code) || code === 'BTC')) {
    throw new Error('BULL_FIAT_CURRENCIES must be a comma-separated list of BTC/fiat quote currencies');
  }

  const krakenUrl = endpoint('KRAKEN_URL', env.KRAKEN_URL ?? 'https://api.kraken.com/0/public/Ticker').href;
  const bitfinexUrl = endpoint('BITFINEX_URL', env.BITFINEX_URL ?? 'https://api-pub.bitfinex.com/v2/ticker/tBTCUSD').href;
  const frankfurter = endpoint('FRANKFURTER_URL', env.FRANKFURTER_URL ?? 'https://api.frankfurter.dev/v2');
  if (frankfurter.search) throw new Error('FRANKFURTER_URL must be the v2 API base URL without a query');
  frankfurter.search = '';
  const frankfurterUrl = frankfurter.href.replace(/\/+$/, '');
  const fxBackupUrls = env.FX_BACKUP_URL ? [endpoint('FX_BACKUP_URL', env.FX_BACKUP_URL).href] : [
    'https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.min.json',
    'https://latest.currency-api.pages.dev/v1/currencies/usd.min.json',
  ];
  const aquanowUrl = 'https://market.aquanow.io/bestprice';
  const coinbaseExchangeUrl = 'https://api.exchange.coinbase.com/products/';
  const coinbaseSpotUrl = 'https://api.coinbase.com/v2/prices/';
  return {
    host: env.HOST || '127.0.0.1', port, krakenUrl, bitfinexUrl, frankfurterUrl, fxBackupUrls,
    bullPricerUrl, bullCurrencies, bitsoUrl, ripioUrl, wazirxUrl, aquanowUrl, coinbaseExchangeUrl, coinbaseSpotUrl,
    fxStateFile: env.FX_STATE_FILE?.trim(),
  };
}

function scheduleRefresh(source, refresh, interval, publish) {
  let timer;
  let stopped = false;

  async function run() {
    let delay = interval;
    try {
      await refresh();
    } catch (error) {
      console.warn(`${source} refresh failed: ${error.message}`);
      delay = Math.min(interval, RETRY_MS);
    } finally {
      if (!stopped) {
        publish?.();
        timer = setTimeout(run, delay);
      }
    }
  }

  void run();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

const config = readConfig(process.env);
const providers = createProviders(config);
const initialFx = config.fxStateFile && await readPrimaryFx(config.fxStateFile, config.frankfurterUrl).catch((error) => {
  console.warn(`FX state load failed: ${error.message}`);
});
const feed = createPriceFeed(providers, config.bullCurrencies, { initialFx });
const observations = createMarketObservations(providers);
const { server, publish } = createPriceServer(feed);

async function refreshPrimaryFx() {
  const snapshot = await feed.refreshForex();
  if (config.fxStateFile) {
    await writePrimaryFx(config.fxStateFile, config.frankfurterUrl, snapshot).catch((error) => {
      console.warn(`FX state save failed: ${error.message}`);
    });
  }
}

server.listen(config.port, config.host, () => {
  const refresherStops = [
    scheduleRefresh('Kraken', feed.refreshKraken, PRICE_REFRESH_MS, publish),
    scheduleRefresh('Bitfinex', feed.refreshBitfinex, PRICE_REFRESH_MS, publish),
    scheduleRefresh('Frankfurter', refreshPrimaryFx, FX_REFRESH_MS, publish),
    scheduleRefresh('Currency API', feed.refreshForexBackup, FX_REFRESH_MS, publish),
    scheduleRefresh('Aquanow', () => observations.refresh('aquanow'), OBSERVATION_REFRESH_MS),
    scheduleRefresh('Coinbase', () => observations.refresh('coinbase'), OBSERVATION_REFRESH_MS),
  ];
  const optional = { Bitso: feed.refreshBitso, Ripio: feed.refreshRipio, WazirX: feed.refreshWazirx, 'Bull Bitcoin': feed.refreshBull };
  for (const [source, refresh] of Object.entries(optional)) {
    if (refresh) refresherStops.push(scheduleRefresh(source, refresh, PRICE_REFRESH_MS, publish));
  }

  function shutdown() {
    refresherStops.forEach((stop) => stop());
    server.close();
  }

  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  console.log(`BTC exchange rates listening on ${config.host}:${server.address().port}`);
});
