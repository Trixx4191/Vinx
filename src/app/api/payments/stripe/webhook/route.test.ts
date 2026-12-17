import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { NextRequest } from "next/server";
import type { Order, Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { stripe } from "@/lib/payments/stripe";
import { POST } from "./route";

const signingSecret = "whsec_unit_test_only";
const environment = { STRIPE_WEBHOOK_SECRET: signingSecret, SMTP_HOST: "", SMTP_USER: "", SMTP_PASSWORD: "" };
let savedEnvironment: Record<string, string | undefined>;
let restoreMethods: Array<() => void>;

beforeEach(() => {
  savedEnvironment = Object.fromEntries(Object.keys(environment).map((key) => [key, process.env[key]]));
  Object.assign(process.env, environment);
  restoreMethods = [];
  mock.method(console, "error", () => {});
  mock.method(console, "info", () => {});
});
afterEach(() => {
  mock.restoreAll();
  for (const restore of restoreMethods.reverse()) restore();
  for (const [key, value] of Object.entries(savedEnvironment)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function mockMethod<T extends object, K extends keyof T, F extends (...args: never[]) => unknown>(target: T, key: K, implementation: F) {
  const original = target[key];
  const holder = { method: original as (...args: never[]) => unknown };
  const tracked = mock.method(holder, "method", implementation);
  target[key] = tracked as T[K];
  restoreMethods.push(() => { target[key] = original; });
  return tracked;
}

type PaymentOrder = Pick<Order, "id" | "status" | "paymentProvider" | "paymentRef" | "totalAmount" | "currency" | "paymentExpiresAt" | "paymentReviewRequired">;
function mockOrder(overrides: Partial<PaymentOrder> = {}) {
  const stored: PaymentOrder = {
    id: "order-1", status: "PENDING", paymentProvider: "STRIPE", paymentRef: "cs_unit_test",
    totalAmount: 12500, currency: "USD", paymentExpiresAt: new Date(Date.now() + 30 * 60_000),
    paymentReviewRequired: false, ...overrides
  };
  let receipts = 0;
  mockMethod(prisma.order, "findMany", async () => []);
  mockMethod(prisma.order, "findUnique", async (args: Prisma.OrderFindUniqueArgs) => {
    if (args.include) {
      receipts++;
      return {
        ...stored, user: { name: "Test Buyer", email: "buyer@example.test" }, items: [],
        address: { fullName: "Test Buyer", line1: "1 Test Street", city: "Accra", region: "Greater Accra" }
      };
    }
    return { ...stored };
  });
  const writes = mockMethod(prisma.order, "updateMany", async (args: Prisma.OrderUpdateManyArgs) => {
    assert.equal(args.where?.paymentProvider, "STRIPE");
    assert.equal(args.where?.paymentRef, stored.paymentRef);
    assert.equal(args.where?.totalAmount, stored.totalAmount);
    assert.equal(args.where?.currency, stored.currency);
    const expired = stored.paymentExpiresAt !== null && stored.paymentExpiresAt <= new Date();
    if (args.data.status === "PAID") {
      if (stored.status !== "PENDING" || expired) return { count: 0 };
      stored.status = "PAID";
      return { count: 1 };
    }
    if (args.data.paymentReviewRequired === true && !stored.paymentReviewRequired &&
      (["CANCELLED", "FAILED"].includes(stored.status) || (stored.status === "PENDING" && expired))) {
      stored.paymentReviewRequired = true;
      return { count: 1 };
    }
    return { count: 0 };
  });
  const events = mockMethod(prisma.orderStatusEvent, "create", async (args: Prisma.OrderStatusEventCreateArgs) => ({ id: "event-1", ...args.data }));
  mockMethod(prisma, "$transaction", async (work: (tx: Prisma.TransactionClient) => Promise<unknown>) => work(prisma));
  return { stored, writes, events, receipts: () => receipts };
}

function request(type = "checkout.session.completed", overrides: Record<string, unknown> = {}, secret = signingSecret) {
  const payload = JSON.stringify({
    id: "evt_unit_test", object: "event", type,
    data: { object: {
      id: "cs_unit_test", object: "checkout.session", payment_status: "paid",
      amount_total: 12500, currency: "usd", metadata: { orderId: "order-1" }, ...overrides
    } }
  });
  const signature = stripe.webhooks.generateTestHeaderString({ payload, secret });
  return new NextRequest("https://vinx.example/api/payments/stripe/webhook", {
    method: "POST", body: payload, headers: { "stripe-signature": signature }
  });
}

describe("Stripe signed payment confirmation", () => {
  it("rejects invalid signatures before touching orders", async () => {
    const store = mockOrder();
    assert.equal((await POST(request("checkout.session.completed", {}, "wrong-signing-secret"))).status, 401);
    assert.equal(store.writes.mock.callCount(), 0);
  });

  it("requires a webhook signing secret", async () => {
    delete process.env.STRIPE_WEBHOOK_SECRET;
    assert.equal((await POST(request())).status, 500);
  });

  it("confirms a paid immediate payment once, including duplicate deliveries", async () => {
    const store = mockOrder();
    assert.equal((await POST(request())).status, 200);
    assert.equal((await POST(request())).status, 200);
    assert.equal(store.stored.status, "PAID");
    assert.equal(store.events.mock.callCount(), 1);
    assert.equal(store.receipts(), 1);
  });

  it("waits for a delayed payment's signed success event", async () => {
    const store = mockOrder();
    assert.equal((await POST(request("checkout.session.completed", { payment_status: "unpaid" }))).status, 200);
    assert.equal(store.stored.status, "PENDING");
    assert.equal(store.writes.mock.callCount(), 0);
    assert.equal((await POST(request("checkout.session.async_payment_succeeded"))).status, 200);
    assert.equal(store.stored.status, "PAID");
    assert.equal(store.receipts(), 1);
  });

  it("does not treat payment failures or unrelated Checkout sessions as paid", async () => {
    const store = mockOrder();
    assert.equal((await POST(request("checkout.session.async_payment_failed", { payment_status: "unpaid" }))).status, 200);
    assert.equal((await POST(request("checkout.session.completed", { metadata: {} }))).status, 200);
    assert.equal(store.writes.mock.callCount(), 0);
  });

  it("returns a retryable response when amount, currency, provider, or reference does not match", async () => {
    const mismatches: Partial<PaymentOrder>[] = [
      { totalAmount: 500 }, { currency: "GHS" }, { paymentProvider: "WORLDPAY" }, { paymentRef: "cs_other" }
    ];
    for (const mismatch of mismatches) {
      const store = mockOrder(mismatch);
      assert.equal((await POST(request())).status, 409);
      assert.equal(store.writes.mock.callCount(), 0);
    }
  });

  it("does not acknowledge an order that is missing or not yet committed", async () => {
    mockMethod(prisma.order, "findMany", async () => []);
    mockMethod(prisma.order, "findUnique", async () => null);
    assert.equal((await POST(request())).status, 409);
  });

  it("returns an error for transient database failure so Stripe can retry", async () => {
    mockMethod(prisma.order, "findMany", async () => { throw new Error("Database temporarily unavailable"); });
    assert.equal((await POST(request())).status, 500);
  });

  it("records delayed money after stock was released for review without fulfilling or sending a normal receipt", async () => {
    const store = mockOrder({ status: "CANCELLED", paymentExpiresAt: new Date(Date.now() - 60_000) });
    assert.equal((await POST(request("checkout.session.async_payment_succeeded"))).status, 200);
    assert.equal((await POST(request("checkout.session.async_payment_succeeded"))).status, 200);
    assert.equal(store.stored.status, "CANCELLED");
    assert.equal(store.stored.paymentReviewRequired, true);
    assert.equal(store.events.mock.callCount(), 1);
    assert.match(String(store.events.mock.calls[0].arguments[0].data.note), /Stripe payment.*after the reservation ended/);
    assert.equal(store.receipts(), 0);
  });

  it("records review when the lease expired before the cleanup job ran", async () => {
    const store = mockOrder({ paymentExpiresAt: new Date(Date.now() - 60_000) });
    assert.equal((await POST(request())).status, 200);
    assert.equal(store.stored.status, "PENDING");
    assert.equal(store.stored.paymentReviewRequired, true);
    assert.equal(store.receipts(), 0);
  });

  it("acknowledges a replay after a refund without changing the order", async () => {
    const store = mockOrder({ status: "REFUNDED" });
    assert.equal((await POST(request())).status, 200);
    assert.equal(store.stored.status, "REFUNDED");
    assert.equal(store.writes.mock.callCount(), 0);
  });
});
