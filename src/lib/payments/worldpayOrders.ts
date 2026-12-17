import { randomUUID } from "crypto";
import { prisma } from "@/lib/prisma";
import { markOrderPaid } from "./markOrderPaid";
import { canStartWorldpayPayment, createWorldpayPaymentPage, getWorldpayConfig } from "./worldpay";
import { STORE_CURRENCY } from "@/lib/currency";

export class WorldpayCheckoutError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

export async function startWorldpayCheckout(orderId: string, userId: string) {
  const config = getWorldpayConfig();
  if (!config) throw new WorldpayCheckoutError("Card checkout is currently unavailable. Please try again later.", 503);

  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order || order.userId !== userId) throw new WorldpayCheckoutError("Order not found", 404);
  if (order.paymentProvider !== "WORLDPAY" || order.status !== "PENDING" || order.paymentReviewRequired || !order.paymentExpiresAt || order.paymentExpiresAt.getTime() <= Date.now() + 60_000) {
    throw new WorldpayCheckoutError("This order is no longer payable.", 409);
  }
  if (order.currency !== STORE_CURRENCY || !config.currencies.includes(order.currency)) throw new WorldpayCheckoutError("This order cannot be paid in USD. Please place a new order.", 409);
  if (order.paymentCheckoutUrl) return { authorizationUrl: order.paymentCheckoutUrl };
  if (!canStartWorldpayPayment(order)) throw new WorldpayCheckoutError("The payment window is closing. Please place a new order after this reservation expires.", 409);

  // The conditional claim serializes concurrent starts. The transaction keeps
  // the reference and hosted URL together, so retrying Pay now reuses the same
  // session instead of replacing a reference someone may already be paying.
  // The external request is bounded to eight seconds; no card is charged here.
  return prisma.$transaction(async (tx) => {
    const reference = `vinx_${randomUUID().replaceAll("-", "")}`;
    const claimed = await tx.order.updateMany({
      where: {
        id: order.id, userId, status: "PENDING", paymentProvider: "WORLDPAY",
        paymentRef: null, paymentCheckoutUrl: null,
        paymentExpiresAt: { gte: new Date(Date.now() + 360_000) }
      },
      data: { paymentRef: reference }
    });
    if (claimed.count !== 1) {
      const current = await tx.order.findUnique({ where: { id: order.id } });
      if (current?.status === "PENDING" && current.userId === userId && current.paymentProvider === "WORLDPAY" && !current.paymentReviewRequired && current.currency === STORE_CURRENCY && current.totalAmount === order.totalAmount && current.paymentExpiresAt && current.paymentExpiresAt.getTime() > Date.now() + 60_000 && current.paymentCheckoutUrl) {
        return { authorizationUrl: current.paymentCheckoutUrl };
      }
      throw new WorldpayCheckoutError("Payment could not be started. Please refresh this order and try again.", 409);
    }

    const checkout = await createWorldpayPaymentPage({
      reference, orderId: order.id,
      amount: order.totalAmount, currency: order.currency,
      expiresAt: order.paymentExpiresAt!
    }, config);
    await tx.order.update({ where: { id: order.id }, data: { paymentCheckoutUrl: checkout.authorizationUrl } });
    return checkout;
  }, { maxWait: 5_000, timeout: 15_000 });
}

/** Called only after the raw webhook body has passed HMAC verification. */
export async function confirmWorldpayPayment(payment: { reference: string; amount: number; currency: string }) {
  const order = await prisma.order.findFirst({
    where: { paymentProvider: "WORLDPAY", paymentRef: payment.reference }
  });
  // The merchant account can send events for applications other than Vinx.
  if (!order) return { ok: true as const, ignored: true };
  return markOrderPaid(order.id, payment.reference, payment.amount, payment.currency, "WORLDPAY");
}
