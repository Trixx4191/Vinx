import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { Prisma, VipPurchase } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { confirmWorldpayVipPayment, startWorldpayVipCheckout, WorldpayVipCheckoutError } from "./worldpayVip";
import { markVipPaid } from "./markVipPaid";

const checkoutUrl = "https://payments.worldpay.com/vip-session";
type TransactionOptions = { isolationLevel?: Prisma.TransactionIsolationLevel; maxWait?: number; timeout?: number };
const environment = {
  NEXTAUTH_URL: "https://vinx.example",
  WORLDPAY_API_USERNAME: "test-merchant", WORLDPAY_API_PASSWORD: "test-password",
  WORLDPAY_ENTITY: "PO-test", WORLDPAY_ENVIRONMENT: "try", WORLDPAY_STATEMENT_NAME: "Vinx",
  WORLDPAY_WEBHOOK_KEY_ID: "1", WORLDPAY_WEBHOOK_SECRET: "test-webhook-secret",
  WORLDPAY_CURRENCIES: "USD", SMTP_HOST: "", SMTP_USER: "", SMTP_PASSWORD: ""
};
let previous: Record<string, string | undefined>;
let restoreMethods: Array<() => void>;
let requests: Array<{ url: string; init?: RequestInit }>;

beforeEach(() => {
  previous = Object.fromEntries(Object.keys(environment).map((key) => [key, process.env[key]]));
  Object.assign(process.env, environment);
  restoreMethods = [];
  requests = [];
  mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(url), init });
    return Response.json({ url: checkoutUrl });
  });
  mock.method(console, "info", () => {});
});
afterEach(() => {
  mock.restoreAll();
  for (const restore of restoreMethods) restore();
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function mockPrisma<T extends object, K extends keyof T, F extends (...args: never[]) => unknown>(target: T, key: K, implementation: F) {
  const original = target[key];
  const holder = { method: original as (...args: never[]) => unknown };
  const tracked = mock.method(holder, "method", implementation);
  target[key] = tracked as T[K];
  restoreMethods.push(() => { target[key] = original; });
  return tracked;
}

function purchase(overrides: Partial<VipPurchase> = {}): VipPurchase {
  return {
    id: "vip123", userId: "buyer123", plan: "MONTH", amount: 2500, currency: "USD",
    paymentProvider: "WORLDPAY", paymentRef: "vinxvip_reference", paymentCheckoutUrl: null,
    paymentExpiresAt: new Date(Date.now() + 30 * 60_000), periodDays: 30, status: "PENDING",
    periodStart: null, periodEnd: null, createdAt: new Date(), paidAt: null,
    ...overrides
  };
}

function store(initial: VipPurchase | null = null, settings: Record<string, string> = {
  vipPriceMonth: "2500", vipPriceYear: "24000", vipPriceCurrency: "USD"
}) {
  let saved = initial ? { ...initial } : null;
  let receiptLoads = 0;
  let membershipWrites = 0;
  const owner = { id: "buyer123", vipUntil: null as Date | null, vipSince: null as Date | null };
  const creates: Prisma.VipPurchaseCreateArgs[] = [];
  const transactions: TransactionOptions[] = [];
  mockPrisma(prisma.siteSetting, "findMany", async () => Object.entries(settings).map(([key, value]) => ({ key, value, updatedAt: new Date() })));
  mockPrisma(prisma.user, "findUnique", async () => ({ ...owner }));
  mockPrisma(prisma.user, "update", async (args: Prisma.UserUpdateArgs) => {
    if (args.data.vipUntil instanceof Date) {
      owner.vipUntil = args.data.vipUntil;
      owner.vipSince = args.data.vipSince instanceof Date ? args.data.vipSince : null;
      membershipWrites++;
    }
    return { ...owner };
  });
  mockPrisma(prisma.vipPurchase, "findFirst", async (args: Prisma.VipPurchaseFindFirstArgs) => matches(saved, args.where) ? { ...saved } : null);
  mockPrisma(prisma.vipPurchase, "findUnique", async (args: Prisma.VipPurchaseFindUniqueArgs) => {
    if (args.select) {
      receiptLoads++;
      return saved ? { ...saved, user: { email: "buyer@example.test", name: "Test Buyer" } } : null;
    }
    return saved ? { ...saved } : null;
  });
  mockPrisma(prisma.vipPurchase, "create", async (args: Prisma.VipPurchaseCreateArgs) => {
    creates.push(args);
    saved = purchase(args.data as Partial<VipPurchase>);
    return { ...saved };
  });
  mockPrisma(prisma.vipPurchase, "update", async (args: Prisma.VipPurchaseUpdateArgs) => {
    assert.ok(saved);
    if (typeof args.data.paymentCheckoutUrl === "string") saved.paymentCheckoutUrl = args.data.paymentCheckoutUrl;
    if (args.data.periodStart instanceof Date) saved.periodStart = args.data.periodStart;
    if (args.data.periodEnd instanceof Date) saved.periodEnd = args.data.periodEnd;
    return { ...saved };
  });
  mockPrisma(prisma.vipPurchase, "updateMany", async (args: Prisma.VipPurchaseUpdateManyArgs) => {
    if (!matches(saved, args.where)) return { count: 0 };
    assert.ok(saved);
    if (typeof args.data.status === "string") saved.status = args.data.status;
    if (typeof args.data.paymentRef === "string") saved.paymentRef = args.data.paymentRef;
    if (args.data.paidAt instanceof Date) saved.paidAt = args.data.paidAt;
    return { count: 1 };
  });
  mockPrisma(prisma, "$transaction", async (work: (tx: Prisma.TransactionClient) => Promise<unknown>, options: TransactionOptions) => {
    transactions.push(options);
    return work(prisma);
  });
  return { state: () => saved, creates, transactions, membershipWrites: () => membershipWrites, receiptLoads: () => receiptLoads, owner };
}

function matches(saved: VipPurchase | null, where?: Prisma.VipPurchaseWhereInput): boolean {
  if (!saved) return false;
  if (!where) return true;
  for (const key of ["id", "userId", "plan", "paymentProvider", "paymentRef", "status", "amount", "currency"] as const) {
    const expected = where[key];
    if ((expected === null || typeof expected === "string" || typeof expected === "number") && saved[key] !== expected) return false;
  }
  const expiry = where.paymentExpiresAt;
  if (expiry && typeof expiry === "object" && !(expiry instanceof Date) && expiry.gt instanceof Date) {
    if (!saved.paymentExpiresAt || saved.paymentExpiresAt <= expiry.gt) return false;
  }
  return true;
}

describe("Worldpay USD VIP checkout", () => {
  it("requires a configured USD card merchant before creating a purchase", async () => {
    const db = store();
    process.env.WORLDPAY_CURRENCIES = "GHS";
    await assert.rejects(startWorldpayVipCheckout("buyer123", "MONTH"), (error: unknown) => error instanceof WorldpayVipCheckoutError && error.status === 503);
    assert.equal(db.creates.length, 0);
    assert.equal(requests.length, 0);
  });

  it("does not reinterpret unmarked legacy membership prices as dollars", async () => {
    const db = store(null, { vipPriceMonth: "2500", vipPriceYear: "24000" });
    await assert.rejects(startWorldpayVipCheckout("buyer123", "MONTH"), (error: unknown) => error instanceof WorldpayVipCheckoutError && error.status === 409);
    assert.equal(db.creates.length, 0);
    assert.equal(requests.length, 0);
  });

  it("uses server prices in USD cents and returns to the membership callback", async () => {
    const db = store();
    assert.deepEqual(await startWorldpayVipCheckout("buyer123", "YEAR"), { authorizationUrl: checkoutUrl });
    assert.equal(db.creates[0].data.amount, 24000);
    assert.equal(db.creates[0].data.currency, "USD");
    assert.equal(db.creates[0].data.paymentProvider, "WORLDPAY");
    assert.equal(db.creates[0].data.periodDays, 365);
    assert.match(String(db.creates[0].data.paymentRef), /^vinxvip_[a-f0-9]{32}$/);
    const payload = JSON.parse(String(requests[0].init?.body));
    assert.deepEqual(payload.value, { currency: "USD", amount: 24000 });
    assert.equal(new URL(payload.resultURLs.successURL).pathname, "/api/payments/worldpay/vip-callback");
    assert.equal(new URL(payload.resultURLs.successURL).searchParams.get("purchaseId"), "vip123");
    assert.equal(db.state()?.paymentCheckoutUrl, checkoutUrl);
    assert.equal(db.transactions[0].isolationLevel, "Serializable");
  });

  it("reuses one pending session and reference when the customer clicks again", async () => {
    const db = store();
    await startWorldpayVipCheckout("buyer123", "MONTH");
    const reference = db.state()?.paymentRef;
    assert.deepEqual(await startWorldpayVipCheckout("buyer123", "MONTH"), { authorizationUrl: checkoutUrl });
    assert.equal(db.creates.length, 1);
    assert.equal(requests.length, 1);
    assert.equal(db.state()?.paymentRef, reference);
  });

  it("does not replace an active session after its plan price changed", async () => {
    const db = store(purchase({ amount: 2000, paymentCheckoutUrl: checkoutUrl }));
    await assert.rejects(startWorldpayVipCheckout("buyer123", "MONTH"), (error: unknown) => error instanceof WorldpayVipCheckoutError && error.status === 409);
    assert.equal(db.creates.length, 0);
    assert.equal(requests.length, 0);
    assert.equal(db.state()?.amount, 2000);
  });

  it("does not return an expired hosted link or replace its still-pending reference", async () => {
    const db = store(purchase({ paymentCheckoutUrl: checkoutUrl, paymentExpiresAt: new Date(Date.now() + 30_000) }));
    await assert.rejects(startWorldpayVipCheckout("buyer123", "MONTH"), (error: unknown) => error instanceof WorldpayVipCheckoutError && error.status === 409);
    assert.equal(db.creates.length, 0);
    assert.equal(requests.length, 0);
  });

  it("does not reuse another customer's purchase", async () => {
    const db = store(purchase({ userId: "another-buyer", paymentCheckoutUrl: "https://payments.worldpay.com/another" }));
    await startWorldpayVipCheckout("buyer123", "MONTH");
    assert.equal(db.creates.length, 1);
    assert.equal(db.state()?.userId, "buyer123");
    assert.equal(requests.length, 1);
  });
});

describe("confirmed Worldpay VIP settlement", () => {
  const payment = { reference: "vinxvip_reference", amount: 2500, currency: "USD" };

  it("ignores unknown references and purchases owned by another provider", async () => {
    store(purchase({ paymentProvider: "PAYSTACK" }));
    assert.deepEqual(await confirmWorldpayVipPayment(payment), { ok: true, ignored: true });
    assert.deepEqual(await confirmWorldpayVipPayment({ ...payment, reference: "unknown" }), { ok: true, ignored: true });
  });

  it("checks amount, currency, reference and provider before applying membership", async () => {
    const db = store(purchase());
    assert.equal((await confirmWorldpayVipPayment({ ...payment, amount: 2499 })).ok, false);
    assert.equal((await confirmWorldpayVipPayment({ ...payment, currency: "GHS" })).ok, false);
    assert.equal((await markVipPaid("vip123", "wrong-reference", 2500, "USD", "WORLDPAY")).ok, false);
    assert.equal((await markVipPaid("vip123", payment.reference, 2500, "USD", "PAYSTACK")).ok, false);
    assert.equal(db.membershipWrites(), 0);
    assert.equal(db.state()?.status, "PENDING");
  });

  it("applies a complete period for a late authenticated capture", async () => {
    const db = store(purchase({ paymentExpiresAt: new Date(0) }));
    const before = Date.now();
    const result = await confirmWorldpayVipPayment(payment);
    assert.equal(result.ok, true);
    assert.equal(db.state()?.status, "PAID");
    assert.equal(db.membershipWrites(), 1);
    assert.ok(db.owner.vipUntil!.getTime() >= before + 30 * 86_400_000);
    assert.equal(db.receiptLoads(), 1);
  });

  it("concurrent and repeated settlement notifications extend membership once", async () => {
    const db = store(purchase());
    const results = await Promise.all([confirmWorldpayVipPayment(payment), confirmWorldpayVipPayment(payment)]);
    assert.ok(results.every((result) => result.ok));
    const until = db.owner.vipUntil!.getTime();
    await confirmWorldpayVipPayment(payment);
    assert.equal(db.owner.vipUntil!.getTime(), until);
    assert.equal(db.membershipWrites(), 1);
    assert.equal(db.receiptLoads(), 1);
  });

  it("a refunded purchase cannot be applied again or hide a currency mismatch", async () => {
    const db = store(purchase({ status: "REFUNDED" }));
    assert.deepEqual(await confirmWorldpayVipPayment(payment), { ok: true, alreadyApplied: true });
    assert.equal((await confirmWorldpayVipPayment({ ...payment, currency: "GHS" })).ok, false);
    assert.equal(db.state()?.status, "REFUNDED");
    assert.equal(db.membershipWrites(), 0);
  });

  it("still verifies and applies pre-existing Paystack purchases in their stored currency", async () => {
    const db = store(purchase({ paymentProvider: "PAYSTACK", currency: "GHS" }));
    const result = await markVipPaid("vip123", payment.reference, 2500, "GHS", "PAYSTACK");
    assert.equal(result.ok, true);
    assert.equal(db.membershipWrites(), 1);
    assert.equal(db.state()?.currency, "GHS");
  });
});
