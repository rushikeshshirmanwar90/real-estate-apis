// The words of the lead chat, in English, Hindi and Marathi. Change the wording here;
// the order of the questions and the rules are in engine.ts.
import type { Channel, Lang, Slot, Timeline } from "@/lib/leads/types";

const en = {
  hello: (name: string, company: string, how: string) =>
    `Hello${name ? ` ${name}` : ""}! 👋 Welcome to *${company}*.\nI'm the automated assistant here to help you find the right home. ${how}`,
  how: { whatsapp: "Reply with a number, or type your answer.", web: "Tap an answer, or type your own." } as Record<Channel, string>,
  opening: (company: string, what: string) => `Hi {{name}}, this is *${company}*. ${what}\n\nAre you looking for a home or a shop?`,
  openingStock: (place: string, from: string) => `We have homes available at ${place}${from ? `, starting from ${from}` : ""}.`,
  interest: "Are you looking for a home or a shop?",
  yes: "Yes, show me",
  later: "Maybe later",
  no: "No, thank you",
  stopHint: "Reply STOP to stop messages.",

  project: "Which location do you prefer?",
  anyProject: "Any location",
  type: "What are you looking for?",
  anyType: "Not sure, show me everything",
  from: (price: string) => `from ${price}`,
  shop: "Shop",
  office: "Office",
  studio: "Studio",
  budget: "What is your budget? Choose one, or type it, for example *45 lakh*.",
  under: (p: string) => `Under ${p}`,
  between: (a: string, b: string) => `${a} to ${b}`,
  above: (p: string) => `Above ${p}`,
  anyBudget: "Not decided yet",

  name: "May I know your name?",
  phone: (name: string, company: string) => `Thanks ${name}. What is your mobile number? ${company} will use it to contact you about homes.`,
  badPhone: "That doesn't look like a mobile number. Please type all 10 digits.",

  found: (n: number) => (n === 1 ? "Good news, 1 home matches what you want:" : `Good news, ${n} homes match what you want. Here are the best ones:`),
  closest: "Nothing matches that exactly right now. These are the closest:",
  moreFlats: "Here are some more:",
  noMore: "Those are all the homes I have for you right now.",
  none: "We don't have a matching home right now. I've noted what you need, and our team will tell you when one comes up.",
  flat: "Flat",
  carpet: "Carpet",
  sqft: "sq ft",
  facing: (f: string) => `${f} facing`,
  bathrooms: (n: number) => `${n} ${n === 1 ? "bathroom" : "bathrooms"}`,
  balconies: (n: number) => `${n} ${n === 1 ? "balcony" : "balconies"}`,
  parking: (n: number) => `${n} parking`,
  askPrice: "Price on request",
  pick: "Would you like to visit one of these?",
  visit: (flat: string) => `Visit ${flat}`,
  more: "Show me more",
  changeBudget: "Change my budget",
  person: "Talk to a person",
  notNow: "Not now",

  day: "Which day suits you for a site visit?",
  tomorrow: "Tomorrow",
  otherDay: "Another day, please call me",
  slot: "What time is good for you?",
  slots: { morning: "Morning, 10 am to 12 pm", afternoon: "Afternoon, 12 to 4 pm", evening: "Evening, 4 to 6 pm" } as Record<Slot, string>,
  timeline: "When are you planning to buy?",
  timelines: { "1m": "Within a month", "3m": "In 1 to 3 months", "6m": "In 3 to 6 months", exploring: "Just exploring" } as Record<Timeline, string>,
  loan: "Do you need help with a home loan?",
  loanYes: "Yes",
  loanNo: "No",

  doneVisit: (name: string, day: string, slot: string, flat: string) =>
    `All set${name ? `, ${name}` : ""}! ✅\n\n*Site visit request*\n${flat}\n${day}, ${slot}`,
  confirm: "Our team will call you to confirm.",
  done: (name: string) => `Thank you${name ? `, ${name}` : ""}! I've passed your details to our team.`,
  menu: "To search again, type *MENU*.",
  handOff: (company: string) => `Sure. Someone from ${company} will call you soon.`,
  laterWhen: "No problem. When should we check with you again?",
  months: (n: number) => (n === 1 ? "In a month" : `In ${n} months`),
  laterDone: "Noted. We'll get in touch then. If you need a home sooner, type *MENU*.",
  bye: "Thank you for letting us know. We won't message you about this again.",

  sorry: "Sorry, I didn't understand that.",
  textOnly: "Sorry, I can only read typed messages.",
  passedOn: "Thanks, I've passed your message to our team.",
  address: "Here is where we are:",
};
export type Words = typeof en;

