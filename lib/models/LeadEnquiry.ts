import { model, models, Schema, type Model } from "mongoose";
import { HEATS, LEAD_STATUSES } from "@/lib/leads/types";

// Leads gathered by the lead chat (lib/leads), one per person and channel.
// The older Lead model stays as it is: other apps write to it and it needs a chosen property.
const LeadEnquirySchema = new Schema(
  {
    clientId: { type: String, required: true },
    channel: { type: String, enum: ["whatsapp", "web"], required: true },
    /** "wa:<phone>" or "web:<hash of the visitor's session>" */
    key: { type: String, required: true },
    name: { type: String, default: "" },
    phone: { type: String, default: "" },
    lang: { type: String, enum: ["en", "hi", "mr"], default: "en" },
    status: { type: String, enum: LEAD_STATUSES, required: true },
    heat: { type: String, enum: HEATS, default: "Cold" },
    // What they told us. Shapes are in lib/leads/types.ts and only the lead chat writes them.
    answers: { type: Schema.Types.Mixed, default: {} },
    liked: { type: [Schema.Types.Mixed], default: [] } as any,
    visit: { type: Schema.Types.Mixed, default: null },
    followUpAt: { type: Date, default: null },
    needsTeam: { type: Boolean, default: false },
    notes: { type: String, default: "" },
    /** Where the conversation is (LeadState["bot"] in lib/leads/engine.ts) */
    bot: { type: Schema.Types.Mixed, required: true },
    messages: { type: [Schema.Types.Mixed], default: [] } as any,
    /** The last message handled and its replies, so a repeated delivery gets the same answer */
    last: { type: Schema.Types.Mixed, default: null },
    outreachId: { type: String },
    lastAt: { type: Date, required: true },
    /** Goes up with every change, so two messages at once can't overwrite each other */
    rev: { type: Number, default: 0 },
    /** Set on web visitors until they leave a number; then the record is kept */
    expiresAt: { type: Date },
  },
  { timestamps: true, minimize: false }
);
LeadEnquirySchema.index({ clientId: 1, key: 1 }, { unique: true });
LeadEnquirySchema.index({ clientId: 1, lastAt: -1 });
LeadEnquirySchema.index({ key: 1, lastAt: -1 });
LeadEnquirySchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const LeadEnquiry: Model<any> = models.LeadEnquiry || model("LeadEnquiry", LeadEnquirySchema);

const LeadSettingsSchema = new Schema({
  clientId: { type: String, required: true, unique: true },
  /** Identifies the company in the enquiry page's address and the WhatsApp link */
  code: { type: String, required: true, unique: true },
  /** The public enquiry page. Off until the owner turns it on. */
  linkOn: { type: Boolean, default: false },
  /** Automatic WhatsApp replies */
  botOn: { type: Boolean, default: true },
});

export const LeadSettings: Model<any> = models.LeadSettings || model("LeadSettings", LeadSettingsSchema);
