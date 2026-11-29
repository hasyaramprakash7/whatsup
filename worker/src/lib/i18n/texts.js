// The bot's own fixed texts. English is the source; every other language comes from ./translations.js
// (made once with `npm run translate:ui`, checked, and stored in the code: exact, instant and free at run time).
// {words} in braces are filled in by the bot. A text missing in a language falls back to English.
import { TRANSLATIONS } from './translations.js';

export const EN = {
  chooseLanguage: '🌐 Please choose your language',
  languageButton: 'Choose language',
  languageSection: 'Languages',
  moreLanguages: 'More languages',
  moreLanguagesHint: 'Other languages of India',
  itemGone: 'Sorry, that one is no longer available.',
  unsupported: "Sorry, we couldn't open that message 🙏 Please send it again as a text, photo, voice note or document.",
  locationPrompt: 'Tap *Send location* below, or type your pincode or area name 📍',
  locationNotFound: "Sorry, I couldn't find that place 🙏 Tap *Send location*, or type an area name or a 6-digit pincode.",
  photosBody: 'Tap below to see photos and prices 👇',
  photosButton: 'View photos',
  photosSection: 'Tap one to see it',
  listHeader: 'Choose an option',
  listButton: 'View options',
  listSection: 'Options',
  areasHeader: 'Our locations',
  areasButton: 'Choose area',
  areasSection: 'Areas',
  otherLocation: '📍 Other location',
  otherLocationHint: 'Share your location or type a pincode',
  projectOne: '1 project',
  projectsMany: '{n} projects',
  away: '{km} away',
  siteVisit: 'site visit',
  booking: 'booking',
  siteVisits: 'site visits',
  bookings: 'bookings',
  timeWorks: 'Yes, *{when}* works 👍\nTap below to confirm your {thing}, or choose another time:',
  notedTimeWorks: 'You asked for *{when}* 👍\nTap below to confirm your {thing}, or choose another time:',
  outsideHours: 'We arrange {things} between {from} and {to}.',
  tooSoon: 'That time is a little too soon for us to arrange.',
  tooFar: 'We can book up to 60 days ahead.',
  pickTimes: 'Please pick one of these times, or type another day and time 👇',
  offerVisit: 'Would you like to visit *{name}*? 🏡 Pick a time below, or type the day and time you prefer:',
  offerBook: 'Would you like to book *{name}*? 🏡 Pick a time below, or type the day and time you prefer:',
  askWhenVisit: 'Sure! When would you like to visit *{name}*? Pick a time below, or type the day and time you prefer 👇',
  askWhenVisitAny: 'Sure! When would you like to visit? Pick a time below, or type the day and time you prefer 👇',
  askWhenBook: 'Sure! When would you like to book *{name}*? Pick a time below, or type the day and time you prefer 👇',
  askWhenBookAny: 'Sure! When would you like to book? Pick a time below, or type the day and time you prefer 👇',
  voiceUnclear: "Sorry, I couldn't hear that voice note clearly 🙏 Could you please type it, or send it again speaking a little slowly?",
  voiceUnclearAgain: "Sorry, I still couldn't hear that clearly 🙏 Please type your message — I'll reply right away.",
  voiceRetry: "Sorry, I couldn't catch that voice note clearly 🙏 Could you please type it, or send the voice note again speaking a little slowly?",
  chooseBelow: 'Please choose below 👇',
  heard: "🎤 I heard: “{text}” — if that's not right, please type it.",
  alreadyBooked: "You're already booked ✅ — {what}. Want a different time? Just send the day and time.",
  budgetFits: 'Here are our options within your budget of *{amount}* 👇',
  budgetClosest: "We don't have a property within *{amount}* right now — these are the closest to your budget 👇",
  earliestToday: 'The earliest we can arrange is *{when}*.',
  cancelAsk: 'Do you want to cancel your {what}?',
  cancelYes: 'Yes, cancel',
  cancelNo: 'No, keep it',
  cancelled: "Your {what} is cancelled. If you'd like to come another time, just send the day and time 🙏",
  kept: 'Great — your {what} stays as it is 👍',
  rescheduleAsk: 'Sure! Pick a new time for your {what}, or type the day and time you prefer 👇',
  bookingWord: '{thing} ({when})',
  timeNoted: "Sure! 👍 I've noted your preferred time — I'll confirm it with you in a moment. First, please answer this:",
  today: 'Today',
  tomorrow: 'Tomorrow',
  // Standard messages (a business can write its own in the Flow Builder).
  'm.completed': 'Thanks {name}! Our team at *{business}* has your details and will be in touch. For anything urgent, call +{adminPhone}.',
  'm.optOut': 'Understood. You will not receive further updates from {business}. Have a great day! 🙏',
  'm.nudge': 'Please tap one of the options below so we can help you faster 👇',
  'm.invalidInput': "Sorry, that doesn't look right. Please try again.",
  'm.handoff': 'No problem! Someone from *{business}* will contact you shortly. You can also call us on +{adminPhone}.',
  'm.slotPassed': 'That time slot has already passed. Here are the next available slots:',
  'm.error': 'We hit a small snag. Please reply *Hi* to restart, or our team will reach out shortly.',
  // Product photo captions (real estate details).
  'cap.config': 'Configuration', 'cap.area': 'Area', 'cap.floor': 'Floor', 'cap.facing': 'Facing', 'cap.possession': 'Possession', 'cap.availability': 'Availability',
  'val.East': 'East', 'val.West': 'West', 'val.North': 'North', 'val.South': 'South',
  'val.North-East': 'North-East', 'val.North-West': 'North-West', 'val.South-East': 'South-East', 'val.South-West': 'South-West',
  'val.Ready to move': 'Ready to move', 'val.Under construction': 'Under construction', 'val.New launch': 'New launch',
  'val.Available': 'Available', 'val.Few left': 'Few left', 'val.Sold out': 'Sold out',
  'val.Villa': 'Villa', 'val.Plot': 'Plot', 'val.Commercial': 'Commercial',
  lakh: 'Lakh', crore: 'Crore',
};

