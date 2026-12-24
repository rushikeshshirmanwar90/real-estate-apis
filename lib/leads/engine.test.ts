import { findFlats, heatOf, indiaDate, interestOptions, newLead, startChat, takeTurn, type Ctx, type Flat, type LeadState, type Reply } from "@/lib/leads/engine";
import { budgetIn, chosenOption, languageUsed, nameIn, typeIn } from "@/lib/leads/understand";

const L = 100_000;
const flat = (n: string, over: Partial<Flat> = {}): Flat => ({
  id: `u${n}`, buildingId: "b1", projectId: "p1", projectName: "Green Park", building: "A", number: n, type: "2BHK", area: 900, price: 50 * L, floorNumber: 1, ...over,
});
const places = [
  { id: "p1", name: "Green Park", address: "Baner, Pune", mapUrl: "https://maps.google.com/?q=1,2" },
  { id: "p2", name: "Lake View", address: "Wakad, Pune" },
];
const flats = [
  flat("101", { type: "1BHK", area: 600, price: 32 * L }),
  flat("201"),
  flat("202"),
  flat("203", { area: 950, price: 58 * L }),
  flat("301", { type: "3BHK", area: 1300, price: 85 * L }),
  flat("S1", { type: "Shop", area: 300, price: 40 * L, projectId: "p2", projectName: "Lake View" }),
  flat("P1", { type: "Parking", area: 100, price: 2 * L }),
];
// A Tuesday, 3:30 pm in India
const ctx = (over: Partial<Ctx["stock"]> = {}): Ctx => ({ now: new Date("2026-12-22T10:00:00Z"), stock: { company: "Acme", places, flats, ...over } });
const one = () => ctx({ places: places.slice(0, 1), flats: flats.filter((f) => f.projectId === "p1") });

const texts = (r: Reply[]) => r.map((x) => x.text).join("\n");
const say = (c: Ctx, s: LeadState, ...messages: string[]) => messages.reduce<Reply[]>((_, m) => takeTurn(c, s, m), []);

describe("understanding", () => {
  it.each([
    ["45 lakh", { min: null, max: 45 * L }],
    ["45-60L", { min: 45 * L, max: 60 * L }],
    ["80 lakh to 1.2 cr", { min: 80 * L, max: 120 * L }],
    ["above 1 crore", { min: 100 * L, max: null }],
    ["₹45,00,000", { min: null, max: 45 * L }],
    ["४५ लाख", { min: null, max: 45 * L }],
    ["2 bhk under 50 lakhs", { min: null, max: 50 * L }],
    ["50 lakh 2bhk", { min: null, max: 50 * L }],
    ["9876543210", null],
    ["2bhk", null],
    ["45", null],
  ])("reads the budget in %s", (text, expected) => expect(budgetIn(text)).toEqual(expected));

  it("takes a bare number as lakhs only when the budget was asked", () => {
    expect(budgetIn("45", true)).toEqual({ min: null, max: 45 * L });
    expect(budgetIn("2", true)).toBeNull();
  });

  it("reads types, names, languages and choices", () => {
    expect([typeIn("a 2 BHK flat"), typeIn("dukan chahiye"), typeIn("9BHK"), typeIn("hello")]).toEqual(["2BHK", "Shop", null, null]);
    expect([nameIn("My name is Asha Patil."), nameIn("मेरा नाम आशा है"), nameIn("9876543210"), nameIn("<b>x</b>")]).toEqual(["Asha Patil", "आशा", null, null]);
    expect([languageUsed("मुझे घर चाहिए"), languageUsed("मला घर पाहिजे"), languageUsed("mala ghar")]).toEqual(["hi", "mr", null]);
    const options = interestOptions("en");
    expect(["1", "2.", "3️⃣", "yes, show me", "maybe", "9", "x"].map((t) => chosenOption(t, options))).toEqual(["yes", "later", "no", "yes", "later", null, null]);
  });
});

describe("finding flats", () => {
  it("shows what the budget can buy, one of each kind first, never parking", () => {
    const r = findFlats(ctx().stock, { projectId: "any", type: "2BHK", budgetMax: 60 * L });
    expect(r.exact).toBe(true);
    expect(r.flats.map((f) => f.number)).toEqual(["203", "201", "202"]);
    expect(findFlats(ctx().stock, { type: "Any" }).flats.map((f) => f.number)).not.toContain("P1");
  });

  it("offers the closest ones, marked as such, when nothing fits", () => {
    const r = findFlats(ctx().stock, { projectId: "p1", type: "2BHK", budgetMax: 45 * L });
    expect(r.exact).toBe(false);
    expect(r.flats[0].number).toBe("201");
    // Far over budget isn't "close"
    expect(r.flats.map((f) => f.number)).not.toContain("203");
  });
});