const hi: Words = {
  hello: (name, company, how) =>
    `नमस्ते${name ? ` ${name}` : ""}! 👋 *${company}* में आपका स्वागत है।\nमैं आपका ऑटोमैटिक असिस्टेंट हूँ और सही घर ढूँढने में आपकी मदद करूँगा। ${how}`,
  how: { whatsapp: "नंबर भेजें या अपना जवाब लिखें।", web: "जवाब चुनें या खुद लिखें।" },
  opening: (company, what) => `नमस्ते {{name}}, *${company}* की ओर से। ${what}\n\nक्या आप घर या दुकान ढूँढ रहे हैं?`,
  openingStock: (place, from) => `${place} में घर उपलब्ध हैं${from ? `, कीमत ${from} से शुरू` : ""}।`,
  interest: "क्या आप घर या दुकान ढूँढ रहे हैं?",
  yes: "हाँ, दिखाइए",
  later: "अभी नहीं, बाद में",
  no: "नहीं, धन्यवाद",
  stopHint: "मैसेज बंद करने के लिए STOP लिखें।",

  project: "आपको कौन सी लोकेशन पसंद है?",
  anyProject: "कोई भी लोकेशन",
  type: "आप क्या ढूँढ रहे हैं?",
  anyType: "अभी तय नहीं, सब दिखाइए",
  from: (price) => `${price} से`,
  shop: "दुकान",
  office: "ऑफिस",
  studio: "स्टूडियो",
  budget: "आपका बजट कितना है? एक विकल्प चुनें या लिखें, जैसे *45 लाख*।",
  under: (p) => `${p} से कम`,
  between: (a, b) => `${a} से ${b}`,
  above: (p) => `${p} से ज़्यादा`,
  anyBudget: "अभी तय नहीं किया",

  name: "आपका नाम क्या है?",
  phone: (name, company) => `धन्यवाद ${name}। आपका मोबाइल नंबर क्या है? ${company} इसी नंबर पर आपसे घरों के बारे में संपर्क करेगा।`,
  badPhone: "यह मोबाइल नंबर सही नहीं लग रहा। कृपया पूरे 10 अंक लिखें।",

  found: (n) => (n === 1 ? "अच्छी खबर! आपकी पसंद का 1 घर मिला:" : `अच्छी खबर! आपकी पसंद के ${n} घर मिले। सबसे अच्छे ये हैं:`),
  closest: "अभी बिल्कुल वैसा घर उपलब्ध नहीं है। सबसे नज़दीकी विकल्प ये हैं:",
  moreFlats: "कुछ और विकल्प:",
  noMore: "अभी आपके लिए इतने ही घर उपलब्ध हैं।",
  none: "अभी आपकी पसंद का घर उपलब्ध नहीं है। मैंने आपकी ज़रूरत नोट कर ली है, घर उपलब्ध होते ही हमारी टीम आपको बताएगी।",
  flat: "फ्लैट",
  carpet: "कार्पेट",
  sqft: "वर्ग फुट",
  facing: (f) => `${f} facing`,
  bathrooms: (n) => `${n} बाथरूम`,
  balconies: (n) => `${n} बालकनी`,
  parking: (n) => `${n} पार्किंग`,
  askPrice: "कीमत पूछने पर",
  pick: "क्या आप इनमें से कोई देखना चाहेंगे?",
  visit: (flat) => `${flat} देखना है`,
  more: "और दिखाइए",
  changeBudget: "बजट बदलना है",
  person: "किसी व्यक्ति से बात करनी है",
  notNow: "अभी नहीं",

  day: "साइट देखने के लिए कौन सा दिन ठीक रहेगा?",
  tomorrow: "कल",
  otherDay: "कोई और दिन, मुझे कॉल करें",
  slot: "कौन सा समय ठीक रहेगा?",
  slots: { morning: "सुबह, 10 से 12 बजे", afternoon: "दोपहर, 12 से 4 बजे", evening: "शाम, 4 से 6 बजे" },
  timeline: "आप कब तक खरीदने की सोच रहे हैं?",
  timelines: { "1m": "एक महीने के अंदर", "3m": "1 से 3 महीने में", "6m": "3 से 6 महीने में", exploring: "अभी सिर्फ देख रहे हैं" },
  loan: "क्या आपको होम लोन में मदद चाहिए?",
  loanYes: "हाँ",
  loanNo: "नहीं",

  doneVisit: (name, day, slot, flat) => `हो गया${name ? `, ${name}` : ""}! ✅\n\n*साइट विज़िट का अनुरोध*\n${flat}\n${day}, ${slot}`,
  confirm: "पक्का करने के लिए हमारी टीम आपको कॉल करेगी।",
  done: (name) => `धन्यवाद${name ? `, ${name}` : ""}! मैंने आपकी जानकारी हमारी टीम को दे दी है।`,
  menu: "फिर से खोजने के लिए *MENU* लिखें।",
  handOff: (company) => `ज़रूर। ${company} की टीम से कोई आपको जल्द ही कॉल करेगा।`,
  laterWhen: "कोई बात नहीं। हम आपसे दोबारा कब पूछें?",
  months: (n) => `${n} महीने बाद`,
  laterDone: "ठीक है, हम तब संपर्क करेंगे। पहले घर चाहिए तो *MENU* लिखें।",
  bye: "बताने के लिए धन्यवाद। हम आपको इस बारे में दोबारा मैसेज नहीं करेंगे।",

  sorry: "माफ़ कीजिए, मैं समझ नहीं पाया।",
  textOnly: "माफ़ कीजिए, मैं सिर्फ लिखे हुए मैसेज पढ़ सकता हूँ।",
  passedOn: "धन्यवाद, मैंने आपका मैसेज हमारी टीम को दे दिया है।",
  address: "हमारा पता:",
};