/** Kept exactly as in English in every language (only words inside are translated). */
export const SAME_PATTERN = ['bookingWord'];

/** Shorter English for buttons whose translation is too long for WhatsApp (tried before falling back to English). */
export const SHORT = {
  languageButton: 'Language', languageSection: 'Languages', moreLanguages: 'More', moreLanguagesHint: 'Other languages',
  photosButton: 'Photos', photosSection: 'Tap one', listHeader: 'Choose one', listButton: 'Options', listSection: 'Options',
  areasHeader: 'Locations', areasButton: 'Areas', areasSection: 'Areas', otherLocation: '📍 Other', otherLocationHint: 'Send location or pincode',
  cancelYes: 'Cancel it', cancelNo: 'Keep it',
};

/** WhatsApp's length limits for texts used as buttons / list titles (a longer translation falls back to English). */
export const LIMITS = {
  languageButton: 20, languageSection: 24, moreLanguages: 24, moreLanguagesHint: 72,
  photosButton: 20, photosSection: 24, listHeader: 60, listButton: 20, listSection: 24,
  areasHeader: 60, areasButton: 20, areasSection: 24, otherLocation: 24, otherLocationHint: 72,
  cancelYes: 20, cancelNo: 20, today: 10, tomorrow: 12,
};

const fill = (s, v) => String(s).replace(/\{(\w+)\}/g, (m, k) => (v[k] != null ? String(v[k]) : m));

/** One fixed text in a language ({words} filled in), else the English. */
export function text(lang, key, vars = {}) {
  const own = TRANSLATIONS[lang]?.[key];
  return fill(own != null && own !== '' ? own : EN[key] ?? key, vars);
}

/** Day and month names for dates in a language (from translations.js), else English ones. */
export const calendar = (lang) => TRANSLATIONS[lang]?._calendar || null;

/** The bot's fixed texts as the engine uses them: plain strings and small functions. */
export function ui(lang) {
  const T = (k, v) => text(lang, k, v);
  const thing = (visit) => T(visit ? 'siteVisit' : 'booking');
  return {
    lang,
    chooseLanguage: T('chooseLanguage'), languageButton: T('languageButton'), languageSection: T('languageSection'),
    moreLanguages: T('moreLanguages'), moreLanguagesHint: T('moreLanguagesHint'),
    itemGone: T('itemGone'), unsupported: T('unsupported'), locationPrompt: T('locationPrompt'), locationNotFound: T('locationNotFound'),
    photosBody: T('photosBody'), photosButton: T('photosButton'), photosSection: T('photosSection'),
    listHeader: T('listHeader'), listButton: T('listButton'), listSection: T('listSection'),
    areasHeader: T('areasHeader'), areasButton: T('areasButton'), areasSection: T('areasSection'),
    otherLocation: T('otherLocation'), otherLocationHint: T('otherLocationHint'),
    projects: (n) => (n === 1 ? T('projectOne') : T('projectsMany', { n })),
    away: (km) => T('away', { km }),
    visitNoun: thing,
    timeWorks: (when, visit) => T('timeWorks', { when, thing: thing(visit) }),
    notedTimeWorks: (when, visit) => T('notedTimeWorks', { when, thing: thing(visit) }),
    outsideHours: (from, to, visit) => T('outsideHours', { from, to, things: T(visit ? 'siteVisits' : 'bookings') }),
    tooSoon: T('tooSoon'), tooFar: T('tooFar'), pickTimes: T('pickTimes'),
    offerVisit: (name, visit) => T(visit ? 'offerVisit' : 'offerBook', { name }),
    askWhen: (name, visit) => T(`askWhen${visit ? 'Visit' : 'Book'}${name ? '' : 'Any'}`, { name }),
    voiceUnclear: T('voiceUnclear'), voiceUnclearAgain: T('voiceUnclearAgain'), voiceRetry: T('voiceRetry'),
    chooseBelow: T('chooseBelow'),
    heard: (t) => T('heard', { text: t }),
    alreadyBooked: (what) => T('alreadyBooked', { what }),
    budgetFits: (amount) => T('budgetFits', { amount }),
    budgetClosest: (amount) => T('budgetClosest', { amount }),
    earliestToday: (when) => T('earliestToday', { when }),
    cancelAsk: (what) => T('cancelAsk', { what }),
    cancelYes: T('cancelYes'), cancelNo: T('cancelNo'),
    cancelled: (what) => T('cancelled', { what }),
    kept: (what) => T('kept', { what }),
    rescheduleAsk: (what) => T('rescheduleAsk', { what }),
    bookingWord: (when, visit) => T('bookingWord', { when, thing: thing(visit) }),
    timeNoted: T('timeNoted'),
    today: T('today'), tomorrow: T('tomorrow'),
  };
}

/** A standard message (key without "m.") in a language, or null when that language has none. */
export const standardMessage = (lang, key) => (lang && lang !== 'en' && TRANSLATIONS[lang]?.[`m.${key}`]) || null;
