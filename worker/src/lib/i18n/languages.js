// The languages customers can talk to the bot in: English and the 22 languages of India's Constitution (8th Schedule).
// WhatsApp never tells us a customer's language, so it is worked out from what they write or pick.

/**
 * code: what we store on the lead. it2: the Cloudflare IndicTrans2 code used to translate into it.
 * native: the name customers see on the language list (in its own script). intl: locale for day / month names.
 */
export const LANGUAGES = [
  { code: 'en', name: 'English', native: 'English', it2: 'eng_Latn', intl: 'en-IN' },
  { code: 'hi', name: 'Hindi', native: 'हिंदी', it2: 'hin_Deva', intl: 'hi-IN' },
  { code: 'bn', name: 'Bengali', native: 'বাংলা', it2: 'ben_Beng', intl: 'bn-IN' },
  { code: 'te', name: 'Telugu', native: 'తెలుగు', it2: 'tel_Telu', intl: 'te-IN' },
  { code: 'mr', name: 'Marathi', native: 'मराठी', it2: 'mar_Deva', intl: 'mr-IN' },
  { code: 'ta', name: 'Tamil', native: 'தமிழ்', it2: 'tam_Taml', intl: 'ta-IN' },
  { code: 'ur', name: 'Urdu', native: 'اردو', it2: 'urd_Arab', intl: 'ur-IN' },
  { code: 'gu', name: 'Gujarati', native: 'ગુજરાતી', it2: 'guj_Gujr', intl: 'gu-IN' },
  { code: 'kn', name: 'Kannada', native: 'ಕನ್ನಡ', it2: 'kan_Knda', intl: 'kn-IN' },
  { code: 'ml', name: 'Malayalam', native: 'മലയാളം', it2: 'mal_Mlym', intl: 'ml-IN' },
  { code: 'or', name: 'Odia', native: 'ଓଡ଼ିଆ', it2: 'ory_Orya', intl: 'or-IN' },
  { code: 'pa', name: 'Punjabi', native: 'ਪੰਜਾਬੀ', it2: 'pan_Guru', intl: 'pa-IN' },
  { code: 'as', name: 'Assamese', native: 'অসমীয়া', it2: 'asm_Beng', intl: 'as-IN' },
  { code: 'mai', name: 'Maithili', native: 'मैथिली', it2: 'mai_Deva', intl: 'mai-IN' },
  { code: 'sat', name: 'Santali', native: 'ᱥᱟᱱᱛᱟᱲᱤ', it2: 'sat_Olck', intl: 'sat-IN' },
  { code: 'ks', name: 'Kashmiri', native: 'کٲشُر', it2: 'kas_Arab', intl: 'ks-IN' },
  { code: 'ne', name: 'Nepali', native: 'नेपाली', it2: 'npi_Deva', intl: 'ne-IN' },
  { code: 'sd', name: 'Sindhi', native: 'سنڌي', it2: 'snd_Arab', intl: 'sd' },
  { code: 'kok', name: 'Konkani', native: 'कोंकणी', it2: 'gom_Deva', intl: 'kok-IN' },
  { code: 'doi', name: 'Dogri', native: 'डोगरी', it2: 'doi_Deva', intl: 'doi-IN' },
  { code: 'mni', name: 'Manipuri', native: 'মৈতৈলোন্', it2: 'mni_Beng', intl: 'mni-IN' },
  { code: 'brx', name: 'Bodo', native: 'बड़ो', it2: 'brx_Deva', intl: 'brx-IN' },
  { code: 'sa', name: 'Sanskrit', native: 'संस्कृतम्', it2: 'san_Deva', intl: 'sa-IN' },
];
export const LANG_CODES = LANGUAGES.map((l) => l.code);
export const LANG_BY_CODE = Object.fromEntries(LANGUAGES.map((l) => [l.code, l]));
export const LANG_NAMES = Object.fromEntries(LANGUAGES.map((l) => [l.code, l.native]));
export const isLang = (code) => !!LANG_BY_CODE[code];
/** "Tamil (தமிழ்)" for the dashboard. */
export const langLabel = (code) => { const l = LANG_BY_CODE[code]; return !l ? code : l.code === 'en' ? 'English' : `${l.name} (${l.native})`; };

/**
 * The languages a business offers on its "choose your language" list, in its order.
 * Customers who write in (or ask for) any other Indian language are still answered in it.
 */
export function offeredLanguages(tenant) {
  const own = Array.isArray(tenant?.ai?.languages) ? tenant.ai.languages.filter(isLang) : [];
  if (own.length) return own.includes('en') ? own : ['en', ...own];
  // Default: every language; a business that already has Telugu wording keeps Telugu near the top.
  return tenant?.flow?.i18n?.te ? ['en', 'te', ...LANG_CODES.filter((c) => c !== 'en' && c !== 'te')] : [...LANG_CODES];
}

