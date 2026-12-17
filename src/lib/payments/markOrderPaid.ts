import { prisma } from "@/lib/prisma";
import { expirePendingOrders } from "@/lib/orders";
import { sendOrderConfirmation } from "@/lib/email/notifications";
import type { PaymentProvider } from "@prisma/client";

type ReviewOrder = { id: string };
type ReviewProvider = "WORLDPAY" | "STRIPE";

/** A genuine late capture is a reconciliation task, never a lost notification. */
async function recordPaymentReview(order: ReviewOrder, paymentRef: string, amount: number, currency: string, provider: ReviewProvider) {
  return prisma.$transaction(async (tx) => {
    const claimed = await tx.order.updateMany({
      where: {
        id: order.id, paymentProvider: provider, paymentRef,
        totalAmount: amount, currency, paymentReviewRequired: false,
        OR: [
          { status: { in: ["CANCELLED", "FAILED"] } },
          { status: "PENDING", paymentExpiresAt: { lte: new Date() } }
        ]
      },
      data: { paymentReviewRequired: true }
    });
    if (claimed.count === 1) {
      const reviewedOrder = await tx.order.findUnique({ where: { id: order.id } });
      if (!reviewedOrder) throw new Error("Order disappeared while recording payment review");
      await tx.orderStatusEvent.create({
        data: {
          orderId: order.id, status: reviewedOrder.status,
          note: `${provider === "STRIPE" ? "Stripe" : "Worldpay"} payment ${paymentRef} received after the reservation ended. Review inventory and reconcile or refund this payment before fulfillment.`
        }
      });
      return { ok: true as const, paymentReview: true };
    }
    const current = await tx.order.findUnique({ where: { id: order.id } });
    if (current && current.paymentProvider === provider && current.paymentRef === paymentRef && current.totalAmount === amount && current.currency === currency && (current.paymentReviewRequired || ["PAID", "SHIPPED", "DELIVERED", "REFUNDED"].includes(current.status))) {
      return { ok: true as const, paymentReview: current.paymentReviewRequired };
    }
    return { ok: false as const, reason: "Order changed before payment review could be recorded" };
  });
}

/**
 * The only function in the codebase allowed to mark an order PAID.
 * Called after a provider API check or a cryptographically authenticated
 * payment notification — never after a browser claims success.
 *
 * Idempotent on purpose: webhooks can and do arrive more than once, and a
 * user can also land back on our callback URL after a webhook already did
 * this. Re-running this for an already-PAID order is a safe no-op.
 */
export async function markOrderPaid(orderId: string, paymentRef: string, verifiedAmount: number, verifiedCurrency: string, expectedProvider?: PaymentProvider) {
  const reviewProvider = expectedProvider === "WORLDPAY" || expectedProvider === "STRIPE" ? expectedProvider : null;
  await expirePendingOrders();
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order) {
    return { ok: false as const, reason: "Order not found" };
  }

  if (expectedProvider && order.paymentProvider !== expectedProvider) {
    return { ok: false as const, reason: "Payment provider does not belong to this order" };
  }
  if (order.paymentRef && order.paymentRef !== paymentRef) {
    return { ok: false as const, reason: "Payment reference does not belong to this order" };
  }

  // The amount/currency the provider confirms must match what we charged
  // for. If a webhook or callback ever disagreed with our own database
  // total, that's a sign of tampering or a provider-side bug — refuse to
  // mark paid rather than trust the incoming number.
  if (verifiedAmount !== order.totalAmount || verifiedCurrency !== order.currency) {
    return { ok: false as const, reason: "Amount/currency mismatch — refusing to mark paid" };
  }

  if (reviewProvider && order.paymentReviewRequired) {
    return { ok: true as const, paymentReview: true };
  }

  if (["PAID", "SHIPPED", "DELIVERED"].includes(order.status) || (reviewProvider && order.status === "REFUNDED")) {
    return { ok: true as const, alreadyPaid: true };
  }

  if (order.status !== "PENDING" || (order.paymentExpiresAt && order.paymentExpiresAt <= new Date())) {
    if (reviewProvider) {
      return recordPaymentReview(order, paymentRef, verifiedAmount, verifiedCurrency, reviewProvider);
    }
    return { ok: false as const, reason: "Order is no longer payable" };
  }

  // The claim is a conditional update, not the read above. Paystack's webhook
  // and the customer's browser redirect routinely arrive within milliseconds
  // of each other; with a read-then-write both saw PENDING, both marked the
  // order PAID and both sent a receipt. Only the caller whose update actually
  // moves the row out of PENDING carries on — the other stops here.
  const claimed = await prisma.order.updateMany({
    where: {
      id: orderId, status: "PENDING", paymentProvider: order.paymentProvider,
      paymentRef: order.paymentRef, totalAmount: verifiedAmount, currency: verifiedCurrency,
      OR: [{ paymentExpiresAt: null }, { paymentExpiresAt: { gt: new Date() } }]
    },
    data: { status: "PAID", paymentRef }
  });
  if (claimed.count === 0) {
    const current = await prisma.order.findUnique({ where: { id: orderId } });
    if (current && ["PAID", "SHIPPED", "DELIVERED"].includes(current.status) && current.paymentRef === paymentRef && current.paymentProvider === order.paymentProvider && current.totalAmount === verifiedAmount && current.currency === verifiedCurrency) {
      return { ok: true as const, alreadyPaid: true };
    }
    if (current && reviewProvider) {
      return recordPaymentReview(current, paymentRef, verifiedAmount, verifiedCurrency, reviewProvider);
    }
    return { ok: false as const, reason: "Order is no longer payable" };
  }
  await prisma.orderStatusEvent.create({
    data: { orderId, status: "PAID", note: `Payment verified via ${paymentRef}` }
  });

  // The receipt goes out after the order is durably marked paid, and its
  // outcome is deliberately ignored.
  //
  // This ordering matters. The money has already moved and the database
  // already reflects it; if the mail host is unreachable the correct
  // behaviour is a paid order with no receipt, not an error response that
  // makes a provider retry its webhook against a settled order.
  // sendOrderConfirmation never throws, but it is awaited so the process is
  // not torn down mid-send in a serverless environment.
  await sendOrderConfirmation(orderId);

  return { ok: true as const, alreadyPaid: false };
}
