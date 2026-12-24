// The lead chat: which question comes next, what an answer means, and which flats to show.
// It only works on the values it is given (no database, no sending), so every path can be tested.
//
//   interest → location → type → budget → [web: name, mobile] → matching flats
//            → visit day → time → buying timeline → home loan → summary
//
// At any point people can ask for a person, the address, another language, or MENU.
import { UNIT_TYPES, defaultFloorName, formatPrice, type UnitType } from "@/lib/utils/flats";
import { normalizePhone } from "@/lib/services/customerLinks";
import { WORDS, type Words } from "@/lib/leads/text";
import { ENDED_BY_STOP } from "@/lib/leads/types";
import type { Channel, Heat, Lang, LeadAnswers, LeadStatus, PickedFlat, Slot, Timeline, Visit } from "@/lib/leads/types";
import {
  asksAddress, budgetIn, chosenOption, isThanks, languageAsked, languageUsed, nameIn, saysLater, saysNo, saysYes, tidy, typeIn, wantsMenu, wantsPerson, wantsStop,
  type Option,
} from "@/lib/leads/understand";

export type Step = "interest" | "later" | "project" | "type" | "budget" | "name" | "phone" | "flats" | "day" | "slot" | "timeline" | "loan" | "done";

export interface Flat {
  id: string;
  buildingId: string;
  projectId: string;
  projectName: string;
  building: string;
  number: string;
  type: UnitType;
  area: number;
  carpetArea?: number | null;
  price?: number | null;
  floorNumber: number;
  floorName?: string;
  facing?: string | null;
  bathrooms?: number | null;
  balconies?: number | null;
  parking?: number | null;
  image?: string;
}

export interface Place {
  id: string;
  name: string;
  address: string;
  mapUrl?: string;
}

export interface Stock {
  company: string;
  places: Place[];
  /** Available flats only */
  flats: Flat[];
}

export interface Reply {
  text: string;
  options?: string[];
  imageUrl?: string;
}

export interface LeadState {
  channel: Channel;
  name: string;
  phone: string;
  lang: Lang;
  status: LeadStatus;
  answers: LeadAnswers;
  liked: PickedFlat[];
  visit: Visit | null;
  followUpAt: Date | null;
  needsTeam: boolean;
  bot: {
    on: boolean;
    step: Step;
    options: Option[];
    /** Answers in a row that weren't understood */
    misses: number;
    /** Every flat shown in this search, and the ones shown last */
    shown: string[];
    page: PickedFlat[];
    exact: boolean;
    /** Past the flats, finishing with timeline and loan */
    wrapping: boolean;
    wantsCall: boolean;
    passedOn: boolean;
    visitDate?: string;
  };
}

export interface Ctx {
  stock: Stock;
  now: Date;
}

const PAGE_SIZE = 3;
const MAX_MISSES = 3;
const LAKH = 100_000;
const NOT_HOMES = ["Parking", "Storage"];

export const newLead = (channel: Channel, init: Partial<LeadState> = {}): LeadState => ({
  channel, name: "", phone: "", lang: "en", status: "Interested", answers: {}, liked: [], visit: null, followUpAt: null, needsTeam: false,
  bot: { on: true, step: "type", options: [], misses: 0, shown: [], page: [], exact: false, wrapping: false, wantsCall: false, passedOn: false },
  ...init,
});

/** Yes / later / no, as printed under an invitation. */
export const interestOptions = (lang: Lang): Option[] => {
  const w = WORDS[lang];
  return [{ label: w.yes, value: "yes" }, { label: w.later, value: "later" }, { label: w.no, value: "no" }];
};

// ---------------------------------------------------------------------------
// Finding flats
// ---------------------------------------------------------------------------

const inProject = (flats: Flat[], a: LeadAnswers) => flats.filter((f) => !NOT_HOMES.includes(f.type) && (!a.projectId || a.projectId === "any" || f.projectId === a.projectId));