const mr: Words = {
  hello: (name, company, how) =>
    `नमस्कार${name ? ` ${name}` : ""}! 👋 *${company}* मध्ये आपले स्वागत आहे.\nमी आपला ऑटोमॅटिक असिस्टंट आहे आणि योग्य घर शोधण्यात आपली मदत करेन. ${how}`,
  how: { whatsapp: "नंबर पाठवा किंवा आपले उत्तर लिहा.", web: "उत्तर निवडा किंवा स्वतः लिहा." },
  opening: (company, what) => `नमस्कार {{name}}, *${company}* कडून. ${what}\n\nआपण घर किंवा दुकान शोधत आहात का?`,
  openingStock: (place, from) => `${place} येथे घरे उपलब्ध आहेत${from ? `, किंमत ${from} पासून` : ""}.`,
  interest: "आपण घर किंवा दुकान शोधत आहात का?",
  yes: "हो, दाखवा",
  later: "आत्ता नको, नंतर",
  no: "नाही, धन्यवाद",
  stopHint: "मेसेज बंद करण्यासाठी STOP लिहा.",

  project: "आपल्याला कोणते ठिकाण आवडेल?",
  anyProject: "कोणतेही ठिकाण",
  type: "आपण काय शोधत आहात?",
  anyType: "अजून ठरले नाही, सर्व दाखवा",
  from: (price) => `${price} पासून`,
  shop: "दुकान",
  office: "ऑफिस",
  studio: "स्टुडिओ",
  budget: "आपले बजेट किती आहे? एक पर्याय निवडा किंवा लिहा, उदा. *45 लाख*.",
  under: (p) => `${p} पेक्षा कमी`,
  between: (a, b) => `${a} ते ${b}`,
  above: (p) => `${p} पेक्षा जास्त`,
  anyBudget: "अजून ठरवले नाही",

  name: "आपले नाव काय आहे?",
  phone: (name, company) => `धन्यवाद ${name}. आपला मोबाईल नंबर काय आहे? ${company} याच नंबरवर आपल्याशी घरांबद्दल संपर्क करेल.`,
  badPhone: "हा मोबाईल नंबर बरोबर वाटत नाही. कृपया सर्व 10 अंक लिहा.",

  found: (n) => (n === 1 ? "आनंदाची बातमी! आपल्या पसंतीचे 1 घर मिळाले:" : `आनंदाची बातमी! आपल्या पसंतीची ${n} घरे मिळाली. सर्वात चांगली ही आहेत:`),
  closest: "सध्या अगदी तसे घर उपलब्ध नाही. सर्वात जवळचे पर्याय हे आहेत:",
  moreFlats: "आणखी काही पर्याय:",
  noMore: "सध्या आपल्यासाठी एवढीच घरे उपलब्ध आहेत.",
  none: "सध्या आपल्या पसंतीचे घर उपलब्ध नाही. मी आपली गरज नोंदवली आहे, घर उपलब्ध होताच आमची टीम आपल्याला कळवेल.",
  flat: "फ्लॅट",
  carpet: "कार्पेट",
  sqft: "चौ. फूट",
  facing: (f) => `${f} facing`,
  bathrooms: (n) => `${n} बाथरूम`,
  balconies: (n) => `${n} बाल्कनी`,
  parking: (n) => `${n} पार्किंग`,
  askPrice: "किंमत विचारल्यावर",
  pick: "यापैकी एखादे पाहायला आवडेल का?",
  visit: (flat) => `${flat} पाहायचे आहे`,
  more: "आणखी दाखवा",
  changeBudget: "बजेट बदलायचे आहे",
  person: "एखाद्या व्यक्तीशी बोलायचे आहे",
  notNow: "आत्ता नको",

  day: "साइट पाहण्यासाठी कोणता दिवस सोयीचा आहे?",
  tomorrow: "उद्या",
  otherDay: "दुसरा दिवस, मला कॉल करा",
  slot: "कोणती वेळ सोयीची आहे?",
  slots: { morning: "सकाळी, 10 ते 12", afternoon: "दुपारी, 12 ते 4", evening: "संध्याकाळी, 4 ते 6" },
  timeline: "आपण कधीपर्यंत खरेदी करण्याचा विचार करत आहात?",
  timelines: { "1m": "एका महिन्यात", "3m": "1 ते 3 महिन्यांत", "6m": "3 ते 6 महिन्यांत", exploring: "सध्या फक्त पाहत आहे" },
  loan: "आपल्याला होम लोनसाठी मदत हवी आहे का?",
  loanYes: "हो",
  loanNo: "नाही",

  doneVisit: (name, day, slot, flat) => `झाले${name ? `, ${name}` : ""}! ✅\n\n*साइट भेटीची विनंती*\n${flat}\n${day}, ${slot}`,
  confirm: "नक्की करण्यासाठी आमची टीम आपल्याला कॉल करेल.",
  done: (name) => `धन्यवाद${name ? `, ${name}` : ""}! मी आपली माहिती आमच्या टीमला दिली आहे.`,
  menu: "पुन्हा शोधण्यासाठी *MENU* लिहा.",
  handOff: (company) => `नक्की. ${company} च्या टीममधून कोणीतरी आपल्याला लवकरच कॉल करेल.`,
  laterWhen: "काही हरकत नाही. आम्ही आपल्याला पुन्हा कधी विचारू?",
  months: (n) => (n === 1 ? "1 महिन्यानंतर" : `${n} महिन्यांनंतर`),
  laterDone: "ठीक आहे, आम्ही तेव्हा संपर्क करू. त्याआधी घर हवे असल्यास *MENU* लिहा.",
  bye: "कळवल्याबद्दल धन्यवाद. आम्ही याबद्दल पुन्हा मेसेज करणार नाही.",

  sorry: "माफ करा, मला समजले नाही.",
  textOnly: "माफ करा, मी फक्त लिहिलेले मेसेज वाचू शकतो.",
  passedOn: "धन्यवाद, मी आपला मेसेज आमच्या टीमला दिला आहे.",
  address: "आमचा पत्ता:",
};

