import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { Order, Prisma } from "@prisma/client";
import type Stripe from "stripe";
import { prisma } from "@/lib/prisma";
import { stripe } from "./stripe";
import { startStripeCheckout, StripeCheckoutError } from "./stripeOrders";

const hostedUrl = "https://checkout.stripe.com/c/pay/session123";
const environment = {
  STRIPE_SECRET_KEY: "sk_test_stripeOrders",
  STRIPE_WEBHOOK_SECRET: "whsec_stripeOrders",
  NEXTAUTH_URL: "https://vinx.example"
};
let previous: Record<string, string | undefined>;
let restores: Array<() => void>;

beforeEach(() => {
  previous = Object.fromEntries(Object.keys(environment).map((key) => [key, process.env[key]]));
  Object.assign(process.env, environment);
  restores = [];
});
afterEach(() => {
  mock.restoreAll();
  restores.forEach((restore) => restore());
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function replace<T extends object, K extends keyof T>(target: T, key: K, fn: (...args: never[]) => unknown) {
  const original = target[key];
  const holder = { fn: original as (...args: never[]) => unknown };
  const tracked = mock.method(holder, "fn", fn);
  target[key] = tracked as T[K];
  restores.push(() => { target[key] = original; });
  return tracked;
}

function order(overrides: Partial<Order> = {}): Order {
  return {
    id: "order123", userId: "buyer123", addressId: "address123", status: "PENDING",
    paymentProvider: "STRIPE", paymentRef: null, paymentCheckoutUrl: null, paymentReviewRequired: false,
    totalAmount: 12500, currency: "USD", paymentExpiresAt: new Date(Date.now() + 30 * 60_000),
    carrier: null, trackingNumber: null, trackingUrl: null, estimatedDelivery: null,
    createdAt: new Date(), updatedAt: new Date(), ...overrides
  };
}

function store(initial: Order | null, options: { loseClaimTo?: Order; changeBeforeSaving?: Partial<Order> } = {}) {
  let saved = initial && { ...initial };
  let writes = 0;
  replace(prisma.order, "findUnique", async () => saved && { ...saved });
  replace(prisma.order, "updateMany", async (args: Prisma.OrderUpdateManyArgs) => {
    writes++;
    if (writes === 1 && options.loseClaimTo) { saved = { ...options.loseClaimTo }; return { count: 0 }; }
    if (writes === 2 && options.changeBeforeSaving && saved) Object.assign(saved, options.changeBeforeSaving);
    if (!saved) return { count: 0 };
    const where = args.where!;
    for (const field of ["id", "userId", "status", "paymentProvider", "paymentRef", "paymentCheckoutUrl", "currency", "totalAmount", "paymentReviewRequired"] as const) {
      if (where[field] !== undefined && saved[field] !== where[field]) return { count: 0 };
    }
    const expiry = where.paymentExpiresAt;
    if (expiry && typeof expiry === "object" && !(expiry instanceof Date) && expiry.gt &&
        (!saved.paymentExpiresAt || saved.paymentExpiresAt <= new Date(expiry.gt as Date))) return { count: 0 };
    Object.assign(saved, args.data);
    return { count: 1 };
  });
  return { current: () => saved, writes: () => writes };
}

function session(expiresAt = Math.ceil(Date.now() / 1000) + 31 * 60, overrides: Partial<Stripe.Checkout.Session> = {}) {
  return {
    id: "cs_test_session123", mode: "payment", status: "open", url: hostedUrl,
    metadata: { orderId: "order123" }, amount_total: 12500, currency: "usd", expires_at: expiresAt,
    ...overrides
  } as Stripe.Checkout.Session;
}

function createSession(implementation?: (params: Stripe.Checkout.SessionCreateParams, options: Stripe.RequestOptions) => Promise<Stripe.Checkout.Session>) {
  return replace(stripe.checkout.sessions, "create", async (params: Stripe.Checkout.SessionCreateParams, options: Stripe.RequestOptions) => {
    return implementation ? implementation(params, options) : session(params.expires_at);
  });
}

async function rejects(status: number) {
  await assert.rejects(startStripeCheckout("order123", "buyer123"), (error: unknown) => {
    assert.ok(error instanceof StripeCheckoutError);
    assert.equal(error.status, status);
    return true;
  });
}

describe("Stripe hosted checkout preparation", () => {
  it("keeps the session inside a durably reserved window and reuses the stored session", async () => {
    const saved = store(order());
    const request = createSession(async (params, options) => {
      assert.ok(saved.current()?.paymentRef?.startsWith("stripe_pending_"));
      assert.equal(saved.current()?.paymentExpiresAt?.getTime(), (params.expires_at! + 60) * 1000);
      assert.ok(params.expires_at! >= Math.floor(Date.now() / 1000) + 30 * 60);
      assert.equal(options.idempotencyKey, "vinx-checkout-order123");
      assert.equal(options.maxNetworkRetries, 0);
      assert.equal(options.timeout, 8000);
      assert.deepEqual(params.line_items, [{ quantity: 1, price_data: {
        currency: "usd", unit_amount: 12500, product_data: { name: "Vinx order order123" }
      } }]);
      assert.deepEqual(params.payment_method_options, { card: { request_three_d_secure: "automatic" } });
      return session(params.expires_at);
    });
    assert.deepEqual(await startStripeCheckout("order123", "buyer123"), { url: hostedUrl });
    assert.equal(saved.current()?.paymentRef, "cs_test_session123");
    assert.equal(saved.current()?.paymentCheckoutUrl, hostedUrl);
    assert.deepEqual(await startStripeCheckout("order123", "buyer123"), { url: hostedUrl });
    assert.equal(request.mock.callCount(), 1);
  });

  it("retains exactly the same request and idempotency key after an uncertain provider response", async () => {
    const saved = store(order());
    let first = true;
    const request = createSession(async (params) => {
      if (first) { first = false; throw new Error("Connection lost after Stripe received the request"); }
      return session(params.expires_at);
    });
    await rejects(503);
    const prepared = saved.current()?.paymentRef;
    assert.ok(prepared?.startsWith("stripe_pending_"));
    assert.equal(saved.current()?.paymentCheckoutUrl, null);
    assert.deepEqual(await startStripeCheckout("order123", "buyer123"), { url: hostedUrl });
    assert.deepEqual(request.mock.calls[0].arguments, request.mock.calls[1].arguments);
  });

  it("allows an otherwise payable order near its original expiry without releasing its inventory", async () => {
    const saved = store(order({ paymentExpiresAt: new Date(Date.now() + 3000) }));
    createSession();
    assert.deepEqual(await startStripeCheckout("order123", "buyer123"), { url: hostedUrl });
    assert.ok(saved.current()!.paymentExpiresAt!.getTime() > Date.now() + 31 * 60_000);
  });

  for (const [name, override, status] of [
    ["missing", null, 404], ["another buyer", { userId: "other" }, 404],
    ["expired", { paymentExpiresAt: new Date(0) }, 409], ["cancelled", { status: "CANCELLED" }, 409],
    ["paid", { status: "PAID" }, 409], ["another provider", { paymentProvider: "WORLDPAY" }, 409],
    ["review", { paymentReviewRequired: true }, 409], ["old currency", { currency: "GHS" }, 409]
  ] as Array<[string, Partial<Order> | null, number]>) {
    it(`does not create a Stripe session for ${name} orders`, async () => {
      const saved = store(override === null ? null : order(override));
      const request = createSession();
      await rejects(status);
      assert.equal(request.mock.callCount(), 0);
      assert.equal(saved.writes(), 0);
    });
  }

  it("reuses the winner when another start saves a session during the claim", async () => {
    store(order(), { loseClaimTo: order({ paymentRef: "cs_test_winner", paymentCheckoutUrl: hostedUrl }) });
    const request = createSession();
    assert.deepEqual(await startStripeCheckout("order123", "buyer123"), { url: hostedUrl });
    assert.equal(request.mock.callCount(), 0);
  });

  it("does not expose an already-expired winning session during a concurrent start", async () => {
    store(order(), { loseClaimTo: order({
      paymentRef: "cs_test_winner", paymentCheckoutUrl: hostedUrl,
      paymentExpiresAt: new Date(Date.now() + 30_000)
    }) });
    const request = createSession();
    await rejects(409);
    assert.equal(request.mock.callCount(), 0);
  });

  it("uses the winner's durable preparation rather than changing expiry on a concurrent start", async () => {
    const expiresAt = Math.ceil(Date.now() / 1000) + 31 * 60;
    store(order(), { loseClaimTo: order({
      paymentRef: `stripe_pending_${expiresAt}`, paymentExpiresAt: new Date((expiresAt + 60) * 1000)
    }) });
    const request = createSession();
    await startStripeCheckout("order123", "buyer123");
    assert.equal((request.mock.calls[0].arguments[0] as Stripe.Checkout.SessionCreateParams).expires_at, expiresAt);
  });

  it("recovers a previous Stripe session reference without replacing it", async () => {
    const saved = store(order({ paymentRef: "cs_test_session123" }));
    const request = createSession();
    const retrieve = replace(stripe.checkout.sessions, "retrieve", async () => session());
    assert.deepEqual(await startStripeCheckout("order123", "buyer123"), { url: hostedUrl });
    assert.equal(request.mock.callCount(), 0);
    assert.equal(retrieve.mock.callCount(), 1);
    assert.equal(saved.current()?.paymentRef, "cs_test_session123");
  });

  it("does not persist a mismatched retrieved payment", async () => {
    const saved = store(order({ paymentRef: "cs_test_session123" }));
    replace(stripe.checkout.sessions, "retrieve", async () => session(undefined, { amount_total: 1 }));
    await rejects(409);
    assert.equal(saved.writes(), 0);
    assert.equal(saved.current()?.paymentCheckoutUrl, null);
  });

  for (const change of [{ status: "CANCELLED" }, { status: "PAID" }, { paymentReviewRequired: true }] as Partial<Order>[]) {
    it(`does not expose a session or overwrite an order changed to ${change.status ?? "payment review"} while Stripe responded`, async () => {
      const saved = store(order(), { changeBeforeSaving: change });
      createSession();
      await rejects(409);
      assert.equal(saved.current()?.status, change.status ?? "PENDING");
      assert.equal(saved.current()?.paymentReviewRequired, change.paymentReviewRequired ?? false);
      assert.equal(saved.current()?.paymentCheckoutUrl, null);
      assert.ok(saved.current()?.paymentRef?.startsWith("stripe_pending_"));
    });
  }

  it("does not enable an unconfigured merchant", async () => {
    const saved = store(order());
    const request = createSession();
    delete process.env.STRIPE_WEBHOOK_SECRET;
    await rejects(503);
    assert.equal(saved.writes(), 0);
    assert.equal(request.mock.callCount(), 0);
  });
});
