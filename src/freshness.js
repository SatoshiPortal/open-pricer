const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

export const PRICE_FRESH_MS = 2 * MINUTE;
export const PRICE_MAX_AGE_MS = 15 * MINUTE;
export const FX_FRESH_MS = 4 * DAY;
export const FX_MAX_AGE_MS = 7 * DAY;

export function fxPublishedAt(date, now) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return undefined;
  const publishedAt = Date.parse(date);
  if (!Number.isFinite(publishedAt) || publishedAt > now ||
      new Date(publishedAt).toISOString().slice(0, 10) !== date) return undefined;
  return publishedAt;
}
