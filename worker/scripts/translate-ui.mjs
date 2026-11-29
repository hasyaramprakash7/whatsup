// Makes src/lib/i18n/translations.js: the bot's fixed texts (texts.js) in every language of languages.js.
//   1. npx wrangler dev --config scripts/translator/wrangler.jsonc --port 8799
//   2. npm run translate:ui            (or: node scripts/translate-ui.mjs --only hi,ta --url http://127.0.0.1:8799)
// Texts in manual.js (checked by a person) always win. A translation too long for a WhatsApp button, or one that
// lost a {placeholder} / emoji, is left out — the bot uses the English there — and is listed at the end.
import { writeFileSync } from 'node:fs';
import { LANGUAGES } from '../src/lib/i18n/languages.js';
import { EN, LIMITS, SHORT, SAME_PATTERN } from '../src/lib/i18n/texts.js';
import { MANUAL } from '../src/lib/i18n/manual.js';
import { translateTexts } from '../src/lib/i18n/translate.js';

const arg = (name, def) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : def; };
const URL_ = arg('url', 'http://127.0.0.1:8799');
const only = arg('only', '')?.split(',').filter(Boolean);
const OUT = new URL('../src/lib/i18n/translations.js', import.meta.url);

const run = async (model, input) => {
  const r = await fetch(URL_, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model, input }) });
  const j = await r.json();
  if (!r.ok || j.error) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
};

/** Day and month names from the computer's Unicode data (Node ships all of it). */
function calendarFor(intl) {
  const fmt = (opts, d) => new Intl.DateTimeFormat(intl, { timeZone: 'UTC', ...opts }).format(d);
  const days = [0, 1, 2, 3, 4, 5, 6].map((i) => new Date(Date.UTC(2026, 10, 1 + i))); // 1 Nov 2026 is a Sunday
  const months = [...Array(12).keys()].map((m) => new Date(Date.UTC(2026, m, 15)));
  return {
    daysShort: days.map((d) => fmt({ weekday: 'short' }, d)), daysLong: days.map((d) => fmt({ weekday: 'long' }, d)),
    monthsShort: months.map((d) => fmt({ month: 'short' }, d)), monthsLong: months.map((d) => fmt({ month: 'long' }, d)),
  };
}

let existing = {};
try { existing = (await import(`${OUT.href}?t=${Date.now()}`)).TRANSLATIONS || {}; } catch { /* first run */ }
const keys = Object.keys(EN);
const out = { ...existing }; const problems = [];
for (const l of LANGUAGES) {
  if (l.code === 'en' || (only?.length && !only.includes(l.code))) continue;
  const manual = MANUAL[l.code] || {};
  const todo = keys.filter((k) => manual[k] == null && !SAME_PATTERN.includes(k));
  process.stdout.write(`${l.name}: ${todo.length} texts… `);
  const tr = await translateTexts(run, l.code, todo.map((k) => EN[k]));
  const lang = {}; const tooLong = [];
  // Buttons and list titles never end with a full stop.
  const tidy = (k, v) => (v != null && LIMITS[k] ? v.replace(/[.।۔]+$/u, '').trim() : v);
  todo.forEach((k, i) => {
    const v = tidy(k, tr[i]);
    if (v == null) { problems.push(`${l.code} ${k}: could not translate safely`); return; }
    if (LIMITS[k] && v.length > LIMITS[k]) { tooLong.push(k); return; }
    lang[k] = v;
  });
  // Too long for a WhatsApp button: try the shorter English wording once.
  const retry = tooLong.filter((k) => SHORT[k]);
  const short = retry.length ? await translateTexts(run, l.code, retry.map((k) => SHORT[k])) : [];
  retry.forEach((k, i) => { const v = tidy(k, short[i]); if (v != null && v.length <= LIMITS[k]) lang[k] = v; });
  for (const k of tooLong) if (lang[k] == null) problems.push(`${l.code} ${k}: too long for WhatsApp (${LIMITS[k]} characters)`);
  for (const k of keys) if (manual[k] != null) lang[k] = manual[k];
  lang._calendar = { ...calendarFor(l.intl), ...(manual._calendar || {}) };
  out[l.code] = lang;
  console.log('done');
}

const body = `// Made by \`npm run translate:ui\` from texts.js (English) and manual.js (checked by a person). Do not edit by hand:
// put fixes in manual.js and run the script again.
export const TRANSLATIONS = ${JSON.stringify(out, null, 1)};
`;
writeFileSync(OUT, body);
console.log(`\nWrote ${OUT.pathname}`);
if (problems.length) console.log(`\n${problems.length} text(s) stay in English:\n  ${problems.join('\n  ')}`);
