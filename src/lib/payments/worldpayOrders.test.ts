import { afterEach, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import type { Order, Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { confirmWorldpayPayment, startWorldpayCheckout, WorldpayCheckoutError } from "./worldpayOrders";

const checkoutUrl = "https://payments.worldpay.com/session/vinx-test";
const environment = {
  WORLDPAY_API_USERNAME: "test-user",
  WORLDPAY_API_PASSWORD: "test-password",
  WORLDPAY_ENTITY: "PO123456",
  WORLDPAY_WEBHOOK_SECRET: "test-webhook-secret",
  WORLDPAY_WEBHOOK_KEY_ID: "1",
  WORLDPAY_ENVIRONMENT: "try",
  WORLDPAY_STATEMENT_NAME: "Vinx",
  WORLDPAY_CURRENCIES: "USD",
  NEXTAUTH_URL: "https://vinx.example.test",
  SMTP_HOST: "",
  SMTP_USER: "",
  SMTP_PASSWORD: ""
};

let savedEnvironment: Record<string, string | undefined>;
let requests: Array<{ url: string; init?: RequestInit }>;
let restorePrismaMethods: Array<() => void>;

beforeEach(() => {
  savedEnvironment = Object.fromEntries(Object.keys(environment).map((key) => [key, process.env[key]]));
  Object.assign(process.env, environment);
  requests = [];
  restorePrismaMethods = [];
  mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(url), init });
    return new Response(JSON.stringify({ url: checkoutUrl }), {
      status: 201,
      headers: { "Content-Type": "application/json" }
    });
  });
  mock.method(console, "info", () => {});
});

