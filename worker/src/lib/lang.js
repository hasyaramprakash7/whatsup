// Customer language: all 23 (English + the 22 languages of India). Detection, the bot's fixed texts, words for
// times and money, and translation of a business's own flow texts and product descriptions.
// The lists and detection live in ./i18n/languages.js, the fixed texts in ./i18n/texts.js (+ translations.js).
import { LANG_CODES, LANG_NAMES, LANG_BY_CODE, detectLanguage as detect, offeredLanguages, isLang } from './i18n/languages.js';
import { ui as uiFor, standardMessage, text as fixedText } from './i18n/texts.js';
import { translateWithEnv } from './i18n/translate.js';
import { DEFAULT_MESSAGES as DEFAULT_EN } from './templates.js';

export const LANGS = LANG_CODES;
export { LANG_NAMES, LANG_BY_CODE, offeredLanguages, isLang };
export const detectLanguage = detect;
export const ui = (lang) => uiFor(isLang(lang) ? lang : 'en');
export { fixedText };
/** A standard bot message (completed, handoff…) in a language, or null when there is none. */
export const defaultMessage = standardMessage;
/** Back-compat: the Telugu standard messages. */
export const DEFAULT_MESSAGES_TE = Object.fromEntries(['completed', 'optOut', 'nudge', 'invalidInput', 'handoff', 'slotPassed', 'error'].map((k) => [k, standardMessage('te', k)]));

// ---------- Telugu / Tenglish words for days and times → English, so the time reader understands them ----------
const TE_TIME_WORDS = [
  ['ఎల్లుండి', ' day after tomorrow '], ['రేపు', ' tomorrow '], ['ఈరోజు', ' today '], ['ఈ రోజు', ' today '], ['ఇవాళ', ' today '], ['ఈ రోజే', ' today '],
  ['ఆదివారం', ' sunday '], ['సోమవారం', ' monday '], ['మంగళవారం', ' tuesday '], ['బుధవారం', ' wednesday '], ['గురువారం', ' thursday '], ['శుక్రవారం', ' friday '], ['శనివారం', ' saturday '],
  ['గంటలకి', " o'clock "], ['గంటలకు', " o'clock "], ['గంటకి', " o'clock "], ['గంటకు', " o'clock "], ['గంటల', " o'clock "],
  ['ఉదయం', ' morning '], ['పొద్దున', ' morning '], ['మధ్యాహ్నం', ' afternoon '], ['సాయంత్రం', ' evening '],
  ['పన్నెండు', ' 12 '], ['పదకొండు', ' 11 '], ['తొమ్మిది', ' 9 '], ['ఎనిమిది', ' 8 '], ['ఒకటి', ' 1 '], ['రెండు', ' 2 '], ['మూడు', ' 3 '], ['నాలుగు', ' 4 '], ['ఐదు', ' 5 '], ['ఆరు', ' 6 '], ['ఏడు', ' 7 '], ['పది', ' 10 '],
];
const TENGLISH_TIME_WORDS = [
  [/\bellundi\b/g, 'day after tomorrow'], [/\brepu\b/g, 'tomorrow'], [/\b(eeroju|eroju|ivala|ivvala|ee roju)\b/g, 'today'],
  [/\b(gantalaki|gantalaku|gantaki|gantaku|gantala)\b/g, "o'clock"], [/\b(udayam|poddhuna|podduna)\b/g, 'morning'], [/\b(madhyanam|madhyahnam)\b/g, 'afternoon'], [/\b(sayantram|saayantram|sayantaram)\b/g, 'evening'],
  [/\bpannendu\b/g, '12'], [/\bpadakondu\b/g, '11'], [/\btommidi\b/g, '9'], [/\b(enimidi|enmidi)\b/g, '8'], [/\bokati\b/g, '1'], [/\brendu\b/g, '2'], [/\b(moodu|mudu|muudu)\b/g, '3'],
  [/\b(naalugu|nalugu)\b/g, '4'], [/\b(aidu|ayidu)\b/g, '5'], [/\baaru\b/g, '6'], [/\b(edu|yedu)\b/g, '7'], [/\bpadi\b/g, '10'],
];
/** "రేపు మూడు గంటలకి" / "repu moodu gantalaki" → " tomorrow  3  o'clock " (English text is left as it is). */
export function timeWordsToEnglish(text) {
  let s = String(text || '');
  for (const [te, en] of TE_TIME_WORDS) s = s.split(te).join(en);
  s = s.toLowerCase();
  for (const [re, en] of TENGLISH_TIME_WORDS) s = s.replace(re, en);
  return s;
}

