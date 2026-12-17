import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { canStartWorldpayPayment, createWorldpayPaymentPage, getWorldpayConfig } from "./worldpay";

const environment = {
  NEXTAUTH_URL: "https://vinx.example",
  WORLDPAY_API_USERNAME: "test-merchant",
  WORLDPAY_API_PASSWORD: "test-api-password",
  WORLDPAY_ENTITY: "PO-test-entity",
  WORLDPAY_WEBHOOK_SECRET: "test-signing-secret",
  WORLDPAY_WEBHOOK_KEY_ID: "1",
  WORLDPAY_CURRENCIES: "GHS, USD",
  WORLDPAY_ENVIRONMENT: "try"
};

afterEach(() => mock.restoreAll());

describe("Worldpay merchant configuration", () => {
  it("is disabled until the API, signing key, origin and approved currencies are all set", () => {
    assert.equal(getWorldpayConfig({}), null);
    for (const key of ["WORLDPAY_API_USERNAME", "WORLDPAY_API_PASSWORD", "WORLDPAY_ENTITY", "WORLDPAY_WEBHOOK_SECRET", "WORLDPAY_WEBHOOK_KEY_ID", "WORLDPAY_CURRENCIES", "NEXTAUTH_URL"]) {
      assert.equal(getWorldpayConfig({ ...environment, [key]: "" }), null, key);
    }
  });

  it("defaults to Try and preserves signing secret bytes", () => {
    const config = getWorldpayConfig({ ...environment, WORLDPAY_ENVIRONMENT: "", WORLDPAY_WEBHOOK_SECRET: " signing-secret " });
    assert.ok(config);
    assert.equal(config.baseUrl, "https://try.access.worldpay.com");
    assert.equal(config.signing.secret, " signing-secret ");
    assert.deepEqual(config.currencies, ["GHS", "USD"]);
    assert.equal(getWorldpayConfig({ ...environment, WORLDPAY_ENVIRONMENT: "live" })?.baseUrl, "https://access.worldpay.com");
  });

  it("rejects unsafe origins, mistyped environments and currencies with other price exponents", () => {
    for (const NEXTAUTH_URL of ["javascript:alert(1)", "http://vinx.example", "https://user:password@vinx.example"]) {
      assert.equal(getWorldpayConfig({ ...environment, NEXTAUTH_URL }), null);
    }
    assert.equal(getWorldpayConfig({ ...environment, WORLDPAY_ENVIRONMENT: "production" }), null);
    assert.equal(getWorldpayConfig({ ...environment, WORLDPAY_CURRENCIES: "JPY" }), null);
    assert.equal(getWorldpayConfig({ ...environment, WORLDPAY_CURRENCIES: "KWD" }), null);
    assert.equal(getWorldpayConfig({ ...environment, WORLDPAY_CURRENCIES: "cedis" }), null);
    assert.equal(getWorldpayConfig({ ...environment, WORLDPAY_STATEMENT_NAME: "Vinx<script>" }), null);
    assert.ok(getWorldpayConfig({ ...environment, NEXTAUTH_URL: "http://localhost:3000" }));
    assert.equal(getWorldpayConfig({ ...environment, NEXTAUTH_URL: "http://localhost:3000", WORLDPAY_ENVIRONMENT: "live" }), null);
  });
});

describe("Worldpay hosted checkout", () => {
  const order = { status: "PENDING", paymentProvider: "WORLDPAY", paymentExpiresAt: new Date("2026-11-21T12:30:00Z") };
  const now = new Date("2026-11-21T12:00:00Z");

  it("does not create a link past the inventory reservation or for another provider", () => {
    assert.equal(canStartWorldpayPayment(order, now), true);
    assert.equal(canStartWorldpayPayment({ ...order, status: "PAID" }, now), false);
    assert.equal(canStartWorldpayPayment({ ...order, paymentProvider: "PAYSTACK" }, now), false);
    assert.equal(canStartWorldpayPayment({ ...order, paymentExpiresAt: null }, now), false);
    assert.equal(canStartWorldpayPayment(order, new Date("2026-11-21T12:25:00Z")), false);
  });

  it("sends integer minor units to the authenticated API with bounded expiry and result URLs", async () => {
    const fetchMock = mock.method(globalThis, "fetch", async () => Response.json({ url: "https://payments.worldpay.com/test-checkout" }));
    const config = getWorldpayConfig(environment)!;
    const payment = await createWorldpayPaymentPage({ reference: "vinx_test_reference", orderId: "order-123", amount: 12550, currency: "GHS", expiresAt: new Date(Date.now() + 1_800_000) }, config);
    assert.equal(payment.authorizationUrl, "https://payments.worldpay.com/test-checkout");
    const [url, request] = fetchMock.mock.calls[0].arguments as unknown as [string, RequestInit];
    assert.equal(url, "https://try.access.worldpay.com/payment_pages");
    assert.equal(request.redirect, "error");
    assert.equal(request.cache, "no-store");
    assert.equal((request.headers as Record<string, string>).Authorization, `Basic ${Buffer.from("test-merchant:test-api-password").toString("base64")}`);
    assert.equal((request.headers as Record<string, string>).Accept, "application/vnd.worldpay.payment_pages-v1.hal+json");
    const body = JSON.parse(request.body as string);
    assert.deepEqual(body.value, { currency: "GHS", amount: 12550 });
    assert.deepEqual(body.merchant, { entity: "PO-test-entity" });
    assert.ok(body.expiry >= 1730 && body.expiry <= 1740);
    assert.equal(body.settlement, undefined, "keep Worldpay auto-settlement enabled");
    assert.equal(new URL(body.resultURLs.successURL).origin, "https://vinx.example");
    assert.equal(new URL(body.resultURLs.successURL).searchParams.get("orderId"), "order-123");
    assert.equal(new URL(body.resultURLs.cancelURL).searchParams.get("cancelled"), "1");
  });

  it("rejects unsupported amounts, currencies and expired links before contacting Worldpay", async () => {
    const fetchMock = mock.method(globalThis, "fetch", async () => { throw new Error("must not call provider"); });
    const params = { reference: "vinx_test", orderId: "order-123", amount: 500, currency: "GHS", expiresAt: new Date(Date.now() + 1_800_000) };
    for (const update of [{ amount: 5.5 }, { amount: 0 }, { amount: -1 }, { currency: "EUR" }, { reference: "../test" }, { expiresAt: new Date(Date.now() + 60_000) }]) {
      await assert.rejects(createWorldpayPaymentPage({ ...params, ...update }, getWorldpayConfig(environment)!));
    }
    assert.equal(fetchMock.mock.callCount(), 0);
  });

  it("does not expose provider error bodies or accept an unsafe checkout URL", async () => {
    const params = { reference: "vinx_test", orderId: "order-123", amount: 500, currency: "GHS", expiresAt: new Date(Date.now() + 1_800_000) };
    const fetchMock = mock.method(globalThis, "fetch", async () => Response.json({ diagnostic: "private provider response" }, { status: 400 }));
    await assert.rejects(createWorldpayPaymentPage(params, getWorldpayConfig(environment)!), /^Error: Worldpay checkout creation failed \(400\)$/);
    for (const url of ["javascript:alert(1)", "http://payments.worldpay.com/test", "https://user:password@payments.worldpay.com/test"]) {
      fetchMock.mock.mockImplementation(async () => Response.json({ url }));
      await assert.rejects(createWorldpayPaymentPage(params, getWorldpayConfig(environment)!));
    }
  });
});
