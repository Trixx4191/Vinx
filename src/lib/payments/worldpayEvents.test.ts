import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { parseWorldpayPaymentEvent, verifyWorldpaySignature } from "./worldpayEvents";

const signing = { keyId: "2", secret: "a-shared-test-signing-secret" };
const fixture = {
  eventId: "worldpay-event-123",
  eventTimestamp: "2026-11-21T12:34:56.000Z",
  eventDetails: {
    classification: "payment",
    transactionReference: "vinx_order123",
    type: "sentForSettlement",
    merchant: { entity: "PO123456" },
    amount: { value: 12500, currencyCode: "GHS" },
    _links: { payment: { href: "https://untrusted.example/payment" } }
  }
};
const rawBody = JSON.stringify(fixture, null, 2);

function sign(body = rawBody, encoding: "hex" | "base64" = "hex", key = signing): string {
  const digest = createHmac("sha256", Buffer.from(key.secret, "utf8")).update(body, "utf8").digest(encoding);
  return `${key.keyId}/SHA256/${digest}`;
}

function eventWith(details: Record<string, unknown>): string {
  return JSON.stringify({ ...fixture, eventDetails: { ...fixture.eventDetails, ...details } });
}

describe("Worldpay webhook signatures", () => {
  it("authenticates the original body with hex or base64 signatures", () => {
    assert.equal(verifyWorldpaySignature(rawBody, sign(), signing), true);
    assert.equal(verifyWorldpaySignature(rawBody, sign(rawBody, "base64"), signing), true);
    assert.equal(verifyWorldpaySignature(rawBody, sign(rawBody, "base64").replace(/=$/, ""), signing), true);
    const upperHex = sign().split("/")[2].toUpperCase();
    assert.equal(verifyWorldpaySignature(rawBody, `${signing.keyId}/SHA256/${upperHex}`, signing), true);
  });

  it("rejects a forged signature, changed body, and reserialized JSON", () => {
    assert.equal(verifyWorldpaySignature(rawBody, `2/SHA256/${"0".repeat(64)}`, signing), false);
    assert.equal(verifyWorldpaySignature(rawBody.replace("12500", "12501"), sign(), signing), false);
    assert.equal(verifyWorldpaySignature(JSON.stringify(fixture), sign(), signing), false);
    assert.equal(verifyWorldpaySignature(rawBody, sign(), { ...signing, secret: "different-secret" }), false);
  });

  it("matches the configured key ID during rotation, independent of order", () => {
    const oldKey = { keyId: "1", secret: "old-signing-secret" };
    assert.equal(verifyWorldpaySignature(rawBody, sign(rawBody, "hex", oldKey), signing), false);
    assert.equal(verifyWorldpaySignature(rawBody, `${sign(rawBody, "hex", oldKey)}, ${sign()}`, signing), true);
    assert.equal(verifyWorldpaySignature(rawBody, `${sign()}, ${sign(rawBody, "hex", oldKey)}`, signing), true);
    // A valid digest under another ID cannot impersonate the configured key.
    assert.equal(verifyWorldpaySignature(rawBody, sign().replace(/^2\//, "1/"), signing), false);
  });

  it("fails closed for absent configuration, unsupported hashes, and malformed headers", () => {
    for (const key of [{ ...signing, secret: "" }, { ...signing, keyId: "" }, { ...signing, secret: "   " }]) {
      assert.equal(verifyWorldpaySignature(rawBody, sign(), key), false);
    }
    for (const header of [null, "", "invalid", sign().replace("SHA256", "SHA512"), "2/SHA256/00", "2/SHA256/!!!"]) {
      assert.equal(verifyWorldpaySignature(rawBody, header, signing), false);
    }
  });

  it("accepts a base64 digest containing slashes and rejects noncanonical base64", () => {
    // Fixed, independently computed vector: key = 'key', body = 'body'.
    const key = { keyId: "2", secret: "key" };
    const digest = "UVquEztDXUAAlWcx9orlz164XU8NxqVG0r/NNZXsGuE=";
    assert.equal(verifyWorldpaySignature("body", `2/SHA256/${digest}`, key), true);
    assert.equal(verifyWorldpaySignature("body", `2/SHA256/${digest.replace("=", "==")}`, key), false);
    assert.equal(verifyWorldpaySignature("body", `2/SHA256/${digest.slice(0, -2)}B=`, key), false);
  });
});

describe("Worldpay payment events", () => {
  it("extracts the paid amount and reference without following payload links", () => {
    assert.deepEqual(parseWorldpayPaymentEvent(rawBody), {
      reference: "vinx_order123",
      amount: 12500,
      currency: "GHS"
    });
    assert.deepEqual(parseWorldpayPaymentEvent(eventWith({ type: "settled" })), {
      reference: "vinx_order123",
      amount: 12500,
      currency: "GHS"
    });
  });

  it("ignores authorization, refunds, and unrelated notifications", () => {
    for (const type of ["authorized", "sentForAuthorization", "sentForRefund", "refunded", "settlementFailed", "unknown"]) {
      assert.equal(parseWorldpayPaymentEvent(eventWith({ type })), null);
    }
    assert.equal(parseWorldpayPaymentEvent(eventWith({ classification: "payout" })), null);
    for (const body of ["null", "[]", "{}", '{"eventDetails":null}']) {
      assert.equal(parseWorldpayPaymentEvent(body), null);
    }
  });

  it("throws for malformed JSON and invalid recognized payment events", () => {
    assert.throws(() => parseWorldpayPaymentEvent("{bad json"), SyntaxError);
    for (const transactionReference of [undefined, null, "", "   ", "r".repeat(65), 123]) {
      assert.throws(() => parseWorldpayPaymentEvent(eventWith({ transactionReference })), /Invalid Worldpay payment event/);
    }
    for (const amount of [undefined, null, [], {}, { value: 12500 }, { currencyCode: "GHS" }]) {
      assert.throws(() => parseWorldpayPaymentEvent(eventWith({ amount })), /Invalid Worldpay payment event/);
    }
    for (const value of [0, -1, 1.5, "12500", null, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(
        () => parseWorldpayPaymentEvent(eventWith({ amount: { value, currencyCode: "GHS" } })),
        /Invalid Worldpay payment event/
      );
    }
    for (const currencyCode of ["ghs", "GH", "GHSS", " GHS", 123, null]) {
      assert.throws(
        () => parseWorldpayPaymentEvent(eventWith({ amount: { value: 12500, currencyCode } })),
        /Invalid Worldpay payment event/
      );
    }
  });

  it("preserves integer minor units and accepts the documented reference boundary", () => {
    assert.deepEqual(
      parseWorldpayPaymentEvent(eventWith({ transactionReference: "r".repeat(64), amount: { value: 1, currencyCode: "USD" } })),
      { reference: "r".repeat(64), amount: 1, currency: "USD" }
    );
  });
});