// ---------- money: "20 lakhs", "twenty lakhs", "2 crores", "రెండు కోట్లు", "₹1.45 Cr", "50L" → rupees ----------
const EN_TENS = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
const EN_UNITS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19 };
const TE_NUMS = [['తొంభై', 90], ['ఎనభై', 80], ['డెబ్భై', 70], ['అరవై', 60], ['యాభై', 50], ['నలభై', 40], ['ముప్పై', 30], ['ఇరవై', 20], ['పదిహేను', 15], ['పన్నెండు', 12], ['పదకొండు', 11], ['పది', 10],
  ['తొమ్మిది', 9], ['ఎనిమిది', 8], ['ఏడు', 7], ['ఆరు', 6], ['ఐదు', 5], ['నాలుగు', 4], ['మూడు', 3], ['రెండు', 2], ['ఒకటిన్నర', 1.5], ['ఒక', 1], ['ఒకటి', 1], ['వంద', 100]];
/** The first rupee amount in a text, or null. Needs a unit (lakh / crore / L / Cr), so "2 BHK" or "4 PM" never count. */
// "lakh" / "crore" in the languages of India (and Hinglish "karod").
const LAKH_WORDS = 'లక్షలు|లక్షల|లక్ష|लाखों|लाख|লাখ|লক্ষ|லட்சங்கள்|லட்சம்|ಲಕ್ಷ|ലക്ഷം|લાખ|ਲੱਖ|ଲକ୍ଷ|لاکھ|लक्ष';
const CRORE_WORDS = 'కోట్లు|కోట్ల|కోటి|करोड़|करोड|কোটি|கோடி|ಕೋಟಿ|കോടി|કરોડ|ਕਰੋੜ|କୋଟି|کروڑ|कोटी|karod|karor';
const AMOUNT_RE = new RegExp(`(\\d+(?:\\.\\d+)?)\\s*(lakhs?|lacs?|lakh|lac|l\\b|crores?|cr\\b|cr\\.|${CRORE_WORDS}|${LAKH_WORDS})`, 'u');
const CRORE_RE = new RegExp(`^(cr|crore|${CRORE_WORDS})`, 'u');
/** "५०" / "৫০" / "௫௦" → "50" (digits of any Indian script). */
export const asciiDigits = (s) => String(s).replace(/\p{Nd}/gu, (d) => { const cp = d.codePointAt(0); for (const z of [0x660, 0x6F0, 0x966, 0x9E6, 0xA66, 0xAE6, 0xB66, 0xBE6, 0xC66, 0xCE6, 0xD66, 0x1C50, 0xABF0]) if (cp >= z && cp <= z + 9) return String(cp - z); return d; });
export function parseAmount(text) {
  let s = ` ${asciiDigits(String(text || '')).toLowerCase().replace(/,/g, '')} `;
  for (const [w, n] of TE_NUMS) s = s.split(w).join(` ${n} `);
  s = s.replace(/\b(twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)[\s-]*(one|two|three|four|five|six|seven|eight|nine)?\b/g, (m, t, u) => ` ${EN_TENS[t] + (u ? EN_UNITS[u] : 0)} `)
    .replace(/\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen)\b/g, (m) => ` ${EN_UNITS[m]} `)
    // "1 and a half crore" → 1.5, "half a crore" → 0.5
    .replace(/(\d+(?:\.\d+)?)\s+and\s+a\s+half\b/g, (m, n) => ` ${Number(n) + 0.5} `)
    .replace(/\bhalf\s+a\b/g, ' 0.5 ');
  const m = AMOUNT_RE.exec(s);
  if (!m) return null;
  const n = Number(m[1]); if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n * (CRORE_RE.test(m[2]) ? 1e7 : 1e5));
}
/** ₹ amount for people: "₹48 Lakh", "₹1.45 Cr". */
export const rupees = (n) => (n >= 1e7 ? `₹${+(n / 1e7).toFixed(2)} Cr` : `₹${+(n / 1e5).toFixed(2)} Lakh`);
/** A budget option's range from its label: "₹85 Lakh - ₹1.2 Cr" → [85L, 1.2Cr]; "₹1.8 Cr+" → [1.8Cr, ∞]; "Under ₹50 Lakh" → [0, 50L]. */
export function amountRange(label) {
  const parts = String(label || '').split(/\s(?:-|–|to)\s/);
  const a = parseAmount(parts[0]); const b = parts[1] ? parseAmount(parts[1]) : null;
  if (a && b) return [Math.min(a, b), Math.max(a, b)];
  if (a && /\+|above|over|more/i.test(label)) return [a, Infinity];
  if (a && /under|below|upto|up to|less/i.test(label)) return [0, a];
  return null;
}


