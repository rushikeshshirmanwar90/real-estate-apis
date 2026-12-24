// Reads what people type: numbers, "2 bhk under 50 lakh", "haan", "नको"…
import { UNIT_TYPES, type UnitType } from "@/lib/utils/flats";
import type { Lang } from "@/lib/leads/types";

export interface Option {
  label: string;
  value: string;
}

const LAKH = 100_000;
const CRORE = 10_000_000;

/** Lower case, Devanagari digits as 0-9, keycap emoji (1️⃣) as plain digits, single spaces. */
export const tidy = (raw: string): string =>
  raw
    .normalize("NFC")
    .replace(/[०-९]/g, (d) => String(d.charCodeAt(0) - 0x0966))
    .replace(/[\uFE0F\u20E3\u200B-\u200D*_]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

const wordsOf = (text: string): Set<string> => new Set(tidy(text).split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean));
const has = (text: string, list: string[]) => {
  const words = wordsOf(text);
  return list.some((w) => words.has(w));
};

export const saysLater = (t: string) => has(t, ["later", "maybe", "baad", "nantar", "बाद", "नंतर"]) || /\bnot sure\b/.test(tidy(t));
export const saysNo = (t: string) => has(t, ["no", "nope", "not", "nahi", "nahin", "nai", "nako", "नहीं", "नही", "नाही", "नको"]);
export const saysYes = (t: string) =>
  has(t, ["yes", "y", "yeah", "yep", "ya", "ok", "okay", "sure", "interested", "haan", "haa", "han", "ha", "ji", "ho", "hoy", "हाँ", "हां", "हा", "जी", "हो", "होय"]);
export const isThanks = (t: string) => /^(ok(ay)?|thanks?|thank you|thx|great|good|fine|dhanyavaa?d|shukriya|धन्यवाद|शुक्रिया|ठीक है|ठीक आहे|👍|🙏|😊)( (you|so much|a lot))?[.! ]*$/u.test(tidy(t));

export const wantsMenu = (t: string) => ["menu", "restart", "start again", "start over", "मेनू", "मेन्यू"].includes(tidy(t));
export const wantsPerson = (t: string) =>
  ["0", "call", "agent", "human", "person"].includes(tidy(t)) ||
  /\b(call me|call back|callback|real person|talk to|speak (to|with)|baat kar|call kar|phone kar|contact number)|कॉल कर|फोन कर|फ़ोन कर|बात कर|बोलायचे/u.test(tidy(t));
export const asksAddress = (t: string) =>
  /\b(location|address|where|map|direction|directions|kaha|kahan|kidhar|kuthe|patta)\b|पता|पत्ता|कहाँ|कहां|कुठे|लोकेशन/u.test(tidy(t));
export const wantsStop = (t: string) => ["stop", "unsubscribe", "stop all", "opt out"].includes(tidy(t));

/** An explicit request such as "HINDI". Plain "hi" is a greeting, so it doesn't count. */
export const languageAsked = (t: string): Lang | null => {
  const s = tidy(t);
  if (["english", "in english", "इंग्लिश", "अंग्रेजी"].includes(s)) return "en";
  if (["hindi", "in hindi", "हिंदी", "हिन्दी"].includes(s)) return "hi";
  if (["marathi", "in marathi", "मराठी"].includes(s)) return "mr";
  return null;
};

/** The language someone is writing in, when the script makes it clear. */
export const languageUsed = (t: string): Lang | null => {
  if (!/[\u0900-\u097F]{2}/.test(t)) return null;
  return /[ळ]/.test(t) || has(t, ["आहे", "आहेत", "पाहिजे", "हवे", "हवा", "हवी", "नको", "नाही", "होय", "हो", "मला", "नंतर", "दाखवा", "पर्यंत"]) ? "mr" : "hi";
};

/** The option someone chose by number, by its words, or by a part only one option has. */
export const chosenOption = (text: string, options: Option[]): string | null => {
  const s = tidy(text);
  const n = /^[(#]?(\d{1,2})[).:]?$/.exec(s);
  if (n && options[Number(n[1]) - 1]) return options[Number(n[1]) - 1].value;
  const labels = options.map((o) => tidy(o.label));
  const same = labels.indexOf(s);
  if (same >= 0) return options[same].value;
  if (s.length < 3) return null;
  const near = labels.flatMap((l, i) => (l.includes(s) ? [i] : []));
  return near.length === 1 ? options[near[0]].value : null;
};

export const typeIn = (text: string): UnitType | null => {
  const s = tidy(text);
  const bhk = /(\d)\s*-?\s*(?:b\s*h\s*k|बीएचके)/.exec(s);
  if (bhk) return UNIT_TYPES.find((t) => t === `${bhk[1]}BHK`) ?? null;
  if (/\bstudio\b|स्टूडियो|स्टुडिओ/.test(s)) return "Studio";
  if (/\b(shop|dukan|dukaan)\b|दुकान/.test(s)) return "Shop";
  if (/\boffice\b|ऑफिस|कार्यालय/.test(s)) return "Office";
  return null;
};

export interface Budget {
  min: number | null;
  max: number | null;
}

/**
 * "45 lakh", "45-60L", "80 lakh to 1.2 cr", "above 1 crore", "4500000".
 * One amount means "up to that". `plain` also accepts a bare number as lakhs,
 * for when the budget is what was just asked.
 */
export const budgetIn = (text: string, plain = false): Budget | null => {
  const s = tidy(text)
    .replace(/\d\s*-?\s*(?:b\s*h\s*k|बीएचके)/g, " ")
    .replace(/(\d),(?=\d)/g, "$1");
  const found = [...s.matchAll(/(\d+(?:\.\d+)?)\s*(lakhs?|lacs?|lkh|l|crores?|cr|लाख|करोड|कोटी)?(?!\p{L})/gu)].map((m) => ({ n: Number(m[1]), unit: m[2] }));

  const amounts: number[] = [];
  found.forEach(({ n, unit }, i) => {
    // In "45-60 lakh" the first number borrows the second's unit
    const u = unit ?? found.slice(i + 1).find((x) => x.unit)?.unit;
    if (u) amounts.push(n * (/^(c|करोड|कोटी)/.test(u) ? CRORE : LAKH));
    else if (n >= LAKH && n <= 100 * CRORE) amounts.push(n);
    else if (plain && n >= 10 && n < 1000) amounts.push(n * LAKH);
  });
  const ok = amounts.map(Math.round).filter((n) => n >= LAKH && n <= 1000 * CRORE);
  if (!ok.length) return null;
  if (ok.length > 1) return { min: Math.min(ok[0], ok[1]), max: Math.max(ok[0], ok[1]) };
  const above = /\b(above|over|more than|minimum|atleast|at least|zyada|jyada|jast)\b|\+|ज़्यादा|ज्यादा|जास्त|ऊपर|वर\b/u.test(s);
  return above ? { min: ok[0], max: null } : { min: null, max: ok[0] };
};

export const nameIn = (text: string): string | null => {
  const s = text
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(my name is|name is|i am|i'm|this is|mera naam|maza nav|majhe nav|मेरा नाम|माझे नाव|माझं नाव|मैं|मी)\s+/i, "")
    .replace(/\s+(hai|ahe|है|हूँ|हूं|आहे)\.?$/i, "")
    .replace(/[.!,]+$/, "");
  return s.length >= 2 && s.length <= 60 && /\p{L}{2}|\p{L}\p{M}/u.test(s) && !/\d|https?:|[<>{}]/.test(s) ? s : null;
};
