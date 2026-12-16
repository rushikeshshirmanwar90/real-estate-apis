import { Document, Model, Schema, Types } from "mongoose";
import { freshModel } from "@/lib/models/freshModel";
import { PRODUCT_UNITS, type ProductUnit } from "@/lib/models/Xsite/VendorProduct";

// A material order from a builder's project to one vendor (Xsite-Vendor-Plan.md
// step 15). Everything about the products is copied in when the order is placed,
// so later price or name changes never alter an order. Money is whole paise;
// prices are per unit and exclude GST.
//
// Status moves (who makes them comes in steps 17-20 and 24):
//   requested ──► placed (an admin approves a staff request) or cancelled (declined)
//   placed ──► accepted ──► packed ──► dispatched ──► delivered ──► received
//     │           │           │            │              └──────► partially_received
//     │           │           │            └─► received / partially_received (builder confirms first)
//     │           └───────────┴─► dispatched (packing is optional)
//     ├─► rejected (vendor)
//     └─► cancelled (placed, accepted or packed)
//   partially_received ──► dispatched (vendor sends the rest) or received (shortfall closed)

export const ORDER_STATUSES = [
  "requested",
  "placed",
  "accepted",
  "rejected",
  "packed",
  "dispatched",
  "delivered",
  "partially_received",
  "received",
  "cancelled",
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const ORDER_TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  requested: ["placed", "cancelled"],
  placed: ["accepted", "rejected", "cancelled"],
  accepted: ["packed", "dispatched", "cancelled"],
  packed: ["dispatched", "cancelled"],
  dispatched: ["delivered", "received", "partially_received"],
  delivered: ["received", "partially_received"],
  partially_received: ["dispatched", "received"],
  rejected: [],
  received: [],
  cancelled: [],
};

export const canMoveOrder = (from: OrderStatus, to: OrderStatus): boolean => ORDER_TRANSITIONS[from].includes(to);

/** Orders the vendor can see (a staff request isn't an order until approved) */
export const VENDOR_VISIBLE_STATUSES: OrderStatus[] = ORDER_STATUSES.filter((s) => s !== "requested");

/** Orders still holding reserved stock at the vendor */
export const OPEN_ORDER_STATUSES: OrderStatus[] = ["placed", "accepted", "packed"];

/** Q2 in the plan: vendor delivery only for now; pickup is kept for later */
export const FULFILMENT_TYPES = ["delivery", "pickup"] as const;
export type Fulfilment = (typeof FULFILMENT_TYPES)[number];

export const PAYMENT_STATUSES = ["unpaid", "partial", "paid"] as const;
export type OrderPaymentStatus = (typeof PAYMENT_STATUSES)[number];

/** How a builder paid a shop. Payments are only recorded; no money moves through Xsite (plan A3). */
export const PAYMENT_METHODS = ["cash", "upi", "bank", "cheque", "other"] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

/** One payment to the shop: at receipt, or recorded later from the shop's account page */
export interface IPaymentEntry {
  /** paise */
  amount: number;
  method?: PaymentMethod;
  note?: string;
  /** true for the payment entered while confirming receipt */
  atReceipt?: boolean;
  at: Date;
  byUserId?: Types.ObjectId;
  byName?: string;
  /** Id of the site payment this entry came from, so it is added only once (orderSiteSync.ts) */
  ref?: string;
}

/** A site payment being saved on this order; finished or dropped by the next lock holder (orderSiteSync.ts) */
export interface IPendingSitePayment {
  id: string;
  /** paise */
  amount: number;
  projectId: Types.ObjectId;
  batchIds: Types.ObjectId[];
  at: Date;
}

export const ACTOR_TYPES = ["builder", "vendor", "admin", "system"] as const;
export type OrderActor = (typeof ACTOR_TYPES)[number];

export const MAX_ORDER_ITEMS = 50;

export interface IOrderItem {
  productId: Types.ObjectId;
  masterSku?: string;
  name: string;
  brand?: string;
  size?: string;
  hsn?: string;
  unit: ProductUnit;
  specs: Record<string, string>;
  qty: number;
  /** paise per unit, excluding GST, when the order was placed */
  priceAtOrder: number;
  gstRate: number;
  /** filled when the builder confirms receipt (step 19) */
  qtyDelivered: number;
}

export interface IOrderTotals {
  subtotal: number;
  gst: number;
  delivery: number;
  grand: number;
}

export interface IOrderAddress {
  line: string;
  city: string;
  state: string;
  pincode?: string;
  location?: { type: "Point"; coordinates: [number, number] };
  contactName?: string;
  contactPhone?: string;
}

export interface ITimelineEntry {
  status: OrderStatus;
  at: Date;
  byUserId?: Types.ObjectId;
  byType: OrderActor;
  note?: string;
}