// ---------- product descriptions in the customers' languages (background, a few at a time) ----------
/** A product's description in a language: typed by the business, translated earlier, or null. */
export function itemDescriptionIn(it, lang) {
  if (!lang || lang === 'en') return null;
  const d = it?.details || {};
  return d.tr?.[lang] || (lang === 'te' ? d.te_description : null) || null;
}

/**
 * Translates product descriptions into the languages this business's customers actually use (seen on their leads),
 * when there is none yet or the English changed since. A description the business typed itself is kept.
 * Returns how many were translated.
 */
export async function translateCatalogs(env, max = 8) {
  if (!env.AI) return 0;
  // One query for every business: products with no up-to-date translation in a language its customers use.
  const { results } = await env.DB.prepare(`SELECT u.tenant_id, u.lang, i.id, i.description, i.details
    FROM (SELECT DISTINCT k.tenant_id, k.value AS lang FROM lead_counts k INDEXED BY lead_counts_lang JOIN tenants t ON t.id = k.tenant_id WHERE k.kind = 'lang' AND k.n > 0 AND t.is_active = 1) u
    JOIN catalog_items i ON i.tenant_id = u.tenant_id
    WHERE i.description != '' AND (json_extract(i.details, '$.tr.' || u.lang) IS NULL OR COALESCE(json_extract(i.details, '$.tr_src.' || u.lang), '') != i.description)
      AND NOT (u.lang = 'te' AND COALESCE(json_extract(i.details, '$.te_description'), '') != '' AND COALESCE(json_extract(i.details, '$.te_src'), '') = '')
    ORDER BY u.tenant_id, u.lang LIMIT ?`).bind(max).all();
  let done = 0;
  const groups = {};
  for (const r of results) if (isLang(r.lang)) (groups[r.tenant_id + '|' + r.lang] ||= []).push(r);
  for (const todo of Object.values(groups)) {
    const lang = todo[0].lang;
    const tr = await translateWithEnv(env, lang, todo.map((r) => r.description));
    for (const [i, r] of todo.entries()) {
      if (!tr[i]) continue;
      const details = JSON.parse(r.details || '{}');
      details.tr = { ...(details.tr || {}), [lang]: tr[i].slice(0, 900) };
      details.tr_src = { ...(details.tr_src || {}), [lang]: r.description };
      await env.DB.prepare('UPDATE catalog_items SET details = ? WHERE id = ?').bind(JSON.stringify(details), r.id).run();
      done++;
    }
  }
  if (done) console.log(`[Translate] ${done} product description(s) translated`);
  return done;
}

// ---------- the business's own flow texts (translated once per language; the business can edit them) ----------
// ---------- flow translation (AI, once; the business can edit the result) ----------
/** Every customer-facing text in a flow, keyed so the translation can be put back: "s.<step>.text", "o.<step>.<option>.title", "m.<key>". */
export function flowStrings(flow) {
  const out = {};
  for (const s of flow?.steps || []) {
    if (s.text) out[`s.${s.id}.text`] = s.text;
    if (s.type === 'choice') {
      for (const k of ['listHeader', 'listButton', 'listSection']) if (s[k]) out[`s.${s.id}.${k}`] = s[k];
      for (const o of s.options || []) {
        if (o.title) out[`o.${s.id}.${o.id}.title`] = o.title;
        if (o.description) out[`o.${s.id}.${o.id}.description`] = o.description;
      }
    }
  }
  for (const [k, v] of Object.entries(flow?.messages || {})) if (v) out[`m.${k}`] = v;
  return out;
}