/** Flats for these answers, best first. `exact` is false when they are only the closest ones. */
export const findFlats = (stock: Stock, a: LeadAnswers): { flats: Flat[]; exact: boolean } => {
  const all = inProject(stock.flats, a);
  const typeOk = (f: Flat) => !a.type || a.type === "Any" || f.type === a.type;
  const { budgetMin: min, budgetMax: max } = a;
  const fits = (f: Flat) => !!f.price && (max ? f.price <= max : !min || f.price >= min);
  // Someone with ₹60 L wants to see what ₹60 L buys, not the cheapest flat
  const byPrice = (x: Flat, y: Flat) => (max ? y.price! - x.price! : x.price! - y.price!);

  const matching = all.filter((f) => typeOk(f) && fits(f)).sort(byPrice);
  const unpriced = all.filter((f) => typeOk(f) && !f.price);
  if (matching.length) return { flats: [...varied(matching), ...unpriced], exact: true };

  const target = max ?? min ?? 0;
  const near = (x: Flat, y: Flat) => Math.abs(x.price! - target) - Math.abs(y.price! - target);
  const sameType = all.filter((f) => typeOk(f) && f.price && (max ? f.price <= max * 1.2 : true)).sort(near);
  const otherType = all.filter((f) => !typeOk(f) && fits(f)).sort(near);
  return { flats: [...varied(sameType), ...unpriced, ...varied(otherType)], exact: false };
};

/** Puts one of each kind (type, area, price) first, so three identical flats don't fill the list. */
const varied = (flats: Flat[]): Flat[] => {
  const seen = new Set<string>();
  const first: Flat[] = [];
  const rest: Flat[] = [];
  for (const f of flats) {
    const kind = `${f.type}|${f.area}|${f.price}`;
    (seen.has(kind) ? rest : first).push(f);
    seen.add(kind);
  }
  return [...first, ...rest];
};

const typeName = (t: UnitType, w: Words): string => (t === "Shop" ? w.shop : t === "Office" ? w.office : t === "Studio" ? w.studio : t);
const flatName = (f: Flat, w: Words): string => `${["Shop", "Office", "Studio"].includes(f.type) ? typeName(f.type, w) : w.flat} ${f.number}`;
const picked = (f: Flat, w: Words): PickedFlat => ({ unitId: f.id, buildingId: f.buildingId, projectId: f.projectId, label: `${flatName(f, w)}, ${f.projectName}` });

const flatCard = (f: Flat, w: Words): Reply => {
  const sqft = (n: number) => `${n.toLocaleString("en-IN")} ${w.sqft}`;
  const rooms = [f.carpetArea && `${w.carpet} ${sqft(f.carpetArea)}`, f.bathrooms && w.bathrooms(f.bathrooms), f.balconies && w.balconies(f.balconies), f.parking && w.parking(f.parking)];
  return {
    text: [
      `*${flatName(f, w)}: ${typeName(f.type, w)}, ${sqft(f.area)}*`,
      `*${f.price ? formatPrice(f.price) : w.askPrice}*`,
      [f.projectName, f.floorName || defaultFloorName(f.floorNumber), f.facing && w.facing(f.facing)].filter(Boolean).join(", "),
      rooms.filter(Boolean).join(", "),
    ].filter(Boolean).join("\n"),
    ...(f.image && { imageUrl: f.image }),
  };
};

/** Budget ranges that fit what is for sale, e.g. under 40 L, 40 to 50 L … above 75 L. */
const budgetOptions = (stock: Stock, a: LeadAnswers, w: Words): Option[] => {
  const prices = inProject(stock.flats, a).flatMap((f) => (f.price ? [f.price] : []));
  const [low, high] = [Math.min(...prices), Math.max(...prices)];
  let steps = [10, 15, 20, 25, 30, 40, 50, 60, 75, 100, 125, 150, 200, 250, 300, 400, 500, 750, 1000].map((n) => n * LAKH).filter((n) => n > low && n < high);
  if (steps.length > 4) steps = [0, 1, 2, 3].map((i) => steps[Math.round((i * (steps.length - 1)) / 3)]);
  if (steps.length < 2) steps = [30, 50, 75, 100].map((n) => n * LAKH);
  return [
    { label: w.under(formatPrice(steps[0])), value: `0-${steps[0]}` },
    ...steps.slice(1).map((n, i) => ({ label: w.between(formatPrice(steps[i]), formatPrice(n)), value: `${steps[i]}-${n}` })),
    { label: w.above(formatPrice(steps.at(-1)!)), value: `${steps.at(-1)}-0` },
    { label: w.anyBudget, value: "any" },
  ];
};

// ---------------------------------------------------------------------------
// Days (India time)
// ---------------------------------------------------------------------------