// ---------- scripts: a message in Tamil letters is Tamil, and so on ----------
const SCRIPTS = [
  { re: /[ఀ-౿]/g, langs: ['te'] },
  { re: /[஀-௿]/g, langs: ['ta'] },
  { re: /[ಀ-೿]/g, langs: ['kn'] },
  { re: /[ഀ-ൿ]/g, langs: ['ml'] },
  { re: /[઀-૿]/g, langs: ['gu'] },
  { re: /[਀-੿]/g, langs: ['pa'] },
  { re: /[଀-୿]/g, langs: ['or'] },
  { re: /[᱐-᱿]/g, langs: ['sat'] },
  { re: /[ꯀ-꯿]/g, langs: ['mni'] },
  { re: /[ঀ-৿]/g, langs: ['bn', 'as', 'mni'] },
  { re: /[ऀ-ॿ]/g, langs: ['hi', 'mr', 'ne', 'mai', 'kok', 'doi', 'brx', 'sa'] },
  { re: /[؀-ۿݐ-ݿ]/g, langs: ['ur', 'ks', 'sd'] },
];
// Words (or letters) only one of the languages sharing a script uses.
const HINTS = {
  mr: /(^|\s)(आहे|आहेत|आहात|नाही|मला|तुम्ही|तुम्हाला|काय|आणि|पाहिजे|हवे|हवं|कधी|किती|कुठे|करायचे|करायचं|बघायचे|उद्या|आज)(\s|$)/,
  ne: /(^|\s)(छ|छन्|छैन|हुन्छ|गर्नुहोस्|मलाई|तपाईं|तपाई|हजुर|कति|कहिले|कहाँ|भोलि|हो)(\s|$)/,
  hi: /(^|\s)(है|हैं|नहीं|मुझे|मेरा|आप|क्या|और|चाहिए|कब|कितना|कहाँ|कल|आज|करना|देखना)(\s|$)/,
  mai: /(^|\s)(अछि|छथि|हमरा|अहाँ|कहिया|की)(\s|$)/,
  as: /[ৰৱ]/,
  sd: /[ڄڃٺٽٿڀڻڱڦڳڙ]/,
  ks: /[ٲٳۄێ]|ٕ/,
};

// ---------- Indian languages typed in English letters ("Hinglish", "Tenglish", "Tanglish"…) ----------
const ROMAN = {
  te: 'nenu naaku naku meeru miru meeku miku manaki kavali kaavali kaavaali undi unda undha unnai unnayi ledu ledha leda ela elaa unnaru unnav unnava cheyandi cheyyandi chey cheyi cheyocha cheyochaa cheyyocha cheyagalara cheyagalava chestara chesthara chesthaaru repu eeroju eroju ivala ivvala ellundi gantalaki gantalaku gantaki gantaku gantala emaina enti endi entha enta dhara dara chupinchandi chupinchu pampandi pampinchandi pampinchu ravacha ravocha raavacha vasthanu vastanu vasta vachi chudali choodali chudocha chudochha baagundi bagundi sare saree ekkada ikkada akkada evaru inka kuda kooda ippudu tarvata taruvata illu sthalam namaskaram dhanyavadalu thelugu telugulo matladandi cheppandi chepandi teliyadu telusu kada kadha okati rendu moodu mudu naalugu nalugu aidu ayidu enimidi tommidi padakondu pannendu udayam sayantram saayantram madhyanam',
  hi: 'hain kya kyu kyun mujhe muje mera meri mere aap apka aapka apko aapko kitna kitne kitni kab kaise kaisa kahan nahi nahin haan chahiye chaiye karna karo kariye karenge batao bataiye bataye dikhao dekhna dekhne bhai bhaiya theek thik accha acha abhi parso subah shaam dopahar milega milenge sakte sakta hoga hogi wala wali kijiye dijiye bhejo bhejiye hum humko hume',
  ta: 'enna yenna irukku iruku irukka venum vendum epdi eppadi sollunga romba nalla unga ungal enakku enaku vaanga vanga paakanum pakkanum evlo evvalavu enga inga anga kaalai maalai naalaikku naalai vanakkam theriyum theriyala panunga pannunga',
  kn: 'nanu nange nimage beku bekagide hegide yenu banni maadi gottu gothilla yaavaga yelli eshtu chennagide naale namaskara dhanyavada swalpa kodi helkodi',
  ml: 'enthu entha aanu venam vendaa alle ningal ningalkku evide eppol ethra kollam undo parayu tharumo cheyyamo nokkam',
  bn: 'ami tumi apni kemon achhe ache koto bhalo korbo korte dekhte jabo kothay kobe bolun dekhan pathan lagbe',
  mr: 'aahe ahe kay mala tumhi tumhala pahije kuthe kevha kiti karaycha baghayla sanga dakhva',
  gu: 'kem cho chhe tame mane joie joiye kyare ketla tamne batavo moklo',
  pa: 'tusi tussi kiwe kive chahida tuhanu kithe kado dasso',
};
const ROMAN_SETS = Object.fromEntries(Object.entries(ROMAN).map(([k, v]) => [k, new Set(v.split(' '))]));

