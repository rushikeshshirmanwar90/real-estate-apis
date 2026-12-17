// requestId on routes that write money (plan step 9): a request sent twice is
// done once, and the second answer repeats the first.
jest.mock("@/lib/db", () => ({ __esModule: true, default: async () => undefined }));

import { NextRequest, NextResponse } from "next/server";
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from "@/lib/testing/replSetDb";
import { MoneyRequest } from "@/lib/models/Xsite/MoneyRequest";
import { withRequestId } from "./requestLog";

const post = (body: unknown, headers: Record<string, string> = {}) =>
  new NextRequest("http://localhost/api/x", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

let runs = 0;
let next: () => Promise<NextResponse> = async () => NextResponse.json({ success: true, n: ++runs }, { status: 200 });
const handler = withRequestId("x", async (req: NextRequest) => {
  await req.json().catch(() => null); // the handler still reads its own body
  return next();
});

beforeAll(async () => {
  await startTestDatabase();
  await MoneyRequest.syncIndexes();
}, 120000);
afterAll(stopTestDatabase);
beforeEach(async () => {
  await clearTestDatabase();
  runs = 0;
  next = async () => NextResponse.json({ success: true, n: ++runs }, { status: 200 });
});

describe("withRequestId", () => {
  it("without a requestId, runs every time", async () => {
    await handler(post({ clientId: "c1" }));
    await handler(post({ clientId: "c1" }));
    expect(runs).toBe(2);
  });

  it("with the same requestId, runs once and repeats the first answer", async () => {
    const a = await handler(post({ clientId: "c1", requestId: "r1" }));
    const b = await handler(post({ clientId: "c1", requestId: "r1" }));
    expect(runs).toBe(1);
    expect(b.status).toBe(200);
    expect(await b.json()).toEqual(await a.json());
    expect(b.headers.get("x-idempotent-replay")).toBe("true");
  });

  it("two at the same moment: one runs, the other gets 'still being saved' (409), then the first answer", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    next = async () => {
      await gate;
      return NextResponse.json({ success: true, n: ++runs });
    };
    const first = handler(post({ clientId: "c1", requestId: "r2" }));
    await new Promise((r) => setTimeout(r, 100));
    const second = await handler(post({ clientId: "c1", requestId: "r2" }));
    expect(second.status).toBe(409);
    release();
    expect((await first).status).toBe(200);
    const third = await handler(post({ clientId: "c1", requestId: "r2" }));
    expect(third.status).toBe(200);
    expect(runs).toBe(1);
  });

  it("a different company or route may use the same requestId", async () => {
    await handler(post({ clientId: "c1", requestId: "r3" }));
    await handler(post({ clientId: "c2", requestId: "r3" }));
    expect(runs).toBe(2);
  });

  it("a refused request (4xx) saved nothing, so the same requestId can be sent again", async () => {
    next = async () => NextResponse.json({ success: false }, { status: 409 });
    expect((await handler(post({ clientId: "c1", requestId: "r4" }))).status).toBe(409);
    next = async () => NextResponse.json({ success: true, n: ++runs });
    expect((await handler(post({ clientId: "c1", requestId: "r4" }))).status).toBe(200);
    expect(runs).toBe(1);
  });

  it("a crash (5xx or error) may have saved money, so a repeat is stopped, not run again", async () => {
    next = async () => {
      throw new Error("boom");
    };
    await expect(handler(post({ clientId: "c1", requestId: "r5" }))).rejects.toThrow("boom");
    next = async () => NextResponse.json({ success: true, n: ++runs });
    const again = await handler(post({ clientId: "c1", requestId: "r5" }));
    expect(again.status).toBe(409);
    expect((await again.json()).error).toMatch(/may have been saved/i);
    expect(runs).toBe(0);
  });

  it("the saved answer is not repeated to another sign-in", async () => {
    await handler(post({ clientId: "c1", requestId: "r7" }, { authorization: "Bearer one" }));
    const other = await handler(post({ clientId: "c1", requestId: "r7" }, { authorization: "Bearer two" }));
    expect(other.status).toBe(409);
    expect((await other.json()).code).toBe("REQUEST_OTHER_SESSION");
    const same = await handler(post({ clientId: "c1", requestId: "r7" }, { authorization: "Bearer one" }));
    expect(same.status).toBe(200);
    expect(runs).toBe(1);
  });

  it("a request left 'pending' for minutes was cut off: a repeat is stopped, not run again", async () => {
    await handler(post({ clientId: "c1", requestId: "r8" }));
    await MoneyRequest.collection.updateOne({ requestId: "r8" }, { $set: { state: "pending", createdAt: new Date(Date.now() - 10 * 60 * 1000) } });
    const again = await handler(post({ clientId: "c1", requestId: "r8" }));
    expect(again.status).toBe(409);
    expect((await again.json()).code).toBe("REQUEST_UNKNOWN");
  });

  it("reads the requestId from the x-request-id header too, and ignores a body that isn't JSON", async () => {
    await handler(post({ clientId: "c1" }, { "x-request-id": "r6" }));
    await handler(post({ clientId: "c1" }, { "x-request-id": "r6" }));
    expect(runs).toBe(1);
    const plain = new NextRequest("http://localhost/api/x", { method: "POST", body: "not json" });
    next = async () => NextResponse.json({ ok: true });
    expect((await handler(plain)).status).toBe(200);
  });
});