const DAY_MS = 86_400_000;
export const indiaDate = (now: Date, addDays = 0): string => new Date(now.getTime() + 5.5 * 3_600_000 + addDays * DAY_MS).toISOString().slice(0, 10);
export const dayLabel = (iso: string, lang: Lang): string =>
  new Intl.DateTimeFormat({ en: "en-IN", hi: "hi-IN-u-nu-latn", mr: "mr-IN-u-nu-latn" }[lang], { weekday: "long", day: "numeric", month: "short", timeZone: "UTC" }).format(new Date(`${iso}T00:00:00Z`));

/** Tomorrow, the day after, and the coming Saturday and Sunday. */
const visitDays = (now: Date): string[] => {
  const next = Array.from({ length: 8 }, (_, i) => indiaDate(now, i + 1));
  const weekday = (iso: string) => new Date(`${iso}T00:00:00Z`).getUTCDay();
  return [...new Set([next[0], next[1], next.find((d) => weekday(d) === 6)!, next.find((d) => weekday(d) === 0)!])].sort();
};

// ---------------------------------------------------------------------------
// Asking
// ---------------------------------------------------------------------------

const ask = (ctx: Ctx, s: LeadState, step: Step): Reply => {
  const w = WORDS[s.lang];
  const { stock } = ctx;
  const a = s.answers;
  let text = "";
  let options: Option[] = [];
  switch (step) {
    case "interest":
      text = w.interest;
      options = interestOptions(s.lang);
      break;
    case "later":
      text = w.laterWhen;
      options = [1, 3, 6].map((n) => ({ label: w.months(n), value: String(n) }));
      break;
    case "project":
      text = w.project;
      options = [...stock.places.slice(0, 8).map((p) => ({ label: p.name, value: p.id })), { label: w.anyProject, value: "any" }];
      break;
    case "type": {
      text = w.type;
      const flats = inProject(stock.flats, a);
      const inStock = UNIT_TYPES.filter((t) => flats.some((f) => f.type === t));
      const types = inStock.length ? inStock : (["1BHK", "2BHK", "3BHK", "Shop"] as const);
      options = types.map((t) => {
        const prices = flats.flatMap((f) => (f.type === t && f.price ? [f.price] : []));
        return { label: `${typeName(t, w)}${prices.length ? `, ${w.from(formatPrice(Math.min(...prices)))}` : ""}`, value: t };
      });
      options.push({ label: w.anyType, value: "Any" });
      break;
    }
    case "budget":
      text = w.budget;
      options = budgetOptions(stock, a, w);
      break;
    case "name":
      text = w.name;
      break;
    case "phone":
      text = w.phone(s.name, stock.company);
      break;
    case "flats": {
      text = w.pick;
      const left = findFlats(stock, a).flats.some((f) => !s.bot.shown.includes(f.id));
      options = [
        ...s.bot.page.map((f) => ({ label: w.visit(f.label), value: `visit:${f.unitId}` })),
        ...(left ? [{ label: w.more, value: "more" }] : []),
        { label: w.changeBudget, value: "budget" },
        { label: w.person, value: "person" },
        { label: w.notNow, value: "no" },
      ];
      break;
    }
    case "day":
      text = w.day;
      options = [
        ...visitDays(ctx.now).map((d, i) => ({ label: `${i === 0 ? `${w.tomorrow}, ` : ""}${dayLabel(d, s.lang)}`, value: d })),
        { label: w.otherDay, value: "call" },
      ];
      break;
    case "slot":
      text = w.slot;
      options = (Object.keys(w.slots) as Slot[]).map((k) => ({ label: w.slots[k], value: k }));
      break;
    case "timeline":
      text = w.timeline;
      options = (Object.keys(w.timelines) as Timeline[]).map((k) => ({ label: w.timelines[k], value: k }));
      break;
    case "loan":
      text = w.loan;
      options = [{ label: w.loanYes, value: "yes" }, { label: w.loanNo, value: "no" }];
      break;
    case "done":
      text = w.menu;
      break;
  }
  s.bot.step = step;
  s.bot.options = options;
  return { text, ...(options.length && { options: options.map((o) => o.label) }) };
};

const setStatus = (s: LeadState, status: LeadStatus) => {
  if (s.status !== "Bought") s.status = status;
};

