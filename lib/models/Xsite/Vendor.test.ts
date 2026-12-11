import { DEFAULT_DELIVERY_RADIUS_KM, Vendor } from "./Vendor";

// Schema checks only: validateSync() and hydrate() need no database connection.
const validVendor = (overrides: Record<string, unknown> = {}) => ({
  shopName: "Shree Cement Traders",
  ownerName: "Ravi Patil",
  email: "  Ravi@ShreeTraders.in ",
  phone: "9876543210",
  address: { line: "Plot 12, MIDC", city: "Nanded", state: "Maharashtra", pincode: "431603" },
  location: { type: "Point", coordinates: [77.3, 19.15] }, // [lng, lat]
  ...overrides,
});

const errorsOf = (data: Record<string, unknown>) => Object.keys(new Vendor(data).validateSync()?.errors ?? {});

describe("Vendor model", () => {
  it("accepts a new shop and fills in the defaults", () => {
    const vendor = new Vendor(validVendor());
    expect(vendor.validateSync()).toBeUndefined();
    expect(vendor.email).toBe("ravi@shreetraders.in"); // trimmed + lowercase
    expect(vendor.status).toBe("setup"); // not live until email + GSTIN (step 3)
    expect(vendor.deliveryRadiusKm).toBe(DEFAULT_DELIVERY_RADIUS_KM);
    expect(vendor.minOrderValue).toBe(0);
    expect(vendor.deliveryCharge).toBe(0);
    expect(vendor.ratingAvg).toBe(0);
    expect(vendor.gstin).toBeUndefined(); // optional at sign-up (D3)
  });

  it("reads back what was stored", () => {
    const stored = new Vendor(validVendor({ gstin: "27aapfu0939f1zv", categories: ["Cement", "Steel"] })).toObject();
    const loaded = Vendor.hydrate(JSON.parse(JSON.stringify(stored)));
    expect(loaded.shopName).toBe("Shree Cement Traders");
    expect(loaded.gstin).toBe("27AAPFU0939F1ZV");
    expect(loaded.categories).toEqual(["Cement", "Steel"]);
    expect(loaded.location.coordinates).toEqual([77.3, 19.15]);
    expect(String(loaded._id)).toBe(String(stored._id));
  });

  it("requires the shop details builders rely on", () => {
    const missing = errorsOf({});
    for (const path of ["shopName", "ownerName", "email", "phone", "address.line", "address.city", "address.state", "address.pincode", "location"]) {
      expect(missing).toContain(path);
    }
  });

  it("checks phone and pin code formats", () => {
    expect(errorsOf(validVendor({ phone: "98765" }))).toContain("phone");
    expect(errorsOf(validVendor({ address: { ...validVendor().address, pincode: "4316" } }))).toContain("address.pincode");
  });

  it("stores location as a valid GeoJSON point [lng, lat]", () => {
    expect(errorsOf(validVendor({ location: { type: "Point", coordinates: [19.15] } }))).toContain("location.coordinates");
    expect(errorsOf(validVendor({ location: { type: "Point", coordinates: [77.3, 95] } }))).toContain("location.coordinates");
    expect(errorsOf(validVendor({ location: { type: "Polygon", coordinates: [77.3, 19.15] } }))).toContain("location.type");
  });

  it("keeps money in whole paise", () => {
    expect(errorsOf(validVendor({ minOrderValue: 500000, deliveryCharge: 15000 }))).toEqual([]);
    expect(errorsOf(validVendor({ minOrderValue: 99.5 }))).toContain("minOrderValue");
    expect(errorsOf(validVendor({ deliveryCharge: -100 }))).toContain("deliveryCharge");
  });

  it("treats a blank GSTIN as not added", () => {
    expect(new Vendor(validVendor({ gstin: "   " })).gstin).toBeUndefined();
  });

  it("only allows the three statuses", () => {
    expect(errorsOf(validVendor({ status: "pending" }))).toContain("status");
    for (const status of ["setup", "active", "suspended"]) {
      expect(errorsOf(validVendor({ status }))).toEqual([]);
    }
  });

  it("hides bank details from queries unless asked for", () => {
    expect((Vendor.schema.path("bank") as unknown as { options: { select?: boolean } }).options.select).toBe(false);
  });

  it("defines the plan's indexes", () => {
    const indexes = Vendor.schema.indexes().map(([fields, options]) => ({ fields, options }));
    expect(Vendor.schema.path("email").options.unique).toBe(true);
    expect(indexes).toContainEqual({ fields: { location: "2dsphere" }, options: expect.anything() });
    expect(indexes).toContainEqual({ fields: { status: 1, "address.city": 1 }, options: expect.anything() });
    expect(indexes).toContainEqual({
      fields: { gstin: 1 },
      options: expect.objectContaining({ unique: true, partialFilterExpression: { gstin: { $type: "string" } } }),
    });
  });
});
