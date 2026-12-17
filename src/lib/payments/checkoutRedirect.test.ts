import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { createCheckoutRedirect, requestPaymentRedirect } from "./checkoutRedirect";

const origin = "https://vinx.example";
const input = {
  items: [{ variantId: "variant-1", quantity: 2 }],
  address: {
    fullName: "Test Buyer",
    phone: "+233200000000",
    line1: "1 Test Street",
    city: "Accra",
    region: "Greater Accra",
    country: "GH"
  },
  paymentProvider: "STRIPE" as const
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

afterEach(() => mock.restoreAll());

describe("hosted payment redirect", () => {
  it("opens each provider's payment URL using only the stored order ID", async () => {
    const scenarios = [
      { provider: "STRIPE", endpoint: "/api/payments/stripe/create-session", body: { url: "https://checkout.stripe.com/pay/session-1" } },
      { provider: "WORLDPAY", endpoint: "/api/payments/worldpay/create-session", body: { authorizationUrl: "https://payments.worldpay.com/pay/session-1" } },
      { provider: "PAYPAL", endpoint: "/api/payments/paypal/create-order", body: { authorizationUrl: "https://www.paypal.com/checkoutnow?token=order-1" } }
    ] as const;

    for (const scenario of scenarios) {
      const request = mock.method(globalThis, "fetch", async () => json(scenario.body));
      const url = await requestPaymentRedirect("order-1", scenario.provider, origin);
      assert.equal(url, "url" in scenario.body ? scenario.body.url : scenario.body.authorizationUrl);
      const [endpoint, options] = request.mock.calls[0].arguments;
      assert.equal(endpoint, scenario.endpoint);
      assert.equal(options?.method, "POST");
      assert.deepEqual(JSON.parse(options?.body as string), { orderId: "order-1" });
      request.mock.restore();
    }
  });

  it("preserves a provider rejection for the existing order's retry button", async () => {
    mock.method(globalThis, "fetch", async () => json({ error: "This order is no longer payable." }, 409));
    await assert.rejects(requestPaymentRedirect("order-1", "STRIPE", origin), /This order is no longer payable/);
  });

  it("rejects missing, malformed, or non-web payment destinations", async () => {
    const bodies = [null, {}, { url: "" }, { url: 123 }, { url: "https://[invalid" }, { url: "javascript:alert(1)" }, { authorizationUrl: "data:text/html,hello" }];
    for (const body of bodies) {
      const request = mock.method(globalThis, "fetch", async () => json(body));
      await assert.rejects(requestPaymentRedirect("order-1", "STRIPE", origin), /Could not open secure payment/);
      request.mock.restore();
    }
  });
});

describe("direct payment after creating an order", () => {
  it("creates one order, then opens hosted payment without an order-page stop", async () => {
    const request = mock.method(globalThis, "fetch", async (url: Parameters<typeof fetch>[0]) => {
      return url === "/api/checkout"
        ? json({ order: { id: "order-1" } }, 201)
        : json({ url: "https://checkout.stripe.com/pay/session-1" });
    });
    assert.deepEqual(await createCheckoutRedirect(input, origin), {
      orderId: "order-1",
      url: "https://checkout.stripe.com/pay/session-1",
      hosted: true
    });
    assert.deepEqual(request.mock.calls.map(({ arguments: [url] }) => url), [
      "/api/checkout", "/api/payments/stripe/create-session"
    ]);
    assert.deepEqual(JSON.parse(request.mock.calls[0].arguments[1]?.body as string), input);
  });

  it("resumes the saved order when payment cannot start, without creating another order or retrying payment", async () => {
    const failures = [
      () => json({ error: "Gateway unavailable" }, 503),
      () => json({}),
      () => new Response("<html>Unavailable</html>"),
      () => json({ url: "javascript:alert(1)" }),
      () => { throw new TypeError("Network unavailable"); }
    ];
    for (const failure of failures) {
      const request = mock.method(globalThis, "fetch", async (url: Parameters<typeof fetch>[0]) => {
        return url === "/api/checkout" ? json({ order: { id: "order-1" } }, 201) : failure();
      });
      assert.deepEqual(await createCheckoutRedirect(input, origin), {
        orderId: "order-1", url: "/orders/order-1?payment=start_failed", hosted: false
      });
      assert.deepEqual(request.mock.calls.map(({ arguments: [url] }) => url), [
        "/api/checkout", "/api/payments/stripe/create-session"
      ]);
      request.mock.restore();
    }
  });

  it("does not start payment when the server rejects the order", async () => {
    const request = mock.method(globalThis, "fetch", async () => json({ error: "Not enough stock" }, 409));
    await assert.rejects(createCheckoutRedirect(input, origin), /Not enough stock/);
    assert.equal(request.mock.callCount(), 1);
  });

  it("does not guess an order ID when creation returns invalid data", async () => {
    for (const body of [null, {}, { order: { id: "" } }, { order: { id: 1 } }]) {
      const request = mock.method(globalThis, "fetch", async () => json(body, 201));
      await assert.rejects(createCheckoutRedirect(input, origin), /check your account before trying again/);
      assert.equal(request.mock.callCount(), 1);
      request.mock.restore();
    }
  });

  it("leaves an uncertain order creation for account recovery without automatic retries", async () => {
    const request = mock.method(globalThis, "fetch", async () => { throw new TypeError("Network unavailable"); });
    await assert.rejects(createCheckoutRedirect(input, origin), TypeError);
    assert.equal(request.mock.callCount(), 1);
  });

  it("keeps the recovery destination on the order path", async () => {
    mock.method(globalThis, "fetch", async (url: Parameters<typeof fetch>[0]) => {
      return url === "/api/checkout" ? json({ order: { id: "https://other.example/path" } }, 201) : json({}, 503);
    });
    const destination = await createCheckoutRedirect(input, origin);
    assert.equal(destination.url, "/orders/https%3A%2F%2Fother.example%2Fpath?payment=start_failed");
    assert.equal(new URL(destination.url, origin).origin, origin);
  });
});
