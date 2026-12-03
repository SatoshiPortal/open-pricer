const fetchButton = document.querySelector('#fetch-prices');
const statusLine = document.querySelector('#request-status');
const result = document.querySelector('#live-result code');
const curlCommand = document.querySelector('#curl-command');
const copyButton = document.querySelector('#copy-curl');
const endpoint = new URL('/v1/prices', window.location.origin);

curlCommand.textContent = `curl --compressed '${endpoint.href}'`;

fetchButton.addEventListener('click', async () => {
  fetchButton.disabled = true;
  statusLine.textContent = 'Fetching the latest snapshot…';
  try {
    const response = await fetch(endpoint, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(10_000) });
    const snapshot = await response.json();
    const entries = Object.entries(snapshot.rates);
    const preview = Object.fromEntries(['USD', 'CAD', 'EUR', 'JPY']
      .filter((code) => Object.hasOwn(snapshot.rates, code))
      .map((code) => [code, snapshot.rates[code]]));
    result.textContent = JSON.stringify({ ...snapshot, rates: preview }, null, 2);
    statusLine.textContent = `HTTP ${response.status} · Showing ${Object.keys(preview).length} of ${entries.length} currencies`;
  } catch {
    statusLine.textContent = 'The snapshot could not be loaded. Try again in a moment.';
    result.textContent = '';
  } finally {
    fetchButton.disabled = false;
  }
});

if (navigator.clipboard) {
  copyButton.hidden = false;
  copyButton.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(curlCommand.textContent);
      copyButton.textContent = 'Copied';
    } catch {
      copyButton.textContent = 'Select to copy';
    }
  });
}
