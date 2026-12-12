// Invite linking, order totals and blocks on VendorLink (Xsite-Vendor-Plan.md
// step 14), with the database calls replaced by jest mocks.

/* eslint-disable @typescript-eslint/no-explicit-any -- Mongo mocks */
jest.mock("@/lib/db", () => ({ __esModule: true, default: jest.fn(async () => undefined) }));
jest.mock("@/lib/utils/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

import { VendorInvite } from "@/lib/models/Xsite/VendorInvite";
import { VendorLink } from "@/lib/models/Xsite/VendorLink";
import { appDownloadUrl, joinInvitesForVendor, normalizeIndianMobile, orderBlock, recordOrderOnLink } from "./vendorLinks";

const lean = (value: unknown) => {
  const q: any = { select: () => q, lean: async () => value };
  return q;
};

afterEach(() => jest.restoreAllMocks());

describe("normalizeIndianMobile", () => {
  it.each([
    ["9876543210", "9876543210"],
    ["+91 98765 43210", "9876543210"],
    ["919876543210", "9876543210"],
    ["098765-43210", "9876543210"],
    [9876543210, "9876543210"],
  ])("accepts %p", (input, out) => expect(normalizeIndianMobile(input)).toBe(out));

  it.each([["12345"], ["5876543210"], ["98765432101"], [""], [null], [{}]])("refuses %p", (input) =>
    expect(normalizeIndianMobile(input)).toBeNull()
  );
});

describe("appDownloadUrl", () => {
  const saved = process.env.XSITE_APP_URL;
  afterEach(() => (saved === undefined ? delete process.env.XSITE_APP_URL : (process.env.XSITE_APP_URL = saved)));

  it("defaults to the Play Store and can be overridden", () => {
    delete process.env.XSITE_APP_URL;
    expect(appDownloadUrl()).toContain("com.codewithrushi.xsite");
    process.env.XSITE_APP_URL = "https://xsite.example/app";
    expect(appDownloadUrl()).toBe("https://xsite.example/app");
  });
});

describe("joinInvitesForVendor", () => {
  it("makes the shop a favourite for every builder that invited it, and marks the invites joined", async () => {
    const find = jest.spyOn(VendorInvite, "find").mockReturnValue(lean([{ _id: "i1", clientId: "c1" }, { _id: "i2", clientId: "c2" }]));
    const updateMany = jest.spyOn(VendorInvite, "updateMany").mockResolvedValue({} as any);
    const upsert = jest.spyOn(VendorLink, "updateOne").mockResolvedValue({} as any);

    await expect(joinInvitesForVendor({ _id: "v1", phone: "9876543210", email: "Shop@Example.com" })).resolves.toBe(2);

    expect(find).toHaveBeenCalledWith({ status: "sent", $or: [{ phone: "9876543210" }, { email: "shop@example.com" }] });
    expect(upsert).toHaveBeenCalledTimes(2);
    expect(upsert).toHaveBeenCalledWith(
      { vendorId: "v1", clientId: "c1" },
      { $set: { isFavourite: true }, $setOnInsert: { source: "invite" } },
      expect.objectContaining({ upsert: true })
    );
    expect(updateMany).toHaveBeenCalledWith(
      { _id: { $in: ["i1", "i2"] }, status: "sent" },
      { $set: expect.objectContaining({ status: "joined", vendorId: "v1" }) }
    );
  });

  it("does nothing when nobody invited the shop", async () => {
    jest.spyOn(VendorInvite, "find").mockReturnValue(lean([]));
    const upsert = jest.spyOn(VendorLink, "updateOne");
    await expect(joinInvitesForVendor({ _id: "v1", phone: "9876543210" })).resolves.toBe(0);
    expect(upsert).not.toHaveBeenCalled();
  });

  it("never throws, so going live can't fail because of an invite", async () => {
    jest.spyOn(VendorInvite, "find").mockImplementation(() => {
      throw new Error("db down");
    });
    await expect(joinInvitesForVendor({ _id: "v1", phone: "9876543210" })).resolves.toBe(0);
  });

  it("retries once when two requests create the same link", async () => {
    jest.spyOn(VendorInvite, "find").mockReturnValue(lean([{ _id: "i1", clientId: "c1" }]));
    jest.spyOn(VendorInvite, "updateMany").mockResolvedValue({} as any);
    const upsert = jest
      .spyOn(VendorLink, "updateOne")
      .mockRejectedValueOnce(Object.assign(new Error("dup"), { code: 11000 }))
      .mockResolvedValue({} as any);
    await expect(joinInvitesForVendor({ _id: "v1", email: "a@b.com" })).resolves.toBe(1);
    expect(upsert).toHaveBeenCalledTimes(2);
  });
});

describe("orderBlock", () => {
  it.each([
    [null, null],
    [{ blockedByClient: false, blockedByVendor: false }, null],
    [{ blockedByClient: true }, "builder"],
    [{ blockedByVendor: true }, "vendor"],
    [{ blockedByClient: true, blockedByVendor: true }, "vendor"],
  ])("link %p → %p", async (link, expected) => {
    jest.spyOn(VendorLink, "findOne").mockReturnValue(lean(link));
    await expect(orderBlock("v1", "c1")).resolves.toBe(expected);
  });
});

describe("recordOrderOnLink", () => {
  it("adds the order to the totals, creating the link on a first order", async () => {
    const at = new Date("2026-12-12T10:00:00Z");
    const update = jest.spyOn(VendorLink, "updateOne").mockResolvedValue({} as any);
    await recordOrderOnLink("v1", "c1", 125_000.4, at);
    expect(update).toHaveBeenNthCalledWith(
      1,
      { vendorId: "v1", clientId: "c1" },
      { $inc: { orderCount: 1, totalValue: 125_000 }, $set: { lastOrderAt: at }, $setOnInsert: { source: "order" } },
      expect.objectContaining({ upsert: true })
    );
    // First order date, only when not set yet (e.g. a link made by an invite)
    expect(update).toHaveBeenNthCalledWith(2, { vendorId: "v1", clientId: "c1", firstOrderAt: { $exists: false } }, { $set: { firstOrderAt: at } });
  });
});