export interface IMaterialOrder extends Document {
  orderNo: string;
  clientId: Types.ObjectId;
  projectId: Types.ObjectId;
  sectionId?: string;
  miniSectionId?: string;
  vendorId: Types.ObjectId;
  items: IOrderItem[];
  status: OrderStatus;
  fulfilment: Fulfilment;
  deliveryAddress: IOrderAddress;
  requiredBy?: Date;
  note?: string;
  totals: IOrderTotals;
  payment: {
    status: OrderPaymentStatus;
    amountPaid: number;
    commitmentDate?: Date;
    history?: IPaymentEntry[];
    pending?: IPendingSitePayment[];
  };
  timeline: ITimelineEntry[];
  dispatchInfo?: { vehicleNo?: string; driverName?: string; driverPhone?: string };
  deliveryProof?: { images: { url: string; publicId?: string }[]; receivedBy?: string; receivedAt?: Date };
  /** why it was rejected, cancelled, or a shortfall closed */
  closedReason?: string;
  /** One MaterialActivity per receipt (step 19); a short delivery can be received twice */
  materialActivityIds: Types.ObjectId[];
  /** The project's MaterialAvailable batches this order created, so later payments reach them too */
  materialBatchIds?: Types.ObjectId[];
  /** Old receipt lock: receipts now take paymentLock; kept so a receipt saved before the change is respected */
  receiveLock?: Date;
  /** One payment or receipt at a time on this order (orderLock.ts). Expires by itself. */
  paymentLock?: { token: string; until: Date };
  /** The order no longer matches its site batches (a batch deleted or untracked): payments aren't copied. For Step 11. */
  siteMismatch?: { reason: string; at: Date };
  /** The builder rated this order (step 25) */
  reviewedAt?: Date;
  /** LoginUser who placed it */
  placedBy: Types.ObjectId;
  /** The placer's account record (Client, Admin or Staff _id): push notifications go to it */
  placedByAccountId?: string;
  placedByName?: string;
  createdAt: Date;
  updatedAt: Date;
}

const wholePaise = {
  validator: (v: number) => Number.isInteger(v) && v >= 0,
  message: "{PATH} must be a whole number of paise, 0 or more",
};

const OrderItemSchema = new Schema<IOrderItem>(
  {
    productId: { type: Schema.Types.ObjectId, ref: "VendorProduct", required: true },
    masterSku: { type: String, trim: true },
    name: { type: String, required: true, trim: true, maxlength: 200 },
    brand: { type: String, trim: true },
    size: { type: String, trim: true },
    hsn: { type: String, trim: true },
    unit: { type: String, enum: PRODUCT_UNITS, required: true },
    specs: { type: Map, of: String, default: {} },
    qty: {
      type: Number,
      required: true,
      validate: { validator: (v: number) => Number.isFinite(v) && v > 0, message: "qty must be more than 0" },
    },
    priceAtOrder: { type: Number, required: true, validate: wholePaise },
    gstRate: { type: Number, required: true, min: 0, max: 40 },
    qtyDelivered: { type: Number, default: 0, min: 0 },
  },
  { _id: false }
);

const PointSchema = new Schema(
  {
    type: { type: String, enum: ["Point"], required: true },
    coordinates: {
      type: [Number],
      validate: {
        validator: (c: number[]) => c.length === 2 && Math.abs(c[0]) <= 180 && Math.abs(c[1]) <= 90,
        message: "location must be [longitude, latitude]",
      },
    },
  },
  { _id: false }
);

