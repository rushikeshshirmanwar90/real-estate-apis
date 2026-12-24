import { models, model, Schema, Model } from "mongoose";
import { AmenitiesSchema } from "./utils/Amenities";
import { MaterialSchema } from "./Xsite/materials-activity";
import { EmbeddedOtherCostSchema } from "./Xsite/OtherCost";

const SectionSchema = new Schema(
  {
    name: {
      type: String,
      required: true,
    },
    description: {
      type: String,
    },
    images: [String],
  },
  { _id: true }
);


// Individual Unit Schema for specific unit details
const UnitSchema = new Schema({
  unitNumber: {
    type: String,
    required: true,
  },
  type: {
    type: String,
    required: true,
    enum: ['1BHK', '2BHK', '3BHK', '4BHK', '5BHK', 'Studio', 'Shop', 'Office', 'Parking', 'Storage', 'Other'],
  },
  area: {
    type: Number, // Area in sq ft
    required: true,
  },
  status: {
    type: String,
    required: true,
    enum: ['Available', 'Booked', 'Reserved'],
    default: 'Available',
  },
  sold: {
    type: Boolean,
    required: false,
    default: false,
  },
  customerInfo: {
    customerId: {
      type: String,
      required: false,
    },
    name: {
      type: String,
      required: false,
    },
    phone: {
      type: String,
      required: false,
    },
    email: {
      type: String,
      required: false,
    },
    originalPrice: {
      type: Number,
      required: false,
    },
    discountPrice: {
      type: Number,
      required: false,
    },
    finalPrice: {
      type: Number,
      required: false,
    },
    assignedBy: {
      type: String,
      required: false,
    },
  },
  bookingDate: {
    type: Date,
    required: false,
  },
  // Listing details, edited in the owner portal (/portal). `area` above is the
  // built-up area; `price` is the asking price, not what a buyer agreed to pay
  // (that is customerInfo.finalPrice).
  price: { type: Number, required: false, min: 0 },
  carpetArea: { type: Number, required: false, min: 0 },
  facing: { type: String, required: false },
  bathrooms: { type: Number, required: false, min: 0 },
  balconies: { type: Number, required: false, min: 0 },
  parking: { type: Number, required: false, min: 0 },
  description: {
    type: String,
    required: false,
  },
  images: [String],
}, { _id: true });

// Floor Schema with detailed unit information
const FloorSchema = new Schema({
  floorNumber: {
    type: Number,
    required: true,
  },
  floorName: {
    type: String, // e.g., "Ground Floor", "First Floor", "Basement", "Mezzanine"
    required: false,
  },
  floorType: { type: String, required: false }, // Residential, Commercial, Mixed, Parking or Amenity
  description: { type: String, required: false },

  // Flats on the floor, or the number planned while none have been added yet
  totalUnits: {
    type: Number,
    required: true,
    min: 0,
  },
  totalBookedUnits: {
    type: Number,
    required: true,
    min: 0,
    default: 0,
  },
  // Detailed individual units
  units: {
    type: [UnitSchema],
    required: false,
    default: [],
  },
}, { _id: true, timestamps: true });

const FlatInfoSchema = new Schema({
  title: {
    type: String,
    required: true,
  },

  description: {
    type: String,
  },

  images: {
    type: [String],
    required: true,
  },

  totalFlats: {
    type: Number,
    required: true,
  },

  totalBookedFlats: {
    type: Number,
    required: true,
  },

  bhk: {
    type: Number,
    required: true,
  },

  totalArea: {
    type: Number,
    required: true,
  },

  video: {
    type: String,
  },
});

const buildingSchema = new Schema(
  {
    name: {
      type: String,
      required: true,
    },

    projectId: {
      type: Schema.Types.ObjectId,
      ref: "Projects",
      require: true,
    },

    // When set, this building belongs to a Row House container section rather
    // than being a top-level project section. Buildings nested under a row house
    // are NOT pushed into project.section — they are listed via the row house.
    rowHouseId: {
      type: Schema.Types.ObjectId,
      ref: "RowHouse",
      required: false,
    },

    clientId: {
      type: Schema.Types.ObjectId,
      ref: "Client",
      required: false,
    },

    description: {
      type: String,
      required: false,
    },

    // Building specifications
    totalFloors: {
      type: Number,
      required: false,
      min: 0,
    },

    totalBookedUnits: {
      type: Number,
      required: false,
      min: 0,
      default: 0,
    },

    // Floor configuration
    hasBasement: {
      type: Boolean,
      default: false,
    },

    hasGroundFloor: {
      type: Boolean,
      default: true,
    },

    images: {
      type: [String],
      required: false,
    },

    section: {
      type: [SectionSchema],
      required: false,
    },

    // New floors array with detailed floor information
    floors: {
      type: [FloorSchema],
      required: false,
      default: [],
    },

    amenities: {
      type: [AmenitiesSchema],
      required: false,
    },

    MaterialUsed: {
      type: [MaterialSchema],
      required: false,
    },

    OtherCosts: {
      type: [EmbeddedOtherCostSchema],
      required: false,
    },


    approvals: {
      type: [String], // Array of approval types/numbers
      required: false,
    },

    isActive: {
      type: Boolean,
      default: true,
    },

    isCompleted: {
      type: Boolean,
      default: false,
    },

    // Row-house houses only (buildings with rowHouseId): the customer who owns
    // this whole house. Apartment flats use floors[].units[].customerInfo instead.
    ownerInfo: {
      type: new Schema(
        {
          customerId: { type: Schema.Types.ObjectId, ref: "Customers", required: true },
          name: { type: String, required: false },
          phone: { type: String, required: false },
          email: { type: String, required: false },
          assignedAt: { type: Date, default: Date.now },
          assignedBy: { type: String, required: false },
        },
        { _id: false }
      ),
      required: false,
      default: undefined,
    },
  },
  {
    timestamps: true,
  }
);

// Add indexes for better performance
buildingSchema.index({ projectId: 1 });
buildingSchema.index({ rowHouseId: 1 });
buildingSchema.index({ 'floors.floorNumber': 1 });
buildingSchema.index({ 'floors.units.status': 1 });
buildingSchema.index({ 'floors.units.type': 1 });
// Customer ownership lookups (customer app: "my flats / my houses")
buildingSchema.index({ 'floors.units.customerInfo.customerId': 1 });
buildingSchema.index({ 'ownerInfo.customerId': 1 }, { sparse: true });

// Safe model registration to prevent data loss during redeployment
let Building: Model<any>;
try {
  // In production, always reuse existing model to prevent schema conflicts
  if (models.Building) {
    Building = models.Building;
  } else {
    Building = model("Building", buildingSchema);
  }
} catch (error) {
  // Fallback to existing model if registration fails
  Building = models.Building || model("Building", buildingSchema);
}

export { Building, FloorSchema, UnitSchema };
