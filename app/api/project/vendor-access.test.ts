// Xsite-Vendor-Plan step 4: a vendor's login token must not open any builder route.
// Runs the real GET /api/project handler and the real session checks; only the
// database lookups are replaced. No database is used.

/* eslint-disable @typescript-eslint/no-explicit-any -- in-memory Mongo mocks */
const chain = (value: unknown) => ({ select: () => chain(value), lean: async () => value });

const VENDOR_LOGIN_ID = "64b000000000000000000003";
const VENDOR_ID = "64b000000000000000000f01";
const COMPANY_A = "64b000000000000000000a01";
const PROJECT_A = "64b000000000000000000c01";

const projectQueries: unknown[] = [];

jest.mock("@/lib/db", () => ({ __esModule: true, default: jest.fn(async () => undefined) }));
jest.mock("@/lib/utils/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock("@/lib/models/Xsite/LoginUsers", () => ({
  LoginUser: {
    findById: (id: string) =>
      chain(id === VENDOR_LOGIN_ID ? { _id: VENDOR_LOGIN_ID, email: "shop@v.com", userType: "vendor", tokenVersion: 0 } : null),
  },
}));
jest.mock("@/lib/models/Xsite/Vendor", () => ({
  Vendor: { findOne: () => chain({ _id: VENDOR_ID, status: "active" }) },
}));
jest.mock("@/lib/models/Project", () => {
  const record = (q: unknown) => {
    projectQueries.push(q);
    return chain([]);
  };
  return {
    Projects: {
      find: record,
      findOne: record,
      findById: (id: string) => {
        projectQueries.push(id);
        return chain(id === PROJECT_A ? { _id: PROJECT_A, clientId: COMPANY_A } : null);
      },
    },
  };
});

import { GET } from "./route";
import { signUserToken } from "@/lib/auth/session";

const vendorToken = () => signUserToken({ _id: VENDOR_LOGIN_ID, tokenVersion: 0 });

const get = async (query: string) => {
  const res = await GET(
    new Request(`http://localhost/api/project${query}`, {
      headers: { authorization: `Bearer ${vendorToken()}` },
    }) as unknown as Parameters<typeof GET>[0]
  );
  return { status: res.status, body: (await res.json()) as any };
};

beforeEach(() => {
  process.env.JWT_SECRET = "test-jwt-secret";
  projectQueries.length = 0;
});

describe("GET /api/project with a vendor token", () => {
  it("is refused for a builder company's projects (403)", async () => {
    const { status } = await get(`?clientId=${COMPANY_A}`);
    expect(status).toBe(403);
    expect(projectQueries.filter((q) => q !== PROJECT_A)).toEqual([]); // no project data was read
  });

  it("is refused for a single project by id", async () => {
    const { status } = await get(`?clientId=${COMPANY_A}&id=${PROJECT_A}`);
    expect(status).toBe(403);
  });

  it("is refused without a company (400)", async () => {
    const { status } = await get("");
    expect(status).toBe(400);
  });
});