const MaterialOrderSchema = new Schema<IMaterialOrder>(
  {
    orderNo: { type: String, required: true, match: [/^VND-\d{4,}-\d{6,}$/, "orderNo must look like VND-0001-000001"] },
    clientId: { type: Schema.Types.ObjectId, ref: "Client", required: true },
    projectId: { type: Schema.Types.ObjectId, ref: "Projects", required: true },
    sectionId: { type: String },
    miniSectionId: { type: String },
    vendorId: { type: Schema.Types.ObjectId, ref: "Vendor", required: true },
    items: {
      type: [OrderItemSchema],
      validate: {
        validator: (v: unknown[]) => v.length >= 1 && v.length <= MAX_ORDER_ITEMS,
        message: `An order needs 1 to ${MAX_ORDER_ITEMS} items`,
      },
    },
    status: { type: String, enum: ORDER_STATUSES, default: "placed", required: true },
    fulfilment: { type: String, enum: FULFILMENT_TYPES, default: "delivery" },
    deliveryAddress: {
      type: new Schema(
        {
          line: { type: String, required: true, trim: true, maxlength: 300 },
          city: { type: String, required: true, trim: true, maxlength: 100 },
          state: { type: String, required: true, trim: true, maxlength: 100 },
          pincode: { type: String, trim: true, match: [/^\d{6}$/, "pin code must be 6 digits"] },
          location: { type: PointSchema },
          contactName: { type: String, trim: true, maxlength: 120 },
          contactPhone: { type: String, trim: true, match: [/^\d{10}$/, "phone must be 10 digits"] },
        },
        { _id: false }
      ),
      required: true,
    },
    requiredBy: { type: Date },
    note: { type: String, trim: true, maxlength: 1000 },
    totals: {
      subtotal: { type: Number, required: true, validate: wholePaise },
      gst: { type: Number, required: true, validate: wholePaise },
      delivery: { type: Number, default: 0, validate: wholePaise },
      // The totals must add up; step 17 works them out with computeOrderTotals
      grand: {
        type: Number,
        required: true,
        validate: [
          wholePaise,
          {
            validator: function (this: IMaterialOrder, v: number) {
              const t = this.totals;
              return !t || v === t.subtotal + t.gst + (t.delivery ?? 0);
            },
            message: "grand must equal subtotal + gst + delivery",
          },
        ],
      },
    },
    payment: {
      status: { type: String, enum: PAYMENT_STATUSES, default: "unpaid" },
      amountPaid: {
        type: Number,
        default: 0,
        validate: [
          wholePaise,
          {
            validator: function (this: IMaterialOrder, v: number) {
              return !this.totals || v <= this.totals.grand;
            },
            message: "amountPaid can't be more than the order total",
          },
        ],
      },
      commitmentDate: { type: Date },
      history: {
        type: [
          new Schema<IPaymentEntry>(
            {
              amount: { type: Number, required: true, min: 1, validate: wholePaise },
              method: { type: String, enum: PAYMENT_METHODS },
              note: { type: String, trim: true, maxlength: 300 },
              atReceipt: { type: Boolean },
              at: { type: Date, required: true, default: () => new Date() },
              byUserId: { type: Schema.Types.ObjectId, ref: "LoginUser" },
              byName: { type: String, trim: true, maxlength: 120 },
              ref: { type: String },
            },
            { _id: false }
          ),
        ],
        default: [],
      },
      pending: {
        type: [
          new Schema<IPendingSitePayment>(
            {
              id: { type: String, required: true },
              amount: { type: Number, required: true },
              projectId: { type: Schema.Types.ObjectId, required: true },
              batchIds: { type: [{ type: Schema.Types.ObjectId }], default: [] },
              at: { type: Date, required: true },
            },
            { _id: false }
          ),
        ],
        default: undefined,
      },
    },
    timeline: {
      type: [
        new Schema<ITimelineEntry>(
          {
            status: { type: String, enum: ORDER_STATUSES, required: true },
            at: { type: Date, required: true, default: () => new Date() },
            byUserId: { type: Schema.Types.ObjectId, ref: "LoginUser" },
            byType: { type: String, enum: ACTOR_TYPES, required: true },
            note: { type: String, trim: true, maxlength: 500 },
          },
          { _id: false }
        ),
      ],
      default: [],
    },
    dispatchInfo: {
      type: new Schema(
        {
          vehicleNo: { type: String, trim: true, uppercase: true, maxlength: 20 },
          driverName: { type: String, trim: true, maxlength: 120 },
          driverPhone: { type: String, trim: true, match: [/^\d{10}$/, "driver phone must be 10 digits"] },
        },
        { _id: false }
      ),
    },
    deliveryProof: {
      type: new Schema(
        {
          images: { type: [{ url: { type: String, required: true }, publicId: String, _id: false }], default: [] },
          receivedBy: { type: String, trim: true, maxlength: 120 },
          receivedAt: { type: Date },
        },
        { _id: false }
      ),
    },
    closedReason: { type: String, trim: true, maxlength: 500 },
    materialActivityIds: { type: [{ type: Schema.Types.ObjectId, ref: "MaterialActivity" }], default: [] },
    materialBatchIds: { type: [{ type: Schema.Types.ObjectId }], default: [] },
    receiveLock: { type: Date },
    paymentLock: { type: new Schema({ token: { type: String, required: true }, until: { type: Date, required: true } }, { _id: false }) },
    siteMismatch: { type: new Schema({ reason: { type: String }, at: { type: Date } }, { _id: false }) },
    reviewedAt: { type: Date },
    placedBy: { type: Schema.Types.ObjectId, ref: "LoginUser", required: true },
    placedByAccountId: { type: String },
    placedByName: { type: String, trim: true, maxlength: 120 },
  },
  { timestamps: true }
);

MaterialOrderSchema.index({ orderNo: 1 }, { unique: true });
MaterialOrderSchema.index({ clientId: 1, status: 1, createdAt: -1 });
MaterialOrderSchema.index({ vendorId: 1, status: 1, createdAt: -1 });
MaterialOrderSchema.index({ projectId: 1, createdAt: -1 });

// freshModel: a server running since before a schema change picks up the new fields
const MaterialOrder = freshModel<IMaterialOrder>("MaterialOrder", MaterialOrderSchema);

export { MaterialOrder };
