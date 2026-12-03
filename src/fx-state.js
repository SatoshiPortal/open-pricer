import { randomUUID } from 'node:crypto';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { fxPublishedAt } from './freshness.js';
import { isPositiveNumber } from './providers.js';

const VERSION = 1;

export async function readPrimaryFx(file, provider, now = Date.now()) {
  let state;
  try {
    state = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
  if (state?.version !== VERSION || state.provider !== provider || !Array.isArray(state.codes)) {
    throw new Error('FX state format or provider does not match');
  }

  const codes = new Set(state.codes);
  if (!codes.has('USD') || [...codes].some((code) => !/^[A-Z]{3}$/.test(code))) {
    throw new Error('Invalid currency catalog in FX state');
  }
  const quotes = new Map();
  for (const [code, quote] of Object.entries(state.quotes ?? {})) {
    const publishedAt = fxPublishedAt(quote?.date, now);
    if (!codes.has(code) || publishedAt === undefined || !isPositiveNumber(quote.rate)) {
      throw new Error('Invalid quote in FX state');
    }
    quotes.set(code, { rate: quote.rate, date: quote.date, publishedAt });
  }
  return { codes, quotes, catalogComplete: state.catalogComplete === true };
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
