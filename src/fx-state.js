import { randomUUID } from 'node:crypto';
import { open, rename, unlink, writeFile } from 'node:fs/promises';
import { fxPublishedAt } from './freshness.js';
import { isPositiveNumber } from './providers.js';

const MAX_STATE_BYTES = 1024 * 1024;
const VERSION = 1;

export async function readPrimaryFx(file, provider, now = Date.now()) {
  let handle;
  try {
    handle = await open(file, 'r');
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }

  let state;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_STATE_BYTES) throw new Error('Invalid FX state file');
    state = JSON.parse(await handle.readFile('utf8'));
  } finally {
    await handle.close();
  }

  if (state?.version !== VERSION || state.provider !== provider || typeof state.catalogComplete !== 'boolean' ||
      !Array.isArray(state.codes) || !state.quotes || typeof state.quotes !== 'object' || Array.isArray(state.quotes)) {
    throw new Error('FX state format or provider does not match');
  }

  const codes = new Set(state.codes);
  if (!codes.has('USD') || [...codes].some((code) => typeof code !== 'string' || code === 'BTC' || !/^[A-Z]{3}$/.test(code))) {
    throw new Error('Invalid currency catalog in FX state');
  }
  const quotes = new Map();
  for (const [code, quote] of Object.entries(state.quotes)) {
    const publishedAt = fxPublishedAt(quote?.date, now);
    if (!codes.has(code) || publishedAt === undefined || !isPositiveNumber(quote.rate)) {
      throw new Error('Invalid quote in FX state');
    }
    quotes.set(code, { rate: quote.rate, date: quote.date, publishedAt });
  }
  return { codes, quotes, catalogComplete: state.catalogComplete };
}

export async function writePrimaryFx(file, provider, { codes, quotes, catalogComplete }) {
  const data = JSON.stringify({
    version: VERSION, provider, catalogComplete, codes: [...codes].sort(), quotes: Object.fromEntries(quotes),
  });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, data, { flag: 'wx', mode: 0o600, flush: true });
    await rename(temporary, file);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}
