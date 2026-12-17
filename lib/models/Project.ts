import { model, models, Schema } from "mongoose";
import { AmenitiesSchema } from "./utils/Amenities";
import { MaterialSchema } from "./Xsite/materials-activity";
import { EmbeddedLaborSchema } from "./Xsite/Labor";
import { EmbeddedOtherCostSchema } from "./Xsite/OtherCost";

const SectionSchema = new Schema(
  {
    sectionId: {
      type: String,
    },
    name: {
      type: String,
      required: true,
    },
    type: {
      type: String,
      required: true,
      enum: ["row house", "building", "other"],
    },
    materialUsed: [MaterialSchema],
    MaterialAvailable: [MaterialSchema],
    isCompleted: {
      type: Boolean,
      default: false,
    },
  },
  { _id: true }
);

// What work a material was used for (payments plan, Step 19): only a label, it never changes stock or pay
const UsageWorkSchema = new Schema(
  {
    type: { type: String, enum: ["contract", "other"], required: true },
    contractId: { type: String, required: false },
    workItemId: { type: String, required: false },
    name: { type: String, required: true },
    // Copied, so old entries still make sense if the contract changes
    contractorName: { type: String, required: false },
  },
  { _id: false }
);

const MaterialUsedSchema = new Schema(
  {
    name: {
      type: String,
      required: true,
    },
    unit: {
      type: String,
      required: true,
    },
    specs: {
      type: Object,
      default: {},
    },
    qnt: {
      type: Number,
      required: true,
    },
    perUnitCost: {
      type: Number,
      required: true,
      min: 0,
    },
    totalCost: {
      type: Number,
      required: true,
      min: 0,
    },
    // Optional: usage imported from Excel without a section counts for the whole project.
    // Usage recorded in the app always has a section.
    sectionId: {
      type: String,
      required: false,
    },
    miniSectionId: {
      type: String,
      required: false,
    },
    // Which construction phase (e.g. "Slab Work", "Column Work") this usage was
    // recorded against — sourced from the mini-section's active phase at the time
    // of usage. Optional so existing usage records without it remain valid.
    phaseId: {
      type: String,
      required: false,
    },
    phaseName: {
      type: String,
      required: false,
    },
    work: { type: UsageWorkSchema, required: false },
    // Set on entries created by a super-admin Excel import, so the import can be undone
    importId: {
      type: String,
      required: false,
    },
    // explicit addedAt for material usage entries
    addedAt: {
      type: Date,
      default: Date.now,
    },
  },
  { timestamps: true }
);

const StaffSchema = new Schema(
  {
    _id: {
      type: String,
      required: true,
    },
    fullName: {
      type: String,
      required: true,
    },
    // Agreed monthly payment for this staff member on this project
    monthlyPayment: {
      type: Number,
      required: false,
      default: 0,
      min: 0,
    },
  },
  { _id: false }
);

// Site engineer responsible for the project — name + reachable phone number.
// Both optional so existing projects (created before this field) stay valid.
const SiteEngineerSchema = new Schema(
  {
    name: {
      type: String,
      required: false,
      default: "",
      trim: true,
    },
    phoneNumber: {
      type: String,
      required: false,
      default: "",
      trim: true,
    },
  },
  { _id: false }
);

const projectSchema = new Schema(
  {
    name: {
      type: String,
      required: true,
    },

    // Site engineer assigned to this project (name + phone number).
    siteEngineer: {
      type: SiteEngineerSchema,
      required: false,
      default: () => ({ name: "", phoneNumber: "" }),
    },

    images: {
      type: [String],
      required: false,
    },

    state: {
      type: String,
      required: false,
    },

    city: {
      type: String,
      required: false,
    },

    area: {
      type: String,
      required: false,
    },

    address: {
      type: String,
      required: true,
    },

    description: {
      type: String,
      required: false,
      default: '',
    },

    clientId: {
      type: Schema.Types.ObjectId,
      ref: "Client",
      required: true,
    },

    projectType: {
      type: String,
      required: false,
      enum: ["ongoing", "upcoming", "completed"],
      default: "ongoing",
    },

    longitude: {
      type: Number,
      required: false,
    },

    latitude: {
      type: Number,
      required: false,
    },

    section: {
      type: [SectionSchema],
      required: false,
    },

    amenities: {
      type: [AmenitiesSchema],
      required: false,
    },

    assignedStaff: {
      type: [StaffSchema],
      required: false,
    },

    budget: {
      type: Number,
      required: false,
    },

    spent: {
      type: Number,
      required: false,
      default: 0,
    },

    progress: {
      type: Number,
      required: false,
    },

    MaterialUsed: {
      type: [MaterialUsedSchema],
      required: false,
    },

    MaterialAvailable: {
      type: [MaterialSchema],
      required: false,
    },

    // Low-stock alert dismissals ("Ignore" in the Xsite app), stored server-side
    // so the choice is shared across every device viewing this project instead
    // of being trapped in one device's local storage.
    ignoredLowStockMaterials: {
      type: [String],
      required: false,
      default: [],
    },

    Labors: {
      type: [EmbeddedLaborSchema],
      required: false,
    },

    OtherCosts: {
      type: [EmbeddedOtherCostSchema],
      required: false,
    },

    isCompleted: {
      type: Boolean,
      default: false,
    },
  },
  {
    timestamps: true,
  }
);

// Normalize section.type to match enum values before validation
type SectionDoc = { type?: string } & Record<string, unknown>;

projectSchema.pre("validate", function (this: unknown, next) {
  try {
    const doc = this as { section?: SectionDoc[] };
    if (Array.isArray(doc.section)) {
      doc.section.forEach((sec) => {
        if (!sec || !sec.type) return;
        const t = String(sec.type).toLowerCase().trim();
        if (t.includes("build")) {
          sec.type = "building";
        } else if (
          t.includes("row") ||
          t.includes("row house") ||
          t.includes("row-house")
        ) {
          sec.type = "row house";
        } else {
          sec.type = "other";
        }
      });
    }
  } catch {
    // swallow normalization errors - validation will catch invalid values
  }
  next();
});

import { Model } from "mongoose";

// Safe model registration to prevent data loss during redeployment
let Projects: Model<any>;
try {
  // In production, always reuse existing model to prevent schema conflicts
  if (models.Projects) {
    Projects = models.Projects;
  } else {
    Projects = model("Projects", projectSchema);
  }
} catch (error) {
  // Fallback to existing model if registration fails
  Projects = models.Projects || model("Projects", projectSchema);
}

export { Projects };