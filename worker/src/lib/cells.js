// More than one database: each "cell" is the same app with its own database, for its own group of businesses.
// Meta sends every message to one address (this Worker). Messages for a number this cell doesn't have are passed on,
// untouched and still signed, to the other cells (service bindings named CELL_2, CELL_3… in wrangler.jsonc).
// A cell that gets a passed-on message never passes it on again. See SCALING.md.
export const FORWARDED = 'x-cell-forwarded';

export const otherCells = (env) => Object.keys(env).filter((k) => /^CELL_\w+$/.test(k) && typeof env[k]?.fetch === 'function').sort();

/**
 * Passes a webhook on to every other cell; each one takes only its own numbers. Throws when one of them could not
 * store it (the caller then answers 500 and Meta sends it again; messages already stored are recognised and skipped).
 */
export async function forwardWebhook(env, raw, signature) {
  const cells = otherCells(env);
  await Promise.all(cells.map(async (name) => {
    const res = await env[name].fetch('https://cell.internal/webhook', { method: 'POST', body: raw, headers: { 'Content-Type': 'application/json', 'x-hub-signature-256': signature || '', [FORWARDED]: '1' } });
    if (!res.ok) throw new Error(`${name} answered ${res.status}`);
  }));
  return cells.length;
}