/** Limits WhatsApp puts on each kind of text (characters). */
export function stringLimit(key, flow) {
  const [kind, stepId, b, c] = key.split('.');
  const step = (flow?.steps || []).find((x) => x.id === stepId);
  const asList = step && (step.forceList || (step.options || []).length > 3);
  if (kind === 'o') return c === 'title' ? (asList ? 24 : 20) : 72;
  if (kind === 's' && b === 'listButton') return 20;
  if (kind === 's' && b === 'listSection') return 24;
  if (kind === 's' && b === 'listHeader') return 60;
  if (kind === 's' && b === 'text') return step?.type === 'finish' || step?.type === 'send' ? 4096 : 1024;
  return 4096;
}


/** Sorted {placeholders} in a text, to check a translation kept them all. */
const placeholders = (s) => (String(s).match(/\{\w+\}/g) || []).sort().join(',');

/**
 * A flow's texts in `lang`: { texts: { "<key>": "<translation>" }, skipped: [keys] }.
 * Each text keeps its {placeholders}, *bold* and emojis; one that breaks a rule (too long for a WhatsApp button,
 * a placeholder missing) is left out, so the English is used there and the business can type its own.
 * Standard messages the business didn't change use the checked texts from i18n/translations.js.
 */
export async function translateFlow(env, flow, { lang = 'te', onlyMissing = null } = {}) {
  if (!isLang(lang) || lang === 'en') return { texts: {}, skipped: [] };
  const all = flowStrings(flow);
  const keys = Object.keys(all).filter((k) => !onlyMissing || !onlyMissing[k]);
  const texts = {}; const skipped = [];
  const machine = [];
  for (const k of keys) {
    const std = k.startsWith('m.') && DEFAULT_EN[k.slice(2)] === all[k] ? standardMessage(lang, k.slice(2)) : null;
    if (std) texts[k] = std; else machine.push(k);
  }
  const tr = machine.length ? await translateWithEnv(env, lang, machine.map((k) => all[k])) : [];
  machine.forEach((k, i) => {
    let v = String(tr[i] || '').trim();
    if (v && stringLimit(k, flow) <= 24) v = v.replace(/[.।۔]+$/u, '').trim(); // buttons never end with a full stop
    if (!v || v.length > stringLimit(k, flow) || placeholders(v) !== placeholders(all[k])) { skipped.push(k); return; }
    texts[k] = v;
  });
  return { texts, skipped };
}

/**
 * Makes sure a business's flow has texts in `lang` (translating what is missing, or what changed in English since
 * it was translated automatically). Saved on the business, so it is done once per language. Returns the flow.
 */
export async function ensureFlowLanguage(env, tenant, lang) {
  const flow = tenant?.flow;
  if (!env.AI || !flow || !isLang(lang) || lang === 'en') return flow;
  const all = flowStrings(flow);
  const have = flow.i18n?.[lang] || {}; const src = flow.i18nSrc?.[lang] || {};
  const missing = Object.keys(all).filter((k) => !have[k] || (src[k] != null && src[k] !== all[k]));
  if (!missing.length) return flow;
  const { texts } = await translateFlow(env, flow, { lang, onlyMissing: Object.fromEntries(Object.keys(all).filter((k) => !missing.includes(k)).map((k) => [k, true])) });
  if (!Object.keys(texts).length) return flow;
  const merged = { ...have, ...texts };
  const mergedSrc = { ...src, ...Object.fromEntries(Object.keys(texts).map((k) => [k, all[k]])) };
  flow.i18n = { ...(flow.i18n || {}), [lang]: merged };
  flow.i18nSrc = { ...(flow.i18nSrc || {}), [lang]: mergedSrc };
  try {
    await env.DB.prepare("UPDATE tenants SET flow = json_set(flow, '$.i18n.' || ?, json(?), '$.i18nSrc.' || ?, json(?)) WHERE id = ?")
      .bind(lang, JSON.stringify(merged), lang, JSON.stringify(mergedSrc), tenant._id).run();
    console.log(`[Translate] flow of ${tenant._id} now in ${lang} (${Object.keys(texts).length} texts)`);
  } catch (err) { console.warn('[Translate] could not save the flow translation:', err.message); }
  return flow;
}
