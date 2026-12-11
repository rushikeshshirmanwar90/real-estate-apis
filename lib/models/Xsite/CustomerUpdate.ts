import { model, models, Schema, Model, Types } from "mongoose";

// Photos + a note that staff or the owner send to the buyers of a building or house
// ("Update to Customer", customerlogin.md §3.4). Customers read them via /api/customer/me/updates.
//
// recipientCustomerIds is fixed when the update is sent (plan rule 4): if a flat changes owner
// later, the new owner never sees updates that were sent privately to the previous one.
const ImageSchema = new Schema(
  {
    url: { type: String, required: true },
    publicId: { type: String },
    width: { type: Number },
    height: { type: Number },
  },
  { _id: false },
);

const CustomerUpdateSchema = new Schema(
  {
    clientId: { type: Types.ObjectId, required: true, index: true },
    projectId: { type: Types.ObjectId, required: true },
    projectName: { type: String, default: "" },

    /** The Building _id: an apartment building, or one house of a row house */
    sectionId: { type: Types.ObjectId, required: true },
    sectionName: { type: String, default: "" },
    sectionKind: { type: String, enum: ["building", "house"], required: true },

    /** 'section' = every owner of the building/house; 'unit' = one flat's owner only */
    audience: { type: String, enum: ["section", "unit"], required: true },
    unitId: { type: Types.ObjectId },
    unitNumber: { type: String },
    floorId: { type: Types.ObjectId },

    recipientCustomerIds: { type: [Types.ObjectId], required: true },

    title: { type: String, required: true, trim: true, maxlength: 120 },
    message: { type: String, default: "", trim: true, maxlength: 2000 },
    images: { type: [ImageSchema], default: [] },
    /** Optional tag, e.g. "Slab Work" */
    phaseName: { type: String, trim: true, maxlength: 80 },

    postedBy: {
      loginUserId: { type: String, required: true },
      userId: { type: String },
      name: { type: String, default: "" },
      /** 'admin' for the owner/admins, else the staff role (site-engineer, supervisor, manager) */
      role: { type: String, default: "admin" },
    },
  },
  { timestamps: true },
);

CustomerUpdateSchema.index({ recipientCustomerIds: 1, createdAt: -1 });
CustomerUpdateSchema.index({ sectionId: 1, createdAt: -1 });

let CustomerUpdate: Model<any>;
try {
  CustomerUpdate = models.CustomerUpdate || model("CustomerUpdate", CustomerUpdateSchema);
} catch {
  CustomerUpdate = models.CustomerUpdate || model("CustomerUpdate", CustomerUpdateSchema);
}

export { CustomerUpdate };
