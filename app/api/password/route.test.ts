// POST /api/password for a vendor: the password goes on LoginUser only, and no
// company/staff/customer record is touched. No database is used.

type LoginRow = { _id: string; email: string; userType: string; tokenVersion?: number };
const loginUsers: Record<string, LoginRow> = {};
const roleUpdates: string[] = [];
const loginUserUpdates: Array<{ password: string }> = [];

const lean = (value: unknown) => ({ lean: async () => value });
const roleModel = (name: string) => ({
  findOneAndUpdate: jest.fn(async () => {
    roleUpdates.push(name);
    return null;
  }),
  exists: jest.fn(async () => null),
});

// Invites are claimed on go-live (step 14); tested in vendorLinks.test.ts
jest.mock("@/lib/services/vendorLinks", () => ({ claimInvitesForVendor: jest.fn(async () => 0) }));
jest.mock("@/lib/db", () => ({ __esModule: true, default: jest.fn(async () => undefined) }));
jest.mock("@/lib/utils/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock("@/lib/utils/transaction-helper", () => ({
  withOptionalTransaction: (op: (session?: unknown) => Promise<unknown>) => op(undefined),
}));
jest.mock("@/lib/models/users/Admin", () => ({ Admin: roleModel("Admin") }));
jest.mock("@/lib/models/users/Staff", () => ({ Staff: roleModel("Staff") }));
jest.mock("@/lib/models/users/Customer", () => ({ Customer: roleModel("Customer") }));
jest.mock("@/lib/models/super-admin/Client", () => ({ Client: roleModel("Client") }));
const markVendorEmailVerified = jest.fn(async (email: string) => ({ status: email ? "active" : "setup", wentLive: true }));
jest.mock("@/lib/services/vendorService", () => ({
  markVendorEmailVerified: (email: string) => markVendorEmailVerified(email),
}));
jest.mock("@/lib/models/Xsite/LoginUsers", () => ({
  LoginUser: {
    findOne: ({ email }: { email: string }) => lean(loginUsers[email] ?? null),
    findById: (id: string) => lean(Object.values(loginUsers).find((u) => u._id === id) ?? null),
    findOneAndUpdate: ({ email }: { email: string }, update: { password: string }) => {
      loginUserUpdates.push(update);
      const user = loginUsers[email];
      return lean(user ? { ...user, password: update.password, tokenVersion: (user.tokenVersion ?? 0) + 1 } : null);
    },
  },
}));

import { POST } from "./route";
import { signResetToken } from "@/lib/auth/session";

const VENDOR_EMAIL = "shop@example.com";
const post = (body: unknown) =>
  POST(
    new Request("http://localhost/api/password", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }) as unknown as Parameters<typeof POST>[0]
  );

beforeEach(() => {
  process.env.JWT_SECRET = "test-jwt-secret";
  roleUpdates.length = 0;
  loginUserUpdates.length = 0;
  markVendorEmailVerified.mockClear();
  loginUsers[VENDOR_EMAIL] = { _id: "64b000000000000000000f01", email: VENDOR_EMAIL, userType: "vendor", tokenVersion: 0 };
});

describe("POST /api/password for a vendor", () => {
  it("sets the password on LoginUser only and returns a login token", async () => {
    const res = await post({ resetToken: signResetToken(VENDOR_EMAIL), password: "Shop@1234" });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.token).toEqual(expect.any(String));
    expect(body.user).toMatchObject({ email: VENDOR_EMAIL, userType: "vendor" });
    expect(roleUpdates).toEqual([]); // no Admin / Client / Staff / Customer write
    expect(loginUserUpdates).toHaveLength(1);
    expect(loginUserUpdates[0].password).toEqual(expect.any(String));
    expect(loginUserUpdates[0].password).not.toBe("Shop@1234"); // stored hashed
  });

  it("marks the vendor's email verified and returns the vendor status (step 3)", async () => {
    const res = await post({ resetToken: signResetToken(VENDOR_EMAIL), password: "Shop@1234" });
    const body = await res.json();
    expect(markVendorEmailVerified).toHaveBeenCalledWith(VENDOR_EMAIL);
    expect(body.user.status).toBe("active");
  });

  it("keeps the new password even if marking the email verified fails", async () => {
    markVendorEmailVerified.mockRejectedValueOnce(new Error("db down"));
    const res = await post({ resetToken: signResetToken(VENDOR_EMAIL), password: "Shop@1234" });
    expect(res.status).toBe(200);
    expect(loginUserUpdates).toHaveLength(1);
  });

  it("does not touch vendor records for other account types", async () => {
    loginUsers["staff@a.com"] = { _id: "64b000000000000000000f02", email: "staff@a.com", userType: "staff", tokenVersion: 0 };
    await post({ resetToken: signResetToken("staff@a.com"), password: "Shop@1234" });
    expect(markVendorEmailVerified).not.toHaveBeenCalled();
  });

  it("still needs the email-verified reset token", async () => {
    markVendorEmailVerified.mockClear();
    const res = await post({ email: VENDOR_EMAIL, password: "Shop@1234" });
    expect(res.status).toBe(401);
    expect(loginUserUpdates).toHaveLength(0);
  });
});