const showFlats = (ctx: Ctx, s: LeadState, more = false): Reply[] => {
  const w = WORDS[s.lang];
  const { flats, exact } = findFlats(ctx.stock, s.answers);
  const next = flats.filter((f) => !s.bot.shown.includes(f.id)).slice(0, PAGE_SIZE);
  if (!next.length) {
    if (more) return [{ text: w.noMore }, ask(ctx, s, "flats")];
    s.bot.exact = false;
    s.bot.wrapping = true;
    s.needsTeam = true;
    return [{ text: w.none }, ...advance(ctx, s)];
  }
  if (!more) s.bot.exact = exact;
  s.bot.shown.push(...next.map((f) => f.id));
  s.bot.page = next.map((f) => picked(f, w));
  return [{ text: more ? w.moreFlats : exact ? w.found(flats.length) : w.closest }, ...next.map((f) => flatCard(f, w)), ask(ctx, s, "flats")];
};

const addresses = (ctx: Ctx, a: LeadAnswers): string =>
  ctx.stock.places
    .filter((p) => !a.projectId || a.projectId === "any" || p.id === a.projectId)
    .slice(0, 5)
    .map((p) => [`*${p.name}*`, p.address, p.mapUrl].filter(Boolean).join("\n"))
    .join("\n\n");

const handOff = (ctx: Ctx, s: LeadState): Reply[] => {
  if (!s.visit) setStatus(s, "Call requested");
  s.needsTeam = true;
  s.bot.wantsCall = false;
  ask(ctx, s, "done");
  s.bot.passedOn = true;
  return [{ text: WORDS[s.lang].handOff(ctx.stock.company) }];
};

const finish = (ctx: Ctx, s: LeadState): Reply[] => {
  const w = WORDS[s.lang];
  const lines: string[] = [];
  if (s.visit) {
    lines.push(w.doneVisit(s.name, dayLabel(s.visit.date, s.lang), w.slots[s.visit.slot], s.visit.flat));
    const where = addresses(ctx, { projectId: s.liked.at(-1)?.projectId });
    if (where) lines.push(where);
    lines.push(w.confirm);
  } else {
    lines.push(w.done(s.name));
  }
  ask(ctx, s, "done");
  return [{ text: [...lines, w.menu].join("\n\n") }];
};

/** Asks the next thing that isn't known yet. */
const advance = (ctx: Ctx, s: LeadState): Reply[] => {
  const a = s.answers;
  const { places } = ctx.stock;
  if (!a.projectId && places.length === 1) Object.assign(a, { projectId: places[0].id, projectName: places[0].name });
  // On the web nothing is known about the visitor; on WhatsApp the number always is
  const contact: Step | null = s.channel === "web" ? (!s.name ? "name" : !s.phone ? "phone" : null) : null;
  if (s.bot.wantsCall) return contact ? [ask(ctx, s, contact)] : handOff(ctx, s);
  if (!s.bot.wrapping) {
    if (!a.projectId && places.length > 1) return [ask(ctx, s, "project")];
    if (!a.type) return [ask(ctx, s, "type")];
    if (!a.budgetAsked) return [ask(ctx, s, "budget")];
    if (contact) return [ask(ctx, s, contact)];
    return showFlats(ctx, s);
  }
  if (!a.timeline) return [ask(ctx, s, "timeline")];
  if (s.visit && a.loan === undefined) return [ask(ctx, s, "loan")];
  if (!s.name) return [ask(ctx, s, "name")];
  return finish(ctx, s);
};

// ---------------------------------------------------------------------------
// Answering
// ---------------------------------------------------------------------------

/** Picks up a location, type and budget from a sentence, whatever was asked. */
const learn = (ctx: Ctx, s: LeadState, text: string, plainBudget = false): boolean => {
  let learnt = false;
  const place = ctx.stock.places.find((p) => tidy(text).includes(tidy(p.name)));
  if (place && !s.answers.projectId) {
    Object.assign(s.answers, { projectId: place.id, projectName: place.name });
    learnt = true;
  }
  const type = typeIn(text);
  if (type) {
    s.answers.type = type;
    learnt = true;
  }
  const budget = budgetIn(text, plainBudget);
  if (budget) {
    Object.assign(s.answers, { budgetAsked: true, budgetMin: budget.min, budgetMax: budget.max });
    learnt = true;
  }
  return learnt;
};

