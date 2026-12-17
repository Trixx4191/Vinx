import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { clientIp, clientIpKey, trustedProxyHops } from "@/lib/clientIp";

const headers = (values: Record<string, string>) => (name: string) => values[name];

describe("clientIp", () => {
  it("reads the address our proxy appended, not the one the client sent", () => {
    // The attacker sends X-Forwarded-For: 82.14.3.10; the proxy appends the
    // real connecting address after it.
    assert.equal(clientIp(headers({ "x-forwarded-for": "82.14.3.10, 203.0.113.7" })), "203.0.113.7");
  });

  it("takes a single entry as is", () => {
    assert.equal(clientIp(headers({ "x-forwarded-for": "203.0.113.7" })), "203.0.113.7");
  });

  it("counts back one entry per trusted proxy", () => {
    const get = headers({ "x-forwarded-for": "82.14.3.10, 203.0.113.7, 198.51.100.2" });
    assert.equal(clientIp(get, 2), "203.0.113.7");
  });

  it("trusts nothing when the request skipped a proxy", () => {
    assert.equal(clientIp(headers({ "x-forwarded-for": "203.0.113.7" }), 2), null);
  });

  it("falls back to X-Real-IP when there is no forwarding chain", () => {
    assert.equal(clientIp(headers({ "x-real-ip": "203.0.113.7" })), "203.0.113.7");
  });

  it("accepts IPv6", () => {
    assert.equal(clientIp(headers({ "x-forwarded-for": "2001:db8::1" })), "2001:db8::1");
  });

  it("refuses values that are not addresses", () => {
    assert.equal(clientIp(headers({ "x-forwarded-for": "1.2.3.4, not-an-ip" })), null);
    assert.equal(clientIp(headers({ "x-real-ip": "<script>" })), null);
  });

  it("returns null with no headers, and the key falls back to a shared bucket", () => {
    assert.equal(clientIp(headers({})), null);
    assert.equal(clientIpKey(headers({})), "unknown");
  });
});

describe("trustedProxyHops", () => {
  it("defaults to one and ignores nonsense", () => {
    assert.equal(trustedProxyHops(undefined), 1);
    assert.equal(trustedProxyHops("0"), 1);
    assert.equal(trustedProxyHops("abc"), 1);
    assert.equal(trustedProxyHops("2"), 2);
  });
});