export const WORDS: Record<Lang, Words> = { en, hi, mr };

/** The enquiry page's own labels. */
export const PAGE_WORDS: Record<Lang, { language: string; typeHere: string; send: string; sent: string; again: string; waiting: string }> = {
  en: { language: "Language", typeHere: "Type your answer", send: "Send", sent: "Sent", again: "Try again", waiting: "Writing a reply" },
  hi: { language: "भाषा", typeHere: "अपना जवाब लिखें", send: "भेजें", sent: "भेज दिया", again: "फिर कोशिश करें", waiting: "जवाब लिखा जा रहा है" },
  mr: { language: "भाषा", typeHere: "आपले उत्तर लिहा", send: "पाठवा", sent: "पाठवले", again: "पुन्हा प्रयत्न करा", waiting: "उत्तर लिहिले जात आहे" },
};

/** "1. Yes" lines, so people can answer with a number on WhatsApp. */
export const numbered = (options: string[]): string => options.map((o, i) => `*${i + 1}.* ${o}`).join("\n");

/** The part of an invitation the owner can't change: the choices and how to stop. */
export const openingChoices = (lang: Lang): string => {
  const w = WORDS[lang];
  const other = lang === "en" ? "\nहिंदी: *HINDI* लिखें | मराठी: *MARATHI* लिहा" : "\nFor English, reply *ENGLISH*.";
  return `${numbered([w.yes, w.later, w.no])}\n\n${w.stopHint}${other}`;
};
