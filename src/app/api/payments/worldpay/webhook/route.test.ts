import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, it } from "node:test";
import { NextRequest } from "next/server";
import { POST } from "./route";

const environment = {
  NEXTAUTH_URL: "https://vinx.example",
  WORLDPAY_API_USERNAME: "test-merchant",
  WORLDPAY_API_PASSWORD: "test-password",
  WORLDPAY_ENTITY: "PO-test",
  WORLDPAY_WEBHOOK_SECRET: "test-webhook-secret",
  WORLDPAY_WEBHOOK_KEY_ID: "1",
  WORLDPAY_CURRENCIES: "GHS",
  WORLDPAY_ENVIRONMENT: "try",
  WORLDPAY_STATEMENT_NAME: "Vinx"
};
let previous: Record<string, string | undefined>;
beforeEach(() => {
  previous = Object.fromEntries(Object.keys(environment).map((key) => [key, process.env[key]]));
  Object.assign(process.env, environment);
});
afterEach(() => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const notification = {
  eventDetails: {
    classification: "payment", type: "sentForSettlement",
    transactionReference: "vinx_test_reference", amount: { value: 12500, currencyCode: "GHS" }
  }
};
function request(rawBody: string, signature?: string) {
  return new NextRequest("https://vinx.example/api/payments/worldpay/webhook", {
    method: "POST", body: rawBody,
    headers: signature ? { "Event-Signature": signature } : {}
  });
}
function sign(rawBody: string) {
  return `1/SHA256/${createHmac("sha256", environment.WORLDPAY_WEBHOOK_SECRET).update(rawBody).digest("hex")}`;
}

it("disables the webhook when the merchant signing configuration is incomplete", async () => {
  delete process.env.WORLDPAY_WEBHOOK_SECRET;
  assert.equal((await POST(request(JSON.stringify(notification)))).status, 503);
});

it("rejects missing signatures and altered signed bodies before looking up an order", async () => {
  const original = JSON.stringify(notification);
  assert.equal((await POST(request(original))).status, 400);
  assert.equal((await POST(request(original.replace("12500", "100"), sign(original)))).status, 400);
});

it("does not confirm payment on an authentic authorization-only notification", async () => {
  const rawBody = JSON.stringify({ eventDetails: { ...notification.eventDetails, type: "authorized" } });
  const response = await POST(request(rawBody, sign(rawBody)));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { received: true });
});

it("rejects malformed authenticated settlement payloads", async () => {
  for (const rawBody of ["{invalid-json", JSON.stringify({ eventDetails: { ...notification.eventDetails, amount: { value: "12500", currencyCode: "GHS" } } })]) {
    assert.equal((await POST(request(rawBody, sign(rawBody)))).status, 400);
  }
});
