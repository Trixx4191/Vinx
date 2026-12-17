import { prisma } from "@/lib/prisma";
import { applyPaidPeriod } from "@/lib/vip";
import { sendVipReceipt } from "@/lib/email/notifications";
import type { PaymentProvider } from "@prisma/client";

/**
 * The only function allowed to turn a payment into VIP time.
 *
 * Called only after a provider API check or an authenticated settlement
 * webhook. Browser success claims can never grant membership time.
 *
 * That concurrency is the thing to get right. A read-then-write ("is it still
 * PENDING? then mark it PAID and extend") lets both callers read PENDING and
 * both extend: one payment, two months of VIP. So the PENDING → PAID transition
 * is a single conditional UPDATE, and only the caller whose update actually
 * changed a row goes on to extend the membership. The other sees zero rows and
 * returns "already applied".
 *
 * The membership extension runs in the same Serializable transaction, so two
 * DIFFERENT purchases for one user settling at the same moment cannot both
 * extend from the same old end date and lose a period between them.
 */
export async function markVipPaid(
  purchaseId: string,
  paymentRef: string,
  verifiedAmount: number,
  verifiedCurrency: string,
  expectedProvider?: PaymentProvider
) {
  const result = await prisma.$transaction(
    async (tx) => {
      const purchase = await tx.vipPurchase.findUnique({ where: { id: purchaseId } });
      if (!purchase) return { ok: false as const, reason: "Purchase not found" };

      if (expectedProvider && purchase.paymentProvider !== expectedProvider) {
        return { ok: false as const, reason: "Payment provider does not belong to this purchase" };
      }

      if (purchase.paymentRef && purchase.paymentRef !== paymentRef) {
        return { ok: false as const, reason: "Payment reference does not belong to this purchase" };
      }

      // What the provider confirms must equal what was priced at checkout. A
      // mismatch is tampering or a provider bug; either way, no VIP time.
      if (verifiedAmount !== purchase.amount || verifiedCurrency !== purchase.currency) {
        return { ok: false as const, reason: "Amount/currency mismatch — refusing to apply" };
      }

      if (purchase.status === "PAID" || purchase.status === "REFUNDED") return { ok: true as const, alreadyApplied: true };
      if (purchase.status !== "PENDING") return { ok: false as const, reason: "Purchase is not payable" };

      // The claim. Only one concurrent caller can move this row out of
      // PENDING; everyone else updates nothing and stops here.
      const claimed = await tx.vipPurchase.updateMany({
        where: {
          id: purchaseId, status: "PENDING", paymentProvider: purchase.paymentProvider,
          paymentRef: purchase.paymentRef, amount: verifiedAmount, currency: verifiedCurrency
        },
        data: { status: "PAID", paymentRef, paidAt: new Date() }
      });
      if (claimed.count === 0) {
        const current = await tx.vipPurchase.findUnique({ where: { id: purchaseId } });
        if (current && (current.status === "PAID" || current.status === "REFUNDED") && current.paymentProvider === purchase.paymentProvider && current.paymentRef === paymentRef && current.amount === verifiedAmount && current.currency === verifiedCurrency) {
          return { ok: true as const, alreadyApplied: true };
        }
        return { ok: false as const, reason: "Purchase changed before payment could be applied" };
      }

      const user = await tx.user.findUnique({
        where: { id: purchase.userId },
        select: { vipUntil: true, vipSince: true }
      });
      if (!user) throw new Error("VIP purchase references a missing user");

      const next = applyPaidPeriod(user, purchase.periodDays);

      await tx.user.update({
        where: { id: purchase.userId },
        data: { vipUntil: next.vipUntil, vipSince: next.vipSince }
      });
      await tx.vipPurchase.update({
        where: { id: purchaseId },
        data: { periodStart: next.periodStart, periodEnd: next.vipUntil }
      });

      return { ok: true as const, alreadyApplied: false, vipUntil: next.vipUntil };
    },
    { isolationLevel: "Serializable" }
  );

  // Only the caller that actually applied the time sends a receipt — the
  // browser callback and the webhook both land here for one payment, and the
  // loser of the claim must not send a second email. After the commit, so a
  // receipt never describes time that a rolled-back transaction did not grant.
  if (result.ok && !result.alreadyApplied) {
    await sendVipReceipt(purchaseId);
  }

  return result;
}
