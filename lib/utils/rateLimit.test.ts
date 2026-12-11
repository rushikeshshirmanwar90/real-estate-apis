// Redis disabled (the default in tests): the in-memory counter is used.
jest.mock("@/lib/redis", () => ({
  client: null,
  safeRedisOperation: async (_op: unknown, fallback: unknown) => fallback,
}));

import { clientIp, hitRateLimit, resetMemoryRateLimits } from "./rateLimit";

beforeEach(() => resetMemoryRateLimits());

describe("hitRateLimit (memory fallback)", () => {
  it("allows up to the limit, then refuses with a wait time", async () => {
    for (let i = 0; i < 3; i++) {
      await expect(hitRateLimit("k", 3, 60)).resolves.toEqual({ allowed: true, retryAfterSec: 0 });
    }
    const blocked = await hitRateLimit("k", 3, 60);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSec).toBeGreaterThan(0);
    expect(blocked.retryAfterSec).toBeLessThanOrEqual(60);
  });

  it("counts each key separately", async () => {
    await hitRateLimit("a", 1, 60);
    expect((await hitRateLimit("a", 1, 60)).allowed).toBe(false);
    expect((await hitRateLimit("b", 1, 60)).allowed).toBe(true);
  });

  it("starts a new window once the old one ends", async () => {
    jest.useFakeTimers();
    try {
      await hitRateLimit("w", 1, 60);
      expect((await hitRateLimit("w", 1, 60)).allowed).toBe(false);
      jest.advanceTimersByTime(61_000);
      expect((await hitRateLimit("w", 1, 60)).allowed).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("clientIp", () => {
  const req = (headers: Record<string, string>) => new Request("http://localhost/x", { headers });

  it("uses the first forwarded address", () => {
    expect(clientIp(req({ "x-forwarded-for": "203.0.113.5, 10.0.0.1" }))).toBe("203.0.113.5");
  });

  it("falls back to x-real-ip, then 'unknown'", () => {
    expect(clientIp(req({ "x-real-ip": "198.51.100.7" }))).toBe("198.51.100.7");
    expect(clientIp(req({}))).toBe("unknown");
  });
});
