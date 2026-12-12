// VendorLink and VendorInvite schema rules (Xsite-Vendor-Plan.md step 14), checked
// with validate() only: no database.
import { Types } from "mongoose";
import { linkStatus, MAX_CREDIT_DAYS, VendorLink } from "./VendorLink";
import { VendorInvite } from "./VendorInvite";

const ids = () => ({ vendorId: new Types.ObjectId(), clientId: new Types.ObjectId() });

describe("VendorLink", () => {
  it("starts active, not a favourite, with no credit", async () => {
    const link = new VendorLink(ids());
    await link.validate();
    expect(link.status).toBe("active");
    expect(link.isFavourite).toBe(false);
    expect(link.creditLimit).toBe(0);
    expect(link.orderCount).toBe(0);
  });

  it("is blocked while either side has blocked the other", async () => {
    const link = new VendorLink({ ...ids(), blockedByVendor: true });
    await link.validate();
    expect(link.status).toBe("blocked");
    link.blockedByVendor = false;
    link.blockedByClient = true;
    await link.validate();
    expect(link.status).toBe("blocked");
    link.blockedByClient = false;
    await link.validate();
    expect(link.status).toBe("active");
  });

  it("ignores a status that disagrees with the blocks", async () => {
    const link = new VendorLink({ ...ids(), status: "blocked" });
    await link.validate();
    expect(link.status).toBe("active");
  });

  it("refuses part-rupee, negative or huge credit", async () => {
    await expect(new VendorLink({ ...ids(), creditLimit: 10.5 }).validate()).rejects.toThrow(/creditLimit/);
    await expect(new VendorLink({ ...ids(), creditLimit: -1 }).validate()).rejects.toThrow(/creditLimit/);
    await expect(new VendorLink({ ...ids(), creditDays: MAX_CREDIT_DAYS + 1 }).validate()).rejects.toThrow(/creditDays/);
  });

  it("works out status from the flags", () => {
    expect(linkStatus({})).toBe("active");
    expect(linkStatus({ blockedByClient: true })).toBe("blocked");
  });

  it("allows one link per builder and shop", () => {
    const unique = VendorLink.schema.indexes().find(([fields, opts]) => fields.vendorId === 1 && fields.clientId === 1 && opts?.unique);
    expect(unique).toBeDefined();
  });
});

describe("VendorInvite", () => {
  const base = () => ({ clientId: new Types.ObjectId(), invitedBy: new Types.ObjectId(), name: "Sharma Traders" });

  it("needs a phone number or an email", async () => {
    await expect(new VendorInvite(base()).validate()).rejects.toThrow(/phone number or an email/);
    await expect(new VendorInvite({ ...base(), phone: "9876543210" }).validate()).resolves.toBeUndefined();
    await expect(new VendorInvite({ ...base(), email: "Shop@Example.com" }).validate()).resolves.toBeUndefined();
  });

  it("stores email in lower case and needs a 10-digit phone", async () => {
    const invite = new VendorInvite({ ...base(), email: "Shop@Example.com" });
    expect(invite.email).toBe("shop@example.com");
    await expect(new VendorInvite({ ...base(), phone: "98765" }).validate()).rejects.toThrow(/10 digits/);
  });
});