const searchAgain = (s: LeadState, forget: (keyof LeadAnswers)[]) => {
  for (const k of forget) delete s.answers[k];
  Object.assign(s.bot, { shown: [], page: [], wrapping: false, wantsCall: false, passedOn: false });
};

/** Applies an answer to the current question. null means it wasn't understood. */
const answer = (ctx: Ctx, s: LeadState, text: string): Reply[] | null => {
  const w = WORDS[s.lang];
  const a = s.answers;
  const choice = chosenOption(text, s.bot.options);

  switch (s.bot.step) {
    case "interest": {
      const known = !choice && learn(ctx, s, text);
      const v = choice ?? (known ? "yes" : saysLater(text) ? "later" : saysNo(text) ? "no" : saysYes(text) ? "yes" : null);
      if (v === "yes") {
        setStatus(s, "Interested");
        return advance(ctx, s);
      }
      if (v === "later") {
        setStatus(s, "Later");
        return [ask(ctx, s, "later")];
      }
      if (v === "no") {
        setStatus(s, "Not interested");
        ask(ctx, s, "done");
        s.bot.passedOn = true;
        return [{ text: w.bye }];
      }
      return null;
    }
    case "later": {
      const months = Number(choice ?? /^\D*(\d{1,2})\s*(?:months?|mahin|महिन|महीन)/u.exec(tidy(text))?.[1]);
      if (!months || months > 24) return null;
      s.followUpAt = new Date(ctx.now.getTime() + months * 30 * DAY_MS);
      ask(ctx, s, "done");
      return [{ text: w.laterDone }];
    }
    case "project":
      if (choice) {
        a.projectId = choice;
        a.projectName = ctx.stock.places.find((p) => p.id === choice)?.name;
      } else if (!learn(ctx, s, text)) return null;
      return advance(ctx, s);
    case "type":
      // The choice first: "2BHK, from ₹52 L" is a type, not a budget of ₹52 L
      if (choice) a.type = choice as LeadAnswers["type"];
      else if (!learn(ctx, s, text)) return null;
      return advance(ctx, s);
    case "budget":
      if (choice) {
        const [min, max] = choice === "any" ? [0, 0] : choice.split("-").map(Number);
        Object.assign(a, { budgetAsked: true, budgetMin: min || null, budgetMax: max || null });
      } else if (!learn(ctx, s, text, true)) return null;
      return advance(ctx, s);
    case "name": {
      const name = nameIn(text);
      if (!name) return null;
      s.name = name;
      return advance(ctx, s);
    }
    case "phone": {
      const phone = normalizePhone(text);
      const ok = text.trim().startsWith("+") && !text.trim().startsWith("+91") ? /^\d{8,15}$/.test(phone) : /^[6-9]\d{9}$/.test(phone);
      if (!ok) return null;
      s.phone = phone;
      return advance(ctx, s);
    }
    case "flats": {
      if (choice?.startsWith("visit:")) {
        const flat = s.bot.page.find((f) => choice === `visit:${f.unitId}`)!;
        s.liked = [...s.liked.filter((f) => f.unitId !== flat.unitId), flat];
        return [ask(ctx, s, "day")];
      }
      if (choice === "more") return showFlats(ctx, s, true);
      if (choice === "budget") {
        searchAgain(s, ["budgetAsked", "budgetMin", "budgetMax"]);
        return advance(ctx, s);
      }
      if (choice === "person") {
        s.bot.wantsCall = true;
        return advance(ctx, s);
      }
      if (!choice && learn(ctx, s, text)) {
        searchAgain(s, []);
        return advance(ctx, s);
      }
      if (choice === "no" || saysNo(text)) {
        s.bot.wrapping = true;
        return advance(ctx, s);
      }
      if (saysYes(text) && s.bot.page.length === 1) {
        s.liked = [...s.liked.filter((f) => f.unitId !== s.bot.page[0].unitId), s.bot.page[0]];
        return [ask(ctx, s, "day")];
      }
      return null;
    }
    case "day":
      if (!choice) return null;
      if (choice === "call") {
        s.bot.wantsCall = true;
        return advance(ctx, s);
      }
      s.bot.visitDate = choice;
      return [ask(ctx, s, "slot")];
    case "slot":
      if (!choice) return null;
      s.visit = { date: s.bot.visitDate!, slot: choice as Slot, flat: s.liked.at(-1)!.label };
      s.bot.wrapping = true;
      s.needsTeam = true;
      setStatus(s, "Visit booked");
      return advance(ctx, s);
    case "timeline":
      if (!choice) return null;
      a.timeline = choice as Timeline;
      return advance(ctx, s);
    case "loan": {
      const v = choice ?? (saysNo(text) ? "no" : saysYes(text) ? "yes" : null);
      if (!v) return null;
      a.loan = v === "yes";
      return advance(ctx, s);
    }
    case "done":
      if (isThanks(text)) return [];
      // Tell them once that a person will see it, then stay quiet
      s.needsTeam = true;
      if (s.bot.passedOn) return [];
      s.bot.passedOn = true;
      return [{ text: w.passedOn }];
  }
};

