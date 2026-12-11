import { LOGIN_USER_TYPES, LoginUser } from "./LoginUsers";

// Schema validation only: validateSync() needs no database connection.
describe("LoginUser userType", () => {
  it("accepts a vendor account (Xsite-Vendor-Plan step 1)", () => {
    const doc = new LoginUser({ email: "shop@example.com", userType: "vendor" });
    expect(doc.validateSync()).toBeUndefined();
  });

  it("still accepts every existing account type", () => {
    for (const userType of ["admin", "users", "clients", "staff", "customer"]) {
      const doc = new LoginUser({ email: `${userType}@example.com`, userType });
      expect(doc.validateSync()).toBeUndefined();
    }
  });

  it("rejects an unknown account type", () => {
    const doc = new LoginUser({ email: "x@example.com", userType: "supplier" });
    expect(doc.validateSync()?.errors.userType).toBeDefined();
  });

  it("lists vendor alongside the existing types", () => {
    expect(LOGIN_USER_TYPES).toEqual(["admin", "users", "clients", "staff", "customer", "vendor"]);
  });
});