afterEach(() => {
  mock.restoreAll();
  for (const restore of restorePrismaMethods) restore();
  for (const key of Object.keys(environment)) {
    const value = savedEnvironment[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

// Prisma delegates are proxies whose property descriptors have no function
// value. Track each method on a stable holder, then attach that tracked mock
// to the real imported delegate. Direct mock.method(delegate, ...) cannot
// inspect these generated methods, even though they are callable.
function mockPrismaMethod<T extends object, K extends keyof T, F extends (...args: never[]) => unknown>(
  target: T,
  key: K,
  implementation: F
) {
  const original = target[key];
  const holder = { method: original as (...args: never[]) => unknown };
  const tracked = mock.method(holder, "method", implementation);
  target[key] = tracked as T[K];
  restorePrismaMethods.push(() => { target[key] = original; });
  return tracked;
}

function makeOrder(overrides: Partial<Order> = {}): Order {
  return {
    id: "order123",
    userId: "buyer123",
    addressId: "address123",
    status: "PENDING",
    paymentProvider: "WORLDPAY",
    paymentRef: null,
    paymentCheckoutUrl: null,
    paymentReviewRequired: false,
    totalAmount: 12500,
    currency: "USD",
    paymentExpiresAt: new Date(Date.now() + 30 * 60_000),
    carrier: null,
    trackingNumber: null,
    trackingUrl: null,
    estimatedDelivery: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides
  };
}

/** A bounded store double: every database method these flows use is mocked. */
function mockOrders(initial: Order | null, options: {
  loseClaimTo?: Order;
  changeProviderAfterLookup?: Order["paymentProvider"];
} = {}) {
  let stored = initial ? { ...initial } : null;
  let successfulClaims = 0;
  let receiptLoads = 0;
  const writes: Prisma.OrderUpdateManyArgs[] = [];
  const lookups: Prisma.OrderFindFirstArgs[] = [];
  const events: Prisma.OrderStatusEventCreateArgs[] = [];

  const findUnique = mockPrismaMethod(prisma.order, "findUnique", async (args: Prisma.OrderFindUniqueArgs) => {
    if (!stored) return null;
    if (args.include) {
      // Exercise the real confirmation path while keeping SMTP disabled.
      receiptLoads++;
      return {
        ...stored,
        user: { name: "Test Buyer", email: "buyer@example.test" },
        address: { fullName: "Test Buyer", line1: "1 Test Street", city: "Accra", region: "Greater Accra" },
        items: []
      };
    }
    return { ...stored };
  });
  mockPrismaMethod(prisma.order, "findMany", async () => []);
  mockPrismaMethod(prisma.order, "findFirst", async (args: Prisma.OrderFindFirstArgs) => {
    lookups.push(args);
    if (!stored || !matches(stored, args.where)) return null;
    const result = { ...stored };
    if (options.changeProviderAfterLookup) stored.paymentProvider = options.changeProviderAfterLookup;
    return result;
  });
  mockPrismaMethod(prisma.order, "updateMany", async (args: Prisma.OrderUpdateManyArgs) => {
    writes.push(args);
    if (options.loseClaimTo && args.data.status !== "PAID") {
      stored = { ...options.loseClaimTo };
      return { count: 0 };
    }
    if (!stored || !matches(stored, args.where)) return { count: 0 };
    if (typeof args.data.status === "string") stored.status = args.data.status;
    if (typeof args.data.paymentRef === "string") stored.paymentRef = args.data.paymentRef;
    if (typeof args.data.paymentReviewRequired === "boolean") stored.paymentReviewRequired = args.data.paymentReviewRequired;
    successfulClaims++;
    return { count: 1 };
  });
  mockPrismaMethod(prisma.order, "update", async (args: Prisma.OrderUpdateArgs) => {
    assert.ok(stored);
    if (typeof args.data.paymentCheckoutUrl === "string") stored.paymentCheckoutUrl = args.data.paymentCheckoutUrl;
    return { ...stored };
  });
  mockPrismaMethod(prisma.orderStatusEvent, "create", async (args: Prisma.OrderStatusEventCreateArgs) => {
    events.push(args);
    return { id: `event${events.length}`, ...args.data, createdAt: new Date() };
  });
  const transaction = mockPrismaMethod(prisma, "$transaction", async (work: (tx: Prisma.TransactionClient) => Promise<unknown>) => work(prisma));

  return {
    state: () => stored,
    claims: () => successfulClaims,
    receipts: () => receiptLoads,
    writes,
    lookups,
    events,
    findUnique,
    transaction
  };
}

function matches(order: Order, where?: Prisma.OrderWhereInput): boolean {
  if (!where) return true;
  if (where.OR && !where.OR.some((branch) => matches(order, branch))) return false;
  for (const key of ["id", "userId", "status", "paymentProvider", "paymentRef", "paymentCheckoutUrl", "paymentReviewRequired", "totalAmount", "currency"] as const) {
    const expected = where[key];
    if (expected !== undefined && (expected === null || typeof expected !== "object") && order[key] !== expected) return false;
  }
  if (where.status && typeof where.status === "object" && Array.isArray(where.status.in) && !where.status.in.includes(order.status)) return false;
  const expiry = where.paymentExpiresAt;
  if (expiry === null && order.paymentExpiresAt !== null) return false;
  if (expiry && typeof expiry === "object" && !(expiry instanceof Date)) {
    if (expiry.gte && (!order.paymentExpiresAt || order.paymentExpiresAt < dateValue(expiry.gte))) return false;
    if (expiry.gt && (!order.paymentExpiresAt || order.paymentExpiresAt <= dateValue(expiry.gt))) return false;
    if (expiry.lte && (!order.paymentExpiresAt || order.paymentExpiresAt > dateValue(expiry.lte))) return false;
  }
  return true;
}

function dateValue(value: unknown): Date {
  assert.ok(value instanceof Date || typeof value === "string", "the mocked store expects literal date constraints");
  return new Date(value);
}

async function rejectsCheckout(status: number) {
  await assert.rejects(startWorldpayCheckout("order123", "buyer123"), (error: unknown) => {
    assert.ok(error instanceof WorldpayCheckoutError);
    assert.equal(error.status, status);
    return true;
  });
  assert.equal(requests.length, 0, "invalid orders must never create a provider session");
}

describe("starting Worldpay checkout", () => {
  it("requires merchant configuration before any order or provider call", async () => {
    const store = mockOrders(makeOrder());
    delete process.env.WORLDPAY_WEBHOOK_SECRET;
    await rejectsCheckout(503);
    assert.equal(store.findUnique.mock.callCount(), 0);
    assert.equal(store.transaction.mock.callCount(), 0);
  });

  for (const [name, overrides, status] of [
    ["missing orders", null, 404],
    ["another customer's order", { userId: "someone-else" }, 404],
    ["another payment provider", { paymentProvider: "PAYSTACK" }, 409],
    ["already paid orders", { status: "PAID" }, 409],
    ["payments awaiting review", { paymentReviewRequired: true }, 409],
    ["missing reservation expiry", { paymentExpiresAt: null }, 409],
    ["expired reservations", { paymentExpiresAt: new Date(0) }, 409],
    ["unsupported currencies", { currency: "EUR" }, 409]
  ] as Array<[string, Partial<Order> | null, number]>) {
    it(`rejects ${name} before creating a payment session`, async () => {
      const store = mockOrders(overrides === null ? null : makeOrder(overrides));
      await rejectsCheckout(status);
      assert.equal(store.transaction.mock.callCount(), 0);
      assert.equal(store.writes.length, 0);
    });
  }

  it("rejects a reservation too short for Worldpay's minimum session lifetime", async () => {
    const store = mockOrders(makeOrder({ paymentExpiresAt: new Date(Date.now() + 3 * 60_000) }));
    await rejectsCheckout(409);
    assert.equal(store.transaction.mock.callCount(), 0);
  });

  it("does not reopen a historical GHS session even when the merchant still supports GHS", async () => {
    process.env.WORLDPAY_CURRENCIES = "USD,GHS";
    const store = mockOrders(makeOrder({ currency: "GHS", paymentRef: "vinx_legacy_ghs", paymentCheckoutUrl: checkoutUrl }));
    await rejectsCheckout(409);
    assert.equal(store.transaction.mock.callCount(), 0);
    assert.equal(store.writes.length, 0);
  });

  it("does not create a USD payment when the merchant approves only GHS", async () => {
    process.env.WORLDPAY_CURRENCIES = "GHS";
    const store = mockOrders(makeOrder());
    await rejectsCheckout(409);
    assert.equal(store.transaction.mock.callCount(), 0);
    assert.equal(store.writes.length, 0);
  });

  it("sends the stored amount and currency, and reuses its session on repeated starts", async () => {
    const store = mockOrders(makeOrder({ totalAmount: 98765 }));
    assert.deepEqual(await startWorldpayCheckout("order123", "buyer123"), { authorizationUrl: checkoutUrl });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, "https://try.access.worldpay.com/payment_pages");
    const request = JSON.parse(String(requests[0].init?.body));
    assert.deepEqual(request.value, { amount: 98765, currency: "USD" });
    assert.deepEqual(request.merchant, { entity: "PO123456" });
    assert.match(request.transactionReference, /^vinx_[a-f0-9]{32}$/);
    assert.equal(request.transactionReference, store.state()?.paymentRef);
    assert.equal(store.state()?.paymentCheckoutUrl, checkoutUrl);

    const reference = store.state()?.paymentRef;
    assert.deepEqual(await startWorldpayCheckout("order123", "buyer123"), { authorizationUrl: checkoutUrl });
    assert.equal(requests.length, 1, "retrying must not create another payable provider session");
    assert.equal(store.state()?.paymentRef, reference);
    assert.equal(store.transaction.mock.callCount(), 1);
  });

  it("reuses the winning session after a concurrent request wins the conditional claim", async () => {
    const winner = makeOrder({ paymentRef: "vinx_winning_reference", paymentCheckoutUrl: checkoutUrl });
    const store = mockOrders(makeOrder(), { loseClaimTo: winner });
    assert.deepEqual(await startWorldpayCheckout("order123", "buyer123"), { authorizationUrl: checkoutUrl });
    assert.equal(requests.length, 0);
    assert.equal(store.state()?.paymentRef, winner.paymentRef);
    assert.equal(store.claims(), 0);
  });

  it("refuses a lost claim without a usable winner instead of opening another payment", async () => {
    const store = mockOrders(makeOrder(), { loseClaimTo: makeOrder({ paymentRef: "vinx_incomplete_claim" }) });
    await rejectsCheckout(409);
    assert.equal(store.claims(), 0);
  });
});

describe("confirming signed Worldpay settlements", () => {
  const payment = { reference: "vinx_payment123", amount: 12500, currency: "GHS" };
  // Receipts initiated before the USD switch must keep their original currency.
  const makeSettlementOrder = (overrides: Partial<Order> = {}) => makeOrder({ currency: payment.currency, ...overrides });

  it("ignores an unknown reference without trying to fulfill an order", async () => {
    const store = mockOrders(makeSettlementOrder({ paymentRef: "different_reference" }));
    assert.deepEqual(await confirmWorldpayPayment(payment), { ok: true, ignored: true });
    assert.equal(store.findUnique.mock.callCount(), 0);
    assert.equal(store.writes.length, 0);
    assert.equal(store.events.length, 0);
  });

  it("does not match an order belonging to another provider even when the reference matches", async () => {
    const store = mockOrders(makeSettlementOrder({ paymentProvider: "PAYSTACK", paymentRef: payment.reference }));
    assert.deepEqual(await confirmWorldpayPayment(payment), { ok: true, ignored: true });
    assert.deepEqual(store.lookups[0].where, { paymentProvider: "WORLDPAY", paymentRef: payment.reference });
    assert.equal(store.writes.length, 0);
    assert.equal(store.state()?.status, "PENDING");
  });

  it("checks the provider again before applying the settlement", async () => {
    const store = mockOrders(makeSettlementOrder({ paymentRef: payment.reference }), { changeProviderAfterLookup: "PAYSTACK" });
    const result = await confirmWorldpayPayment(payment);
    assert.equal(result.ok, false);
    assert.equal(store.writes.length, 0);
    assert.equal(store.state()?.status, "PENDING");
  });

  for (const [name, changed] of [
    ["amount", { amount: 1 }],
    ["currency", { currency: "USD" }]
  ] as const) {
    it(`rejects a verified ${name} that differs from the stored order`, async () => {
      const store = mockOrders(makeSettlementOrder({ paymentRef: payment.reference }));
      const result = await confirmWorldpayPayment({ ...payment, ...changed });
      assert.equal(result.ok, false);
      assert.equal(store.writes.length, 0);
      assert.equal(store.events.length, 0);
      assert.equal(store.state()?.status, "PENDING");
    });
  }

  it("applies concurrent duplicate notifications once and records one paid event", async () => {
    const store = mockOrders(makeSettlementOrder({ paymentRef: payment.reference }));
    const results = await Promise.all([confirmWorldpayPayment(payment), confirmWorldpayPayment(payment)]);
    assert.equal(results.every((result) => result.ok), true);
    assert.equal(store.state()?.status, "PAID");
    assert.equal(store.state()?.paymentRef, payment.reference);
    assert.equal(store.claims(), 1);
    assert.equal(store.events.length, 1);
    assert.equal(store.events[0].data.status, "PAID");
    assert.equal(store.receipts(), 1);

    await confirmWorldpayPayment(payment);
    assert.equal(store.claims(), 1, "a later delivery must also be idempotent");
    assert.equal(store.events.length, 1);
    assert.equal(requests.length, 0, "verified settlement handling must not create or charge another session");
  });

  for (const [name, overrides] of [
    ["cancelled", { status: "CANCELLED" }],
    ["expired", { paymentExpiresAt: new Date(0) }]
  ] as Array<[string, Partial<Order>]>) {
    it(`records an exact payment received after a reservation is ${name} once for review`, async () => {
      const order = makeSettlementOrder({ paymentRef: payment.reference, ...overrides });
      const store = mockOrders(order);
      const results = await Promise.all([confirmWorldpayPayment(payment), confirmWorldpayPayment(payment)]);
      assert.deepEqual(results, [{ ok: true, paymentReview: true }, { ok: true, paymentReview: true }]);
      assert.equal(store.state()?.paymentReviewRequired, true);
      assert.equal(store.state()?.status, order.status, "late capture cannot fulfill released inventory");
      assert.equal(store.claims(), 1);
      assert.equal(store.events.length, 1);
      assert.equal(store.events[0].data.status, order.status);
      assert.match(store.events[0].data.note ?? "", /review|reconcile|refund/i);
      assert.equal(store.receipts(), 0, "a payment awaiting review must not send an order confirmation");

      const writes = store.writes.length;
      assert.deepEqual(await confirmWorldpayPayment(payment), { ok: true, paymentReview: true });
      assert.equal(store.writes.length, writes);
      assert.equal(store.events.length, 1);
    });
  }

  it("does not flag an expired order for review when the amount or currency does not match", async () => {
    const store = mockOrders(makeSettlementOrder({ paymentRef: payment.reference, paymentExpiresAt: new Date(0) }));
    assert.equal((await confirmWorldpayPayment({ ...payment, amount: 1 })).ok, false);
    assert.equal((await confirmWorldpayPayment({ ...payment, currency: "USD" })).ok, false);
    assert.equal(store.state()?.paymentReviewRequired, false);
    assert.equal(store.state()?.status, "PENDING");
    assert.equal(store.writes.length, 0);
    assert.equal(store.events.length, 0);
    assert.equal(store.receipts(), 0);
  });

  it("acknowledges an exact duplicate after refund without reopening payment review", async () => {
    const store = mockOrders(makeSettlementOrder({ paymentRef: payment.reference, status: "REFUNDED" }));
    assert.deepEqual(await confirmWorldpayPayment(payment), { ok: true, alreadyPaid: true });
    assert.equal(store.state()?.status, "REFUNDED");
    assert.equal(store.state()?.paymentReviewRequired, false);
    assert.equal(store.writes.length, 0);
    assert.equal(store.events.length, 0);
    assert.equal(store.receipts(), 0);
  });
});
