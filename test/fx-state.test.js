import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createPriceFeed } from '../src/feed.js';
import { readPrimaryFx, writePrimaryFx } from '../src/fx-state.js';

const DAY = 86_400_000;
const START = Date.parse('2026-12-01T12:00:00Z');
const PROVIDER = 'https://example.test/v2';

async function statePath(t) {
  const directory = await mkdtemp(join(tmpdir(), 'btc-rates-state-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, file: join(directory, 'fx-primary.json') };
}

function quote(rate, date) {
  return { rate, date, publishedAt: Date.parse(date) };
}

test('a saved Frankfurter baseline validates backup quotes after a restart and expires on schedule', async (t) => {
  const { directory, file } = await statePath(t);
  assert.equal(await readPrimaryFx(file, PROVIDER, START), undefined);

  let now = START;
  const clock = () => now;
  const primary = new Map([['JPY', quote(160, '2026-12-01')], ['CAD', quote(1.4, '2026-12-01')]]);
  const backup = new Map([['JPY', quote(16000, '2026-12-02')], ['CAD', quote(1.41, '2026-12-02')]]);
  const providers = {
    kraken: async () => ({ price: 60_000, asOf: now }),
    forex: async () => ({ codes: new Set(['USD', ...primary.keys()]), quotes: primary }),
    forexBackup: async () => backup,
  };
  const healthy = createPriceFeed(providers, [], { clock });
  await writePrimaryFx(file, PROVIDER, await healthy.refreshForex());
  assert.deepEqual(await readdir(directory), ['fx-primary.json']);
  assert.equal((await stat(file)).mode & 0o777, 0o600);

  now += DAY;
  const initialFx = await readPrimaryFx(file, PROVIDER, now);
  const restarted = createPriceFeed({
    ...providers, forex: async () => { throw new Error('Frankfurter offline'); },
  }, [], { clock, initialFx });
  await Promise.all([restarted.refreshKraken(), restarted.refreshForexBackup()]);
  await assert.rejects(restarted.refreshForex(), /offline/);
  const first = restarted.snapshot();
  assert.equal(first.body.rates.CAD.price, 84_600);
  assert.equal(first.body.rates.CAD.source, 'kraken+currency-api');
  assert.equal(first.body.rates.JPY.price, 9_600_000);
  assert.equal(first.body.rates.JPY.fxDate, '2026-12-01');

  now = Date.parse('2026-12-08T00:00:00Z');
  backup.set('CAD', quote(1.41, '2026-12-08'));
  await Promise.all([restarted.refreshKraken(), restarted.refreshForexBackup()]);
  const expired = restarted.snapshot().body.rates;
  assert.equal(expired.CAD.status, 'unavailable');
  assert.equal(expired.JPY.satsPerUnit, null);
  assert.equal(expired.USD.price, 60_000);
});

test('a currency dropped from the catalog is also dropped from the saved state', async (t) => {
  const { file } = await statePath(t);
  let now = START;
  let catalog = new Map([['JPY', quote(160, '2026-12-01')], ['CAD', quote(1.4, '2026-12-01')]]);
  const feed = createPriceFeed({
    kraken: async () => ({ price: 60_000, asOf: now }),
    forex: async () => ({ codes: new Set(['USD', ...catalog.keys()]), quotes: catalog }),
  }, [], { clock: () => now });
  await feed.refreshForex();

  now = Date.parse('2026-12-08T12:00:00Z');
  catalog = new Map([['CAD', quote(1.4, '2026-12-08')]]);
  await writePrimaryFx(file, PROVIDER, await feed.refreshForex());
  const saved = await readPrimaryFx(file, PROVIDER, now);
  assert.deepEqual([...saved.codes].sort(), ['CAD', 'USD']);
  assert.deepEqual([...saved.quotes.keys()], ['CAD']);
  assert.equal(saved.catalogComplete, true);
});

test('a mismatched provider or malformed state cannot become an FX baseline', async (t) => {
  const { file } = await statePath(t);
  const state = { codes: new Set(['USD', 'JPY']), quotes: new Map([['JPY', quote(160, '2026-12-01')]]), catalogComplete: true };
  await writePrimaryFx(file, PROVIDER, state);
  await assert.rejects(readPrimaryFx(file, 'https://another.example/v2', START), /provider does not match/);

  state.quotes.set('JPY', quote(160, '2026-12-02'));
  await writePrimaryFx(file, PROVIDER, state);
  await assert.rejects(readPrimaryFx(file, PROVIDER, START), /Invalid quote/);

  await writeFile(file, '{truncated');
  await assert.rejects(readPrimaryFx(file, PROVIDER, START), SyntaxError);
});
