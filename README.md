# BTC Exchange Rates

A standalone, MIT-licensed BTC/fiat reference price backend for wallet balances. One public request returns the latest snapshot for all supported fiat currencies. A single process fetches prices in the background and reuses a prebuilt JSON or gzip response across requests. It needs Node.js 22 or later and has no package dependencies or database.

## Run locally

```sh
npm start
curl http://127.0.0.1:8080/v1/prices
npm test
```

Open `http://127.0.0.1:8080/` for the API reference and an interactive request example.

Set `HOST` and `PORT` to change the bind address and port. The defaults are `127.0.0.1` and `8080`.

## Price sources and failover

- **BTC/USD** uses Kraken's bid/ask midpoint, then the Bull Bitcoin BTC/USD index, then Bitfinex's midpoint. The service polls all three once a minute. It accounts for cache age on spot tickers and logs a spread above 5% between fresh prices. It excludes a source more than 5% from both other fresh quotes when those two agree within 2% and all three timestamps are within one minute. An excluded source returns when another fresh quote within 60 seconds corroborates it within 2%. For ambiguous disagreement among eligible sources, the source order applies. `KRAKEN_URL` and `BITFINEX_URL` override the ticker URLs. `BULL_PRICER_URL` defaults to `https://api.bullbitcoin.com/public/price`. Set it to an empty string to disable Bull Bitcoin.
- **USD-to-fiat** uses [Frankfurter v2](https://frankfurter.dev/) first and the daily [Currency API](https://github.com/fawazahmed0/exchange-api) feed for a failed refresh or missing currency. Both are fetched hourly, with retries after one minute on errors. A stale or failed jsDelivr response triggers a check of the Cloudflare Pages mirror. `FRANKFURTER_URL` overrides the v2 API base URL. `FX_BACKUP_URL` overrides the Currency API USD snapshot URL.
- Failover prefers the first fresh source in order whose latest refresh supplied the quote. If all sources for a quote are missing, down, or stale, the service uses the newest unexpired cached value. BTC quotes become `stale` at two minutes and `unavailable` at 15 minutes. FX rates become `stale` at four days and `unavailable` at seven days, based on their published UTC date.
- A backup FX rate must be within 10% of a Frankfurter reference rate for that currency whose published date is under seven days old. Set `FX_STATE_FILE` to a writable local path to preserve primary rates and their dates across restarts. The LunaNode systemd unit enables this by default. On a first boot without a reference, direct quotes such as BTC/USD and configured Bull Bitcoin prices can be served. FX-derived quotes show `unavailable` until they have a trusted reference.
- A shortened primary catalog keeps previously loaded currencies visible and reports partial coverage. Currency coverage depends on the provider. For example, the secondary feed omits `CMD` (COMESA dollar).

[Kraken ticker documentation](https://docs.kraken.com/api-reference/market-data/get-ticker-information) · [Bitfinex ticker documentation](https://docs.bitfinex.com/reference/rest-public-ticker)

## Additional market observations

Aquanow and Coinbase are polled once a minute for BTC/USD, BTC/CAD, and BTC/EUR. The service keeps the latest valid observation for each provider and pair in memory. Internal code can read the collector's `snapshot()`. The wallet response continues to use the price sources listed above.

Aquanow uses the public best bid and ask and retains Aquanow's update time. Coinbase uses the Exchange bid and ask for USD and EUR and the Coinbase App spot price for CAD. Coinbase observations use the time they were fetched. Each observation identifies whether its price is a `midpoint` or `spot`. [Aquanow data fields](https://docs.aquanow.io/aquanow/data-objects-and-statuses/market-data-objects) · [Coinbase Exchange ticker](https://docs.cdp.coinbase.com/api-reference/exchange-api/rest-api/products/get-product-ticker) · [Coinbase App prices](https://docs.cdp.coinbase.com/coinbase-app/track-apis/prices#get-spot-price)

## Bull Bitcoin integration

```sh
BULL_PRICER_URL=https://api.bullbitcoin.com/public/price \
BULL_FIAT_CURRENCIES=ARS,AUD,CAD,COP,CRC,EUR,MXN,USD,USD_US \
npm start
```

Set `BULL_FIAT_CURRENCIES` to the BTC/fiat quote codes offered by the exchange instance you use. This list determines `exchangePair` even when API-Pricer is unavailable or disabled. One bulk request refreshes both the configured pairs and the BTC/USD backup. The LunaNode systemd unit sets the list shown above. Update the configuration when the exchange changes its supported pairs.

If the Bull Bitcoin request fails, or startup has yet to receive a result, configured wallet display pairs use Kraken BTC/USD, with Bitfinex as backup. Other fiat currencies use the existing FX feeds. `USD_US` uses the public USD price and keeps its own response key. The response identifies the source used. A cached Bull Bitcoin price is still usable within its existing age limit when there is no public price for that pair.

A successful `listRates` response restores each usable Bull Bitcoin price. A missing or stale pair can use public market data even when other Bull Bitcoin prices are healthy. A fresh cached Bull quote can cover a temporary omission, and a stale Bull quote can be used if the public feeds have no fresher price.

The service reads the bulk `listRates` response and uses `indexPrice` scaled by `precision`. Bull Bitcoin buy and sell quotes use their existing exchange APIs.

## `GET /v1/prices`

`rates` is keyed by quote currency. `price` is quote currency units per BTC. `satsPerUnit` is sats per one unit of that same currency and equals `100000000 / price`. For `USD`, these are dollars per BTC and sats per dollar. `satsPerUnit` can be fractional. For a wallet balance, multiply sats by `price / 100000000` or divide by `satsPerUnit`, then round for display.

```json
{
  "base": "BTC",
  "generatedAt": "2026-12-01T22:15:00.000Z",
  "coverage": "complete",
  "rates": {
    "CAD": { "price": 80000, "satsPerUnit": 1250, "source": "bullbitcoin", "status": "fresh", "asOf": "2026-12-01T22:14:36.452Z", "exchangePair": true },
    "JPY": { "price": 10000000, "satsPerUnit": 10, "source": "kraken+frankfurter", "status": "fresh", "asOf": "2026-12-01T22:14:59.000Z", "fxDate": "2026-12-01", "exchangePair": false },
    "USD": { "price": 62500, "satsPerUnit": 1600, "source": "bullbitcoin", "status": "fresh", "asOf": "2026-12-01T22:14:36.494Z", "exchangePair": true }
  }
}
```

- `source` identifies the provider used for the price. For an FX conversion, it shows both providers, such as `bullbitcoin+frankfurter` or `bitfinex+currency-api`. `asOf` is the Pricer timestamp for Bull Bitcoin and the estimated quote time from HTTP cache metadata or observation time for Kraken and Bitfinex. `fxDate` is the date of the USD-to-fiat rate.
- `exchangePair` is `true` for a configured Bull Bitcoin exchange pair and `false` for other currencies. It keeps its value when a price falls back to another source or becomes unavailable.
- An `unavailable` entry has `price`, `satsPerUnit`, and `asOf` set to `null`. `coverage` is `partial` while the fiat catalog is missing or shortened, or a known entry is unavailable. HTTP `503` means every known price is unavailable. The response has the same shape as a successful snapshot.

## HTTP caching

`generatedAt` is the snapshot creation time and only changes when the visible rates or coverage change. Clients can send the `ETag` back as `If-None-Match` to receive `304` when their snapshot is current. Clients that accept gzip receive the precompressed snapshot. `HEAD` returns headers for the same representation.

Successful responses can be reused by a shared cache for up to 15 seconds. The TTL drops before the next known freshness or availability transition. An HTTP `503` response uses `Cache-Control: no-store`.

For public traffic, a single origin can sit behind a CDN. Cache `GET /v1/prices`, collapse concurrent cache misses, honor `Vary: Accept-Encoding` and the origin TTL, and disable serving expired responses. The endpoint ignores query parameters, so leave them out of its cache key. Wallets can spread their initial poll across the polling interval and use jittered backoff after errors.

This first release serves latest prices. Historical series and backfills are a subsequent phase.

## LunaNode deployment

The `deploy/` directory contains a systemd unit and an Nginx configuration. Install Node.js 22 or newer at `/usr/bin/node`, and place `src/` and `public/` in `/opt/btc-exchange-rates`. Run the systemd unit as the `btc-exchange-rates` system user. It binds to loopback port `8080` and reads optional provider settings from `/etc/btc-exchange-rates.env`. The unit saves the Frankfurter reference data under `/var/lib/btc-exchange-rates`. The saved reference is tied to the configured Frankfurter URL and retains the original publication dates.

Set the VM’s public DNS name in `deploy/nginx.conf` and obtain its TLS certificate before enabling the site. The HTTP listener serves ACME challenges from `/var/www/letsencrypt` and redirects other requests to HTTPS. Configure the certificate renewer to reload Nginx after renewal. Include the file from Nginx’s `http` context, for example through `/etc/nginx/conf.d/`. Create `/var/cache/nginx/btc-exchange-rates` with write permission for the Nginx worker, then validate with `nginx -t`. Nginx limits public requests and connections per IP and caches `/v1/prices` using the origin’s freshness limit. `X-Cache-Status` reports the Nginx cache result. The origin stays on loopback.
