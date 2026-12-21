import express from "express";
import request from "supertest";
import Redis from "ioredis";
import {
  publicPaymentLinkRateLimit,
  setSlidingWindowRedisClientForTests,
  resetSlidingWindowRedisClientForTests,
  clearInMemorySlidingWindowCounters,
} from "../slidingWindowRateLimit.middleware";
import { isIpWhitelisted, normalizeIp, parseWhitelist } from "../ipWhitelist.util";

// Redis that always errors, so the limiter uses its in-memory fallback window.
const failingRedis = { eval: jest.fn(async () => { throw new Error("redis down"); }) } as unknown as Redis;

function app() {
  const a = express();
  a.get("/resolve/:slug", publicPaymentLinkRateLimit(), (_req, res) => {
    res.json({ ok: true });
  });
  return a;
}

describe("IP whitelist helpers", () => {
  it("matches exact IPs, IPv4-mapped IPv6 and CIDR ranges", () => {
    const list = parseWhitelist(" 127.0.0.1, 10.0.0.0/8 ,,192.168.1.0/24");
    expect(list).toEqual(["127.0.0.1", "10.0.0.0/8", "192.168.1.0/24"]);
    expect(normalizeIp("::ffff:10.1.2.3")).toBe("10.1.2.3");
    expect(isIpWhitelisted("127.0.0.1", list)).toBe(true);
    expect(isIpWhitelisted("::ffff:10.200.0.9", list)).toBe(true);
    expect(isIpWhitelisted("192.168.1.77", list)).toBe(true);
    expect(isIpWhitelisted("192.168.2.1", list)).toBe(false);
    expect(isIpWhitelisted("8.8.8.8", ["bogus/99", "not-an-ip"])).toBe(false);
  });
});

describe("publicPaymentLinkRateLimit", () => {
  const env = { ...process.env };

  beforeEach(() => {
    clearInMemorySlidingWindowCounters();
    setSlidingWindowRedisClientForTests(failingRedis);
    process.env.PAYMENT_LINK_RATE_MAX = "2";
    process.env.PAYMENT_LINK_WINDOW_MS = "60000";
    delete process.env.RATE_LIMIT_IP_WHITELIST;
    delete process.env.RATE_LIMIT_FAIL_CLOSED;
  });

  afterAll(() => {
    process.env = env;
    resetSlidingWindowRedisClientForTests();
  });

  it("returns 429 with Retry-After and X-RateLimit-* headers once the env limit is hit", async () => {
    const a = app();
    const first = await request(a).get("/resolve/a");
    expect(first.status).toBe(200);
    expect(first.headers["x-ratelimit-limit"]).toBe("2");
    expect(first.headers["x-ratelimit-remaining"]).toBe("1");
    expect(Number(first.headers["x-ratelimit-reset"])).toBeGreaterThan(Date.now() / 1000);

    // Different slugs share one per-IP budget, so slugs cannot be enumerated.
    expect((await request(a).get("/resolve/b")).status).toBe(200);
    const blocked = await request(a).get("/resolve/c");
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);
    expect(blocked.headers["x-ratelimit-remaining"]).toBe("0");
  });

  it("lets whitelisted IPs through without limiting or rate-limit headers", async () => {
    process.env.RATE_LIMIT_IP_WHITELIST = "127.0.0.1,::1,::ffff:127.0.0.1";
    const a = app();
    for (let i = 0; i < 5; i++) {
      const res = await request(a).get(`/resolve/s${i}`);
      expect(res.status).toBe(200);
      expect(res.headers["x-ratelimit-limit"]).toBeUndefined();
    }
  });
});
