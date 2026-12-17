import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { canStartStorePayment, getCheckoutProviders } from "./providers";

const environment = {
  NEXTAUTH_URL: "https://vinx.example",
  WORLDPAY_API_USERNAME: "",
  WORLDPAY_API_PASSWORD: "",
  WORLDPAY_ENTITY: "",
  WORLDPAY_WEBHOOK_SECRET: "",
  WORLDPAY_WEBHOOK_KEY_ID: "",
  WORLDPAY_CURRENCIES: "",
  WORLDPAY_ENVIRONMENT: "try",
  WORLDPAY_STATEMENT_NAME: "Vinx",
  STRIPE_SECRET_KEY: "",
  STRIPE_WEBHOOK_SECRET: "",
  PAYPAL_CLIENT_ID: "",
  PAYPAL_CLIENT_SECRET: "",
  PAYPAL_API_BASE: "",
  PAYSTACK_SECRET_KEY: ""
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

function enableWorldpay(currencies = "USD") {
  Object.assign(process.env, {
    WORLDPAY_API_USERNAME: "test-merchant",
    WORLDPAY_API_PASSWORD: "test-password",
    WORLDPAY_ENTITY: "PO-test-entity",
    WORLDPAY_WEBHOOK_SECRET: "test-signing-secret",
    WORLDPAY_WEBHOOK_KEY_ID: "1",
    WORLDPAY_CURRENCIES: currencies
  });
}
function enableStripe() {
  process.env.STRIPE_SECRET_KEY = "test-stripe-secret";
  process.env.STRIPE_WEBHOOK_SECRET = "test-stripe-webhook";
}
function enablePayPal() {
  process.env.PAYPAL_CLIENT_ID = "test-paypal-client";
  process.env.PAYPAL_CLIENT_SECRET = "test-paypal-secret";
}

describe("USD checkout provider availability", () => {
  it("offers no gateway without its configuration, including Ghana Paystack credentials", () => {
    assert.deepEqual(getCheckoutProviders(), []);
    process.env.PAYSTACK_SECRET_KEY = "test-paystack-secret";
    assert.deepEqual(getCheckoutProviders(), []);
  });

  it("requires explicit USD approval on the Worldpay merchant account", () => {
    enableWorldpay("GHS");
    assert.deepEqual(getCheckoutProviders("USD"), []);
    process.env.WORLDPAY_CURRENCIES = "GHS,USD";
    assert.deepEqual(getCheckoutProviders("USD"), ["WORLDPAY"]);
    delete process.env.WORLDPAY_WEBHOOK_SECRET;
    assert.deepEqual(getCheckoutProviders("USD"), []);
  });

  it("prefers Worldpay and includes only configured USD gateways", () => {
    enableWorldpay();
    enableStripe();
    enablePayPal();
    process.env.PAYSTACK_SECRET_KEY = "test-paystack-secret";
    assert.deepEqual(getCheckoutProviders(), ["WORLDPAY", "STRIPE", "PAYPAL"]);
    assert.deepEqual(getCheckoutProviders("GHS"), []);
    assert.deepEqual(getCheckoutProviders("EUR"), []);
  });

  it("requires both Stripe API and webhook credentials", () => {
    process.env.STRIPE_SECRET_KEY = "test-stripe-secret";
    assert.deepEqual(getCheckoutProviders(), []);
    process.env.STRIPE_WEBHOOK_SECRET = "test-stripe-webhook";
    assert.deepEqual(getCheckoutProviders(), ["STRIPE"]);
    process.env.STRIPE_SECRET_KEY = " ";
    assert.deepEqual(getCheckoutProviders(), []);
  });

  it("allows PayPal live/default and sandbox endpoints only with both credentials", () => {
    enablePayPal();
    assert.deepEqual(getCheckoutProviders(), ["PAYPAL"]);
    for (const base of ["https://api-m.paypal.com", "https://api-m.sandbox.paypal.com", " https://api-m.sandbox.paypal.com "]) {
      process.env.PAYPAL_API_BASE = base;
      assert.deepEqual(getCheckoutProviders(), ["PAYPAL"]);
    }
    for (const base of ["https://evil.example", "http://api-m.paypal.com", "https://api-m.paypal.com.evil.example", "https://api-m.paypal.com@evil.example", "javascript:alert(1)"]) {
      process.env.PAYPAL_API_BASE = base;
      assert.deepEqual(getCheckoutProviders(), []);
    }
    process.env.PAYPAL_API_BASE = "";
    delete process.env.PAYPAL_CLIENT_SECRET;
    assert.deepEqual(getCheckoutProviders(), []);
  });
});

describe("new USD payment eligibility", () => {
  const now = new Date("2026-11-21T12:00:00Z");
  const order = { status: "PENDING", currency: "USD", paymentExpiresAt: new Date("2026-11-21T12:30:00Z") };

  it("allows only an unexpired pending USD order", () => {
    assert.equal(canStartStorePayment(order, now), true);
    assert.equal(canStartStorePayment({ ...order, currency: "GHS" }, now), false);
    assert.equal(canStartStorePayment({ ...order, currency: "EUR" }, now), false);
    assert.equal(canStartStorePayment({ ...order, status: "PAID" }, now), false);
    assert.equal(canStartStorePayment({ ...order, status: "CANCELLED" }, now), false);
    assert.equal(canStartStorePayment({ ...order, paymentExpiresAt: null }, now), false);
    assert.equal(canStartStorePayment({ ...order, paymentExpiresAt: new Date("2026-11-21T11:59:59Z") }, now), false);
    assert.equal(canStartStorePayment({ ...order, paymentExpiresAt: now }, now), false);
  });
});
