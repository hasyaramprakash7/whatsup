// English → any Indian language with Cloudflare's IndicTrans2 (a translation model made for the 22 languages of
// India, so far fewer spelling mistakes than a general chat model). What must not change — {placeholders}, *bold*
// names, emojis, links, ₹ amounts — is swapped for [1], [2]… before translating and put back after; a translation
// that lost one of them is rejected (the English is used instead, and the business can type its own).
import { LANG_BY_CODE } from './languages.js';

export const TRANSLATE_MODEL = '@cf/ai4bharat/indictrans2-en-indic-1B';

const KEEP = new RegExp([
  '“?\\+?\\{\\w+\\}”?',                            // {placeholder} (with a + or quotes around it)
  '\\s[—–]\\s',                                    // a dash between two parts of a sentence
  '\\*[^*\\n]{1,60}\\*',                          // *bold words* (names, button labels) stay as written
  '(?:https?:\\/\\/|www\\.)\\S+',                // links
  '\\+?\\d[\\d ,.:/-]*\\d(?:\\s?(?:AM|PM|am|pm))?', // numbers, phone numbers, times
  '₹\\s?[\\d.,]+(?:\\s?(?:Lakh|Cr|L|K))?',          // ₹ amounts
  '[\\p{Extended_Pictographic}\\u{1F1E6}-\\u{1F1FF}][\\u{FE0F}\\u{200D}\\p{Extended_Pictographic}\\u{1F3FB}-\\u{1F3FF}]*', // emojis
  ':(?=\\s|$)',                                   // a colon before a line end (Tamil turns it into ஃ)
].join('|'), 'gu');

/** "Hi {name} 👋" → { masked: "Hi [1] [2]", tokens: ["{name}", "👋"] } */
export function protect(text) {
  const tokens = [];
  const masked = String(text).replace(KEEP, (m) => { tokens.push(m); return `[${tokens.length}]`; });
  return { masked, tokens };
}

// Digits in any Indian script ("[१]", "(১)") read as 0–9: some languages write the markers in their own digits.
const ZEROS = [0x30, 0x660, 0x6F0, 0x966, 0x9E6, 0xA66, 0xAE6, 0xB66, 0xBE6, 0xC66, 0xCE6, 0xD66, 0x1C50, 0xABF0];
const digitValue = (ch) => { const cp = ch.codePointAt(0); for (const z of ZEROS) if (cp >= z && cp <= z + 9) return cp - z; return NaN; };
const MARK = /[[(]\s*(\p{Nd}{1,2})\s*[\])]/gu;

/** Puts the kept parts back; null when the translation dropped or repeated one. */
export function restore(translated, tokens) {
  const seen = new Array(tokens.length).fill(0);
  let out = String(translated || '').replace(MARK, (m, n) => {
    const i = Number([...n].map(digitValue).join('')) - 1;
    if (!Number.isInteger(i) || i < 0 || i >= tokens.length) return m;
    seen[i]++; return tokens[i];
  });
  if (seen.some((n) => n !== 1)) return null;
  if (/\[\s*\d{1,2}\s*\]/.test(out)) return null;
  out = out.replace(/[।.](\s*:)/g, '$1').replace(/[ \t]+([:,.!?।])/g, '$1').replace(/[ \t]{2,}/g, ' ').replace(/\?\?/g, '?').trim();
  return out;
}

/** "[1] Tap below [2]" → ["[1] ", "Tap below", " [2]"]: markers at the very start / end are kept out of the model. */
const EDGES = /^((?:\s*\[\d+\])*\s*)([\s\S]*?)((?:\s*\[\d+\])*\s*)$/;

/** Only words worth translating ("[1] [2]" or "OK" are kept as they are). */
const needsWords = (masked) => /\p{L}{2,}/u.test(masked.replace(/\[\d+\]/g, ''));

/**
 * Translates English texts into `lang`. Returns an array the same length: the translation, or null for a text that
 * could not be translated safely. Line breaks are kept (each line is translated on its own).
 * run(model, input): the AI call (env.AI.run in the Worker; an HTTP call in the build script).
 */
export async function translateTexts(run, lang, texts, { batch = 24 } = {}) {
  const target = LANG_BY_CODE[lang]?.it2;
  if (!target || lang === 'en') return texts.map((t) => t);
  // Every line of every text, masked; lines without words are copied as they are.
  const lines = []; const plan = texts.map((text) => String(text ?? '').split('\n').map((line) => {
    const p = protect(line);
    if (!line.trim() || !needsWords(p.masked)) return { keep: line };
    const [, head, core, tail] = EDGES.exec(p.masked);
    lines.push(core); return { idx: lines.length - 1, tokens: p.tokens, head, tail };
  }));
  const out = new Array(lines.length).fill(null);
  for (let i = 0; i < lines.length; i += batch) {
    const chunk = lines.slice(i, i + batch);
    try {
      const r = await run(TRANSLATE_MODEL, { text: chunk, target_language: target });
      const tr = r?.translations || [];
      chunk.forEach((_, j) => { out[i + j] = typeof tr[j] === 'string' ? tr[j] : null; });
    } catch (err) { console.warn(`[Translate] ${lang} batch failed:`, err.message); }
  }
  return plan.map((parts) => {
    const done = [];
    for (const p of parts) {
      if ('keep' in p) { done.push(p.keep); continue; }
      const back = out[p.idx] == null ? null : restore(`${p.head}${out[p.idx].trim()}${p.tail}`, p.tokens);
      if (back == null) return null;
      done.push(back);
    }
    return done.join('\n');
  });
}

/** translateTexts with a Worker's AI binding. */
export const translateWithEnv = (env, lang, texts, opts) => translateTexts((m, input) => env.AI.run(m, input), lang, texts, opts);