describe("the conversation", () => {
  it("goes from an invitation to a booked visit on WhatsApp", () => {
    const c = ctx();
    const s = newLead("whatsapp", { name: "Asha", phone: "9876543210", status: "Contacted" });
    s.bot.step = "interest";
    s.bot.options = interestOptions("en");
    expect(say(c, s, "1")[0].options).toEqual(["Green Park", "Lake View", "Any location"]);
    expect(s.status).toBe("Interested");
    expect(say(c, s, "1")[0].options).toEqual(["1BHK, from ₹32 L", "2BHK, from ₹50 L", "3BHK, from ₹85 L", "Not sure, show me everything"]);
    say(c, s, "2");
    const shown = say(c, s, "60 lakh");
    expect(shown).toHaveLength(5);
    expect(shown[1].text).toContain("Flat 203: 2BHK, 950 sq ft");
    expect(shown[4].options).toEqual(["Visit Flat 203, Green Park", "Visit Flat 201, Green Park", "Visit Flat 202, Green Park", "Change my budget", "Talk to a person", "Not now"]);
    expect(say(c, s, "1")[0].options![0]).toMatch(/^Tomorrow, Wednesday/);
    say(c, s, "1", "2", "1");
    const last = say(c, s, "yes");
    expect(texts(last)).toContain("Flat 203, Green Park");
    expect(texts(last)).toContain("Baner, Pune");
    expect(s).toMatchObject({
      status: "Visit booked", needsTeam: true,
      answers: { projectId: "p1", type: "2BHK", budgetMax: 60 * L, timeline: "1m", loan: true },
      visit: { date: "2026-12-23", slot: "afternoon", flat: "Flat 203, Green Park" },
    });
    expect(heatOf(s)).toBe("Hot");
    expect(say(c, s, "thanks")).toEqual([]);
  });

  it("asks web visitors for a name and number before showing flats", () => {
    const c = one();
    const s = newLead("web");
    expect(startChat(c, s).at(-1)!.text).toContain("looking for");
    say(c, s, "2bhk under 60 lakh");
    expect(s.bot.step).toBe("name");
    expect(texts(say(c, s, "Ravi"))).toContain("mobile number");
    expect(texts(say(c, s, "12345"))).toContain("10 digits");
    expect(texts(say(c, s, "+91 98765 43210"))).toContain("Flat 203");
    expect(s).toMatchObject({ name: "Ravi", phone: "9876543210" });
  });

  it("uses what the first message already says", () => {
    const s = newLead("whatsapp", { phone: "9876543210" });
    expect(texts(startChat(ctx(), s, "Hi, I want a 2BHK in Green Park under 60 lakh"))).toContain("Flat 203");
  });

  it("answers in the language people write in, or ask for", () => {
    const s = newLead("whatsapp");
    startChat(one(), s, "मला घर पाहिजे");
    expect(s.lang).toBe("mr");
    expect(texts(say(one(), s, "HINDI"))).toBe("आप क्या ढूँढ रहे हैं?");
  });

  it("respects no, later and stop", () => {
    const start = () => {
      const s = newLead("whatsapp", { status: "Contacted" });
      s.bot.step = "interest";
      s.bot.options = interestOptions("en");
      return s;
    };
    const no = start();
    say(ctx(), no, "not interested");
    expect(no.status).toBe("Not interested");
    expect(heatOf(no)).toBe("Cold");

    const later = start();
    say(ctx(), later, "maybe later", "2");
    expect(later.status).toBe("Later");
    expect(indiaDate(later.followUpAt!)).toBe("2027-03-22");

    const stop = start();
    say(ctx(), stop, "STOP");
    expect(say(ctx(), stop, "hello")).toEqual([]);
  });

  it("hands over after three messages it can't read, and passes on later ones once", () => {
    const c = one();
    const s = newLead("whatsapp", { phone: "9876543210" });
    startChat(c, s);
    expect(texts(say(c, s, "asdf"))).toContain("didn't understand");
    expect(texts(say(c, s, ""))).toContain("typed messages");
    expect(texts(say(c, s, "qwer"))).toContain("Someone from Acme will call you");
    expect(s).toMatchObject({ status: "Call requested", needsTeam: true });
    expect(say(c, s, "is it vastu?")).toEqual([]);
  });

  it("gives the address and carries on with the same question", () => {
    const c = one();
    const s = newLead("whatsapp");
    startChat(c, s);
    const r = say(c, s, "where is it?");
    expect(r[0].text).toContain("Baner, Pune");
    expect(r[1].text).toContain("looking for");
  });

  it("is honest when there is nothing to sell, and still finishes", () => {
    const c = ctx({ flats: [], places: places.slice(0, 1) });
    const s = newLead("whatsapp", { name: "Asha", phone: "9876543210" });
    startChat(c, s);
    expect(texts(say(c, s, "2", "any budget", "40 lakh"))).toContain("don't have a matching home");
    expect(s.needsTeam).toBe(true);
    expect(texts(say(c, s, "4"))).toContain("passed your details");
  });

  it("lets people change the budget and start again without losing a booked visit", () => {
    const c = one();
    const s = newLead("whatsapp", { name: "Asha", phone: "9876543210" });
    startChat(c, s, "2bhk 60 lakh");
    expect(s.bot.step).toBe("flats");
    say(c, s, "change my budget");
    expect(s.bot.step).toBe("budget");
    expect(texts(say(c, s, "90 lakh"))).toContain("Flat 203");
    say(c, s, "1", "1", "1", "1", "2", "menu");
    expect(s.bot.step).toBe("type");
    expect(s.status).toBe("Visit booked");
    expect(s.visit).not.toBeNull();
    // STOP ends the messages, not the visit
    expect(texts(say(c, s, "stop"))).toContain("won't message you");
    expect(s).toMatchObject({ status: "Visit booked", needsTeam: true, bot: { on: false } });
  });
});
