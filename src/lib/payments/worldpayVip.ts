import { randomUUID } from "crypto";
import { prisma } from "@/lib/prisma";
import { STORE_CURRENCY } from "@/lib/currency";
import { readSettings } from "@/lib/siteSettings";
import { planPrice, VIP_PLANS, type VipPlan } from "@/lib/vip";
import { createWorldpayPaymentPage, getWorldpayConfig } from "./worldpay";
import { markVipPaid } from "./markVipPaid";

export class WorldpayVipCheckoutError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

/** The caller supplies a plan only; pricing always comes from saved settings. */
export async function startWorldpayVipCheckout(userId: string, plan: VipPlan) {
  const config = getWorldpayConfig();
  if (!config?.currencies.includes(STORE_CURRENCY)) {
    throw new WorldpayVipCheckoutError("VIP payments are currently unavailable. Please try again later.", 503);
  }
  const amount = planPrice(await readSettings(), plan);
  if (amount === null) throw new WorldpayVipCheckoutError("This VIP plan is not available yet.", 409);

  return prisma.$transaction(async (tx) => {
    // Lock the membership owner before looking for a pending checkout. Two
    // requests for one plan must never expose two payable sessions. A
    // Serializable conflict safely asks the second request to retry.
    const user = await tx.user.update({ where: { id: userId }, data: { updatedAt: new Date() }, select: { id: true } });
    const existing = await tx.vipPurchase.findFirst({
      where: {
        userId: user.id, plan, paymentProvider: "WORLDPAY", status: "PENDING",
        paymentExpiresAt: { gt: new Date() }
      },
      orderBy: { createdAt: "desc" }
    });
    if (existing) {
      // Hosted pages expire one minute before the recorded preparation
      // window. Do not send the customer back to a link that is expiring.
      if (!existing.paymentExpiresAt || existing.paymentExpiresAt.getTime() <= Date.now() + 60_000) {
        throw new WorldpayVipCheckoutError("Your previous VIP payment link is expiring. Please wait a minute before starting again.", 409);
      }
      if (existing.amount !== amount || existing.currency !== STORE_CURRENCY) {
        throw new WorldpayVipCheckoutError("A VIP payment is already in progress at the previous price. Complete it or wait for that payment link to expire before starting again.", 409);
      }
      if (!existing.paymentCheckoutUrl) {
        throw new WorldpayVipCheckoutError("A VIP payment is already being prepared. Please try again shortly.", 409);
      }
      return { authorizationUrl: existing.paymentCheckoutUrl };
    }

    const reference = `vinxvip_${randomUUID().replaceAll("-", "")}`;
    const expiresAt = new Date(Date.now() + 30 * 60_000);
    const purchase = await tx.vipPurchase.create({
      data: {
        userId: user.id, plan, amount, currency: STORE_CURRENCY,
        periodDays: VIP_PLANS[plan].days, paymentProvider: "WORLDPAY",
        paymentRef: reference, paymentExpiresAt: expiresAt
      }
    });
    const callback = `/api/payments/worldpay/vip-callback?purchaseId=${encodeURIComponent(purchase.id)}`;
    const result = await createWorldpayPaymentPage({
      reference, orderId: purchase.id, amount, currency: STORE_CURRENCY,
      expiresAt, returnPath: callback
    }, config);
    await tx.vipPurchase.update({ where: { id: purchase.id }, data: { paymentCheckoutUrl: result.authorizationUrl } });
    return result;
  }, { isolationLevel: "Serializable", maxWait: 5_000, timeout: 15_000 });
}

/** Invoked only after the Worldpay event's raw body has a valid signature. */
export async function confirmWorldpayVipPayment(payment: { reference: string; amount: number; currency: string }) {
  const purchase = await prisma.vipPurchase.findFirst({
    where: { paymentRef: payment.reference, paymentProvider: "WORLDPAY" }
  });
  if (!purchase) return { ok: true as const, ignored: true };
  // A late captured membership payment still buys its complete period. There
  // is no inventory to release, and its expiry only limits the checkout link.
  return markVipPaid(purchase.id, payment.reference, payment.amount, payment.currency, "WORLDPAY");
}
