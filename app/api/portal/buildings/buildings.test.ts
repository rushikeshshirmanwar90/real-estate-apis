/* eslint-disable @typescript-eslint/no-explicit-any -- loose test payloads */
// Owner portal: floors, flats and sending flats on WhatsApp, against a throwaway MongoDB.
// WA Hub is replaced by a fake fetch, so nothing is sent.
jest.mock("@/lib/redis", () => ({ client: null }));
jest.mock("@/lib/db", () => ({ __esModule: true, default: jest.fn(async () => undefined) }));
jest.mock("@/lib/utils/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import { NextRequest } from "next/server";
import { Types } from "mongoose";
import { signUserToken } from "@/lib/auth/session";
import { Building } from "@/lib/models/Building";
import { Projects } from "@/lib/models/Project";
import * as ClientModels from "@/lib/models/super-admin/Client";
import { MiniSection } from "@/lib/models/Xsite/mini-section";
import { Customer } from "@/lib/models/users/Customer";
import { LoginUser } from "@/lib/models/Xsite/LoginUsers";
import { clearTestDatabase, pauseAfterRead, startTestDatabase, stopTestDatabase } from "@/lib/testing/replSetDb";
import * as building from "./[buildingId]/route";
import * as floors from "./[buildingId]/floors/route";
import * as units from "./[buildingId]/units/route";
import { GET as recipients } from "../whatsapp/recipients/route";
import { POST as send } from "../whatsapp/send/route";
import { GET as status } from "../whatsapp/status/route";

const oid = () => new Types.ObjectId();
let owner: string, stranger: string, company: Types.ObjectId, projectId: Types.ObjectId, id: string;

const call = async (handler: any, method: string, token: string, body?: any, query = "") => {
  const req = new NextRequest(`http://localhost/x${query}`, {
    method,
    headers: { authorization: `Bearer ${token}` },
    ...(body && { body: JSON.stringify(body) }),
  });
  const res = await handler(req, { params: Promise.resolve({ buildingId: id }) });
  const json = await res.json();
  return { status: res.status, data: json.data, message: json.message };
};
const raw = () => Building.collection.findOne({ _id: new Types.ObjectId(id) }) as Promise<any>;
const twoFloors = async () =>
  (await call(floors.POST, "POST", owner, { from: 1, to: 2, layouts: [{ count: 2, type: "2BHK", area: 1050, price: 6500000 }, { count: 1, type: "3BHK", area: 1400 }] })).data;

const login = async (email: string) => {
  const _id = oid(), clientId = oid();
  await LoginUser.collection.insertOne({ _id, email, userType: "clients", tokenVersion: 0 } as any);
  await (ClientModels as any).Client.collection.insertOne({ _id: clientId, email, name: email, phoneNumber: email } as any);
  return { token: signUserToken({ _id }), clientId };
};

beforeAll(async () => {
  process.env.JWT_SECRET = "test-jwt-secret";
  await startTestDatabase();
}, 60_000);
afterAll(stopTestDatabase);

beforeEach(async () => {
  await clearTestDatabase();
  const a = await login("owner@a.in");
  const b = await login("owner@b.in");
  [owner, stranger, company, projectId] = [a.token, b.token, a.clientId, oid()];
  await Projects.collection.insertOne({ _id: projectId, name: "Shivai Heights", clientId: company, city: "Nanded", images: ["https://img.test/site.jpg"] } as any);
  id = String((await Building.create({ name: "Tower A", projectId, clientId: company, totalFloors: 5 }))._id);
  Object.assign(process.env, { WA_HUB_URL: "http://hub.test", WA_HUB_API_KEY: "k", WHATSAPP_CLIENT_IDS: String(company) });
});

it("adds a range of floors with numbered flats and keeps the totals", async () => {
  const data = await twoFloors();
  expect(data.floors.map((f: any) => [f.floorName, f.units.map((u: any) => u.unitNumber)])).toEqual([
    ["1st Floor", ["101", "102", "103"]],
    ["2nd Floor", ["201", "202", "203"]],
  ]);
  const doc = await raw();
  expect(doc.floors[0]).toMatchObject({ totalUnits: 3, totalBookedUnits: 0 });
  expect(doc.floors[0].units[0]).toMatchObject({ price: 6500000, status: "Available" });
  expect(doc.totalFloors).toBe(2);
  expect((await call(floors.POST, "POST", owner, { from: 2, to: 3 })).status).toBe(409);
  expect((await call(floors.POST, "POST", owner, { from: -1, to: 0, layouts: [{ count: 1, type: "1BHK", area: 1 }] })).status).toBe(400);
});

it("counts the building's own slabs, including ones added later", async () => {
  const slabs = async () => (await call(building.GET, "GET", owner)).data.slabs;
  expect(await slabs()).toBe(5); // no stages: the count saved with the building
  const stage = (name: string, sectionId = id) => ({ name, sectionId });
  await MiniSection.collection.insertMany([stage("Foundation"), stage("Slab 1"), stage("2nd Slab"), stage("Terrace"), stage("Slab 9", String(oid()))] as any);
  await MiniSection.collection.insertOne({ name: "Third Slab", mainSectionDetails: { sectionId: id } } as any);
  expect(await slabs()).toBe(3);
  expect((await twoFloors()).slabs).toBe(3);
});

it("sets up a whole building, then only adds what is missing", async () => {
  const setup = (body: any) => call(floors.PUT, "PUT", owner, { hasBasement: true, hasGroundFloor: true, upperFloors: 2, ...body });
  const first = await setup({ description: "East wing" });
  expect(first.data.floors.map((f: any) => [f.floorNumber, f.floorName, f.floorType])).toEqual([
    [-1, "Basement", "Parking"],
    [0, "Ground Floor", "Commercial"],
    [1, "1st Floor", "Residential"],
    [2, "2nd Floor", "Residential"],
  ]);
  expect(first.data).toMatchObject({ totalFloors: 2, hasBasement: true, description: "East wing" });
  const again = await setup({ hasBasement: false, upperFloors: 3 });
  expect(again.data.floors.map((f: any) => f.floorNumber)).toEqual([-1, 0, 1, 2, 3]);
  expect(again.data.floors[0]._id).toBe(first.data.floors[0]._id);
  expect(again.data).toMatchObject({ totalFloors: 3, hasBasement: true });
  expect((await setup({ upperFloors: 1.5 })).status).toBe(400);
});

it("adds and edits one floor, keeping its planned flats until real ones are added", async () => {
  const add = (body: any) => call(floors.POST, "POST", owner, body);
  const res = await add({ floorNumber: 4, floorName: "Sky Deck", floorType: "Amenity", totalUnits: 8, description: "Pool" });
  const id4 = res.data.floors[0]._id;
  expect(res.status).toBe(201);
  expect((await add({ floorNumber: 4 })).status).toBe(409);
  expect((await add({ floorNumber: 5, floorType: "Nope" })).status).toBe(400);
  await add({ floorNumber: 5 });
  await call(floors.PATCH, "PATCH", owner, { floorId: id4, floorType: "Mixed" });
  expect((await raw()).floors[0]).toMatchObject({ floorName: "Sky Deck", floorType: "Mixed", totalUnits: 8, description: "Pool" });
  const u = (await call(units.POST, "POST", owner, { floorId: id4, layouts: [{ count: 2, type: "1BHK", area: 500, description: "Corner" }] })).data.floors[0].units;
  expect((await raw()).floors[0]).toMatchObject({ totalUnits: 2, units: [{ description: "Corner" }, {}] });
  await call(units.DELETE, "DELETE", owner, { unitIds: u.map((x: any) => x._id) });
  expect((await raw()).floors[0].totalUnits).toBe(0);
});

it("adds one flat with its own number, status and buyer", async () => {
  const f = (await twoFloors()).floors[0];
  const add = (unit: any) => call(units.POST, "POST", owner, { floorId: f._id, unit });
  const res = await add({ unitNumber: "A-1", type: "Shop", area: 300, status: "Sold", buyer: { name: "Asha" } });
  expect(res.status).toBe(201);
  const doc = await raw();
  expect(doc.floors[0].units[3]).toMatchObject({ unitNumber: "A-1", status: "Booked", sold: true, customerInfo: { name: "Asha" } });
  expect(doc).toMatchObject({ totalBookedUnits: 1 });
  expect((await add({ unitNumber: "A-1", type: "Shop", area: 300 })).status).toBe(409);
  expect((await add({ unitNumber: "A-2", type: "Shop", area: 300, buyer: { name: "Asha" } })).status).toBe(400);
  for (const bad of [{ type: "Shop", area: 1 }, { unitNumber: "x", area: 1 }, { unitNumber: "x", type: "Shop" }]) expect((await add(bad)).status).toBe(400);
});

it("never reuses a flat number after a delete", async () => {
  const f = (await twoFloors()).floors[0];
  await call(units.DELETE, "DELETE", owner, { unitIds: [f.units[0]._id] });
  const res = await call(units.POST, "POST", owner, { floorId: f._id, layouts: [{ count: 1, type: "1BHK", area: 600 }] });
  expect(res.data.floors[0].units.map((u: any) => u.unitNumber)).toEqual(["102", "103", "104"]);
});

it("saves details and a buyer, counts the booking, and frees the flat again", async () => {
  const u = (await twoFloors()).floors[0].units[0];
  const patch = (changes: any) => call(units.PATCH, "PATCH", owner, { unitIds: [u._id], changes });
  const res = await patch({ status: "Sold", facing: "East", bathrooms: 2, buyer: { name: "Asha", phone: "9876543210", email: "" }, images: ["https://img.test/1.jpg"] });
  expect(res.status).toBe(200);
  let doc = await raw();
  expect(doc.totalBookedUnits).toBe(1);
  expect(doc.floors[0].units[0]).toMatchObject({ status: "Booked", sold: true, facing: "East", bathrooms: 2, price: 6500000, customerInfo: { name: "Asha" } });
  expect(doc.floors[0].units[0].bookingDate).toBeInstanceOf(Date);

  expect((await patch({ status: "Available" })).status).toBe(409);
  expect((await call(units.DELETE, "DELETE", owner, { unitIds: [u._id] })).status).toBe(409);
  expect((await patch({ status: "Available", buyer: null, facing: null })).status).toBe(200);
  doc = await raw();
  expect(doc.totalBookedUnits).toBe(0);
  expect(doc.floors[0].units[0].customerInfo?.name ?? null).toBeNull();
  expect(doc.floors[0].units[0]).not.toHaveProperty("facing");
  expect(doc.floors[0].units[0]).not.toHaveProperty("bookingDate");
  // A flat with no buyer can be booked again
  expect((await patch({ status: "Booked", buyer: { name: "Ravi" } })).status).toBe(200);
});

it("changes many flats together, or none", async () => {
  const data = await twoFloors();
  const ids = data.floors.flatMap((f: any) => f.units.map((u: any) => u._id));
  await call(units.PATCH, "PATCH", owner, { unitIds: ids, changes: { price: 7000000 } });
  await call(units.PATCH, "PATCH", owner, { unitIds: [ids[5]], changes: { status: "Booked", buyer: { name: "Asha" } } });
  expect((await call(units.PATCH, "PATCH", owner, { unitIds: ids, changes: { price: 1, status: "Available" } })).status).toBe(409);
  const prices = (await raw()).floors.flatMap((f: any) => f.units.map((u: any) => u.price));
  expect(new Set(prices)).toEqual(new Set([7000000]));
});

it("protects flats linked to a customer login, but lets details change", async () => {
  const u = (await twoFloors()).floors[0].units[0];
  const customerId = String(oid());
  await Building.collection.updateOne(
    { _id: new Types.ObjectId(id) },
    { $set: { "floors.0.units.0.customerInfo": { customerId, name: "Asha", finalPrice: 5 }, "floors.0.units.0.status": "Booked", "floors.0.units.0.sold": true } }
  );
  const patch = (changes: any) => call(units.PATCH, "PATCH", owner, { unitIds: [u._id], changes });
  expect((await patch({ buyer: null })).status).toBe(409);
  expect((await patch({ status: "Reserved" })).status).toBe(409);
  expect((await patch({ price: 1, status: "Sold" })).status).toBe(200);
  expect((await raw()).floors[0].units[0].customerInfo).toMatchObject({ customerId, finalPrice: 5 });
});

it("refuses bad values and duplicate numbers", async () => {
  const [u] = (await twoFloors()).floors[0].units;
  for (const changes of [{ area: 0 }, { price: -1 }, { type: "9BHK" }, { status: "Gone" }, { images: ["javascript:alert(1)"] }, { bathrooms: 1.5 }, {}])
    expect((await call(units.PATCH, "PATCH", owner, { unitIds: [u._id], changes })).status).toBe(400);
  expect((await call(units.PATCH, "PATCH", owner, { unitIds: [u._id], changes: { unitNumber: "102" } })).status).toBe(409);
});

it("hides another company's building", async () => {
  const f = (await twoFloors()).floors[0];
  expect((await call(building.GET, "GET", owner)).status).toBe(200);
  expect((await call(building.GET, "GET", stranger)).status).toBe(404);
  expect((await call(floors.DELETE, "DELETE", stranger, undefined, `?floorId=${f._id}`)).status).toBe(404);
  expect((await call(units.DELETE, "DELETE", stranger, { unitIds: [f.units[0]._id] })).status).toBe(404);
  expect((await call(building.GET, "GET", "nope")).status).toBe(401);
});

it("refuses to save over a change made at the same moment", async () => {
  const f = (await twoFloors()).floors[0];
  const gate = pauseAfterRead("Building");
  const slow = call(units.PATCH, "PATCH", owner, { unitIds: [f.units[2]._id], changes: { price: 1 } });
  await gate.reached;
  const del = await call(units.DELETE, "DELETE", owner, { unitIds: [f.units[0]._id] });
  gate.open();
  expect(del.status).toBe(200);
  expect((await slow).status).toBe(409);
  expect((await raw()).floors[0].units.map((u: any) => u.unitNumber)).toEqual(["102", "103"]);
});

describe("WhatsApp", () => {
  const requestId = "3f2b8a52-9a0f-4c11-8f3e-0c5b1d2e3f40";
  let fetchMock: jest.SpyInstance;
  beforeEach(() => {
    fetchMock = jest.spyOn(global, "fetch").mockImplementation(async () => new Response(JSON.stringify({ id: requestId, total: 1 })));
  });
  afterEach(() => fetchMock.mockRestore());
  const body = async (extra = {}) => {
    const u = (await twoFloors()).floors[0].units[0];
    return { requestId, buildingId: id, unitIds: [u._id], message: "Hi {{name}}", recipients: [{ phone: "9876543210" }], ...extra };
  };

  it("sends for an allowed company only", async () => {
    const b = await body({ imageUrl: "https://img.test/site.jpg" });
    expect((await call(send, "POST", owner, b)).status).toBe(201);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("http://hub.test/api/integrations/portal/campaigns");
    expect(JSON.parse(init.body)).toMatchObject({ requestId, clientId: String(company), imageUrl: "https://img.test/site.jpg", recipients: [{ phone: "9876543210", vars: { name: "there" } }] });

    fetchMock.mockClear();
    expect((await call(send, "POST", stranger, b)).status).toBe(403);
    expect((await call(recipients, "GET", stranger)).status).toBe(403);
    expect((await call(status, "GET", stranger)).data).toEqual({ enabled: false });
    process.env.WHATSAPP_CLIENT_IDS = "";
    expect((await call(send, "POST", owner, b)).status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("only sends this project's photos, within the length limit", async () => {
    const b = await body();
    expect((await call(send, "POST", owner, { ...b, imageUrl: "https://evil.test/x.jpg" })).status).toBe(400);
    expect((await call(send, "POST", owner, { ...b, imageUrl: "https://img.test/site.jpg", message: "x".repeat(1025) })).status).toBe(400);
    expect((await call(send, "POST", owner, { ...b, recipients: [] })).status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("lists this company's people once each", async () => {
    const u = (await twoFloors()).floors[0].units[0];
    await call(units.PATCH, "PATCH", owner, { unitIds: [u._id], changes: { status: "Booked", buyer: { name: "Asha", phone: "+91 98765 43210" } } });
    await Customer.collection.insertMany([
      { firstName: "Asha", lastName: "P", phoneNumber: "9876543210", email: "a@a.in", clientId: company },
      { firstName: "Other", lastName: "Co", phoneNumber: "9000000000", email: "o@a.in", clientId: oid() },
    ] as any);
    const res = await call(recipients, "GET", owner);
    expect(res.data.map((p: any) => p.name)).toEqual(["Asha"]);
  });
});
