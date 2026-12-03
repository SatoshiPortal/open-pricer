const CURRENCIES = ['USD', 'CAD', 'EUR'];

export function createMarketObservations(providers) {
  const latest = { aquanow: new Map(), coinbase: new Map() };

  return {
    async refresh(source) {
      const observations = latest[source];
      const results = await Promise.allSettled(CURRENCIES.map(async (currency) => {
        const quote = await providers[source](currency);
        const pair = `BTC-${currency}`;
        const previous = observations.get(pair);
        if (!previous || quote.asOf >= previous.asOf) observations.set(pair, Object.freeze(quote));
      }));
      const failures = results.flatMap((result, index) => result.status === 'rejected'
        ? [`BTC-${CURRENCIES[index]} ${result.reason.message}`] : []);
      if (failures.length) throw new Error(failures.join(', '));
    },
    snapshot() {
      return {
        aquanow: Object.fromEntries(latest.aquanow),
        coinbase: Object.fromEntries(latest.coinbase),
      };
    },
  };
}