// ---------- "Tamil", "in Hindi please", "తెలుగులో", "English": the customer asks for a language ----------
const NAMES = {
  en: ['english', 'inglish', 'angrezi', 'angreji', 'अंग्रेज़ी', 'अंग्रेजी', 'ఇంగ్లీష్', 'ఇంగ్లిష్', 'ஆங்கிலம்', 'ಇಂಗ್ಲಿಷ್', 'ഇംഗ്ലീഷ്', 'ইংরেজি', 'ઇંગ્લિશ', 'ਅੰਗਰੇਜ਼ੀ', 'ଇଂରାଜୀ', 'انگریزی'],
  hi: ['hindi', 'हिंदी', 'हिन्दी'],
  bn: ['bengali', 'bangla', 'বাংলা'],
  te: ['telugu', 'thelugu', 'తెలుగు'],
  mr: ['marathi', 'मराठी'],
  ta: ['tamil', 'thamizh', 'tamizh', 'தமிழ்'],
  ur: ['urdu', 'اردو'],
  gu: ['gujarati', 'gujrati', 'ગુજરાતી'],
  kn: ['kannada', 'ಕನ್ನಡ'],
  ml: ['malayalam', 'മലയാളം'],
  or: ['odia', 'oriya', 'ଓଡ଼ିଆ', 'ଓଡିଆ'],
  pa: ['punjabi', 'panjabi', 'ਪੰਜਾਬੀ'],
  as: ['assamese', 'axomiya', 'অসমীয়া'],
  mai: ['maithili', 'मैथिली'],
  sat: ['santali', 'santhali', 'ᱥᱟᱱᱛᱟᱲᱤ'],
  ks: ['kashmiri', 'کٲشُر', 'कश्मीरी'],
  ne: ['nepali', 'नेपाली'],
  sd: ['sindhi', 'سنڌي', 'सिंधी'],
  kok: ['konkani', 'कोंकणी'],
  doi: ['dogri', 'डोगरी'],
  mni: ['manipuri', 'meitei', 'meiteilon', 'মণিপুরী', 'মৈতৈলোন্'],
  brx: ['bodo', 'बड़ो', 'बर’', "बर'"],
  sa: ['sanskrit', 'संस्कृतम्', 'संस्कृत'],
};

/** Text to judge a message by: a voice note's added "(English: …)" meaning is left out. */
const forDetection = (text) => String(text || '').replace(/\(English:[^)]*\)/gi, ' ').trim();

/** Which language a short message asks for by name ("Tamil", "telugulo", "हिंदी में"), or null. */
export function namedLanguage(text) {
  const words = forDetection(text).toLowerCase().replace(/[^\p{L}\p{M}'’\s]/gu, ' ').split(/\s+/).filter(Boolean);
  if (!words.length || words.length > 5) return null;
  const found = new Set();
  for (const w of words) {
    for (const [code, names] of Object.entries(NAMES)) {
      // "telugulo", "tamilla", "hindime", "తెలుగులో": the name plus an ending
      if (names.some((n) => w === n || (w.startsWith(n) && n.length >= 4 && w.length - n.length <= 5))) found.add(code);
    }
  }
  return found.size === 1 ? [...found][0] : null;
}

/** Among languages sharing a script, the most likely one: a telling word, else the customer's own, else the business's. */
function pickShared(langs, text, current, offered) {
  for (const l of langs) if (HINTS[l] && HINTS[l].test(text)) return l;
  if (current && langs.includes(current)) return current;
  return (offered || []).find((l) => langs.includes(l)) || langs[0];
}

/**
 * The language a message is clearly written in: { lang, explicit } or null when it gives no clear signal
 * ("hi", "ok", numbers, button taps keep whatever language the customer already has).
 * current: the customer's language so far; offered: the business's languages (to choose among shared scripts).
 */
export function detectLanguage(text, { current = null, offered = null } = {}) {
  const t = forDetection(text);
  if (!t) return null;
  const named = namedLanguage(t);
  if (named) return { lang: named, explicit: true };
  const latin = (t.match(/[a-z]/gi) || []).length;
  let best = null;
  for (const s of SCRIPTS) {
    const n = (t.match(s.re) || []).length;
    if (n >= 2 && n >= latin * 0.3 && (!best || n > best.n)) best = { n, langs: s.langs };
  }
  if (best) return { lang: best.langs.length === 1 ? best.langs[0] : pickShared(best.langs, t, current, offered) };
  const low = t.toLowerCase().replace(/[^\p{L}\p{M}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
  const words = low.match(/[a-z]+/g) || [];
  const hits = Object.entries(ROMAN_SETS).map(([l, set]) => [l, words.filter((w) => set.has(w)).length]).filter(([, n]) => n).sort((a, b) => b[1] - a[1]);
  if (hits.length && (hits.length === 1 || hits[0][1] > hits[1][1])) {
    const [l, n] = hits[0];
    if (n >= 2 || words.length <= 4 || n / words.length >= 0.2) return { lang: l };
  }
  if (words.length >= 3 && latin >= 8) return { lang: 'en' };
  return null;
}