/** The first messages to someone who opened the enquiry page or used the WhatsApp link. */
export const startChat = (ctx: Ctx, s: LeadState, firstText = ""): Reply[] => {
  s.lang = languageUsed(firstText) ?? s.lang;
  learn(ctx, s, firstText);
  const w = WORDS[s.lang];
  return [{ text: w.hello(s.name, ctx.stock.company, w.how[s.channel]) }, ...advance(ctx, s)];
};

/** Handles one message. Changes `s` and returns what to send back. */
export const takeTurn = (ctx: Ctx, s: LeadState, raw: string): Reply[] => {
  if (!s.bot.on) {
    s.needsTeam = true;
    return [];
  }
  const text = raw.trim().slice(0, 500);
  const asked = languageAsked(text);
  if (asked) {
    s.lang = asked;
    return [ask(ctx, s, s.bot.step)];
  }
  if (s.lang === "en" && s.bot.step !== "name") s.lang = languageUsed(text) ?? s.lang;
  const w = WORDS[s.lang];

  if (wantsStop(text)) {
    stopChat(s);
    return [{ text: w.bye }];
  }
  if (wantsMenu(text)) {
    s.bot.misses = 0;
    setStatus(s, s.visit ? "Visit booked" : "Interested");
    s.followUpAt = null;
    searchAgain(s, ["projectId", "projectName", "type", "budgetAsked", "budgetMin", "budgetMax"]);
    return advance(ctx, s);
  }

  // A listed choice wins over the shortcuts below ("Another day, please call me")
  const listed = chosenOption(text, s.bot.options) !== null;
  if (!listed && s.bot.step !== "name") {
    if (wantsPerson(text)) {
      s.bot.misses = 0;
      s.bot.wantsCall = true;
      return advance(ctx, s);
    }
    if (asksAddress(text) && ctx.stock.places.length) {
      const reply = { text: `${w.address}\n\n${addresses(ctx, s.answers)}` };
      return s.bot.step === "done" ? [reply] : [reply, ask(ctx, s, s.bot.step)];
    }
  }

  const replies = text ? answer(ctx, s, text) : null;
  if (replies) {
    s.bot.misses = 0;
    return replies;
  }
  if (++s.bot.misses >= MAX_MISSES) {
    s.bot.misses = 0;
    s.bot.wantsCall = true;
    return advance(ctx, s);
  }
  const again = ask(ctx, s, s.bot.step);
  return [{ ...again, text: `${s.bot.step === "phone" && text ? w.badPhone : `${text ? w.sorry : w.textOnly} ${again.text}`}` }];
};

/** They asked to stop: no more messages from the chat. */
const stopChat = (s: LeadState): void => {
  s.bot.on = false;
  if (!ENDED_BY_STOP.includes(s.status)) return;
  s.status = "Not interested";
  s.needsTeam = false;
};

/** How likely they are to buy soon, from what they told us. */
export const heatOf = (s: Pick<LeadState, "status" | "answers" | "visit" | "liked"> & { bot: { exact: boolean } }): Heat => {
  if (s.status === "Not interested") return "Cold";
  const points =
    (s.visit ? 40 : 0) +
    (s.status === "Call requested" ? 30 : 0) +
    (s.liked.length ? 10 : 0) +
    ({ "1m": 30, "3m": 20, "6m": 10, exploring: 0 }[s.answers.timeline ?? "exploring"]) +
    (s.answers.budgetMax || s.answers.budgetMin ? 10 : 0) +
    (s.bot.exact ? 10 : 0) +
    (s.answers.loan !== undefined ? 5 : 0);
  return points >= 60 ? "Hot" : points >= 25 ? "Warm" : "Cold";
};
