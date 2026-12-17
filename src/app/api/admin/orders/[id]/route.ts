import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { requireAdmin, logAdminAction } from "@/lib/requireAdmin";
import { adminOrderUpdateSchema } from "@/lib/validation";
import { withSafeErrors } from "@/lib/safeErrors";
import { sendOrderShipped } from "@/lib/email/notifications";

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requireAdmin();
  if (!admin.authorized) return admin.response;
  const { id } = await params;

  return withSafeErrors(async () => {
    const order = await prisma.order.findUnique({
      where: { id },
      include: {
        user: { select: { name: true, email: true } },
        address: true,
        items: { include: { variant: { include: { product: true } } } },
        statusHistory: { orderBy: { createdAt: "asc" } }
      }
    });

    if (!order) return NextResponse.json({ error: "Not found" }, { status: 404 });
    return NextResponse.json({ order });
  });
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requireAdmin();
  if (!admin.authorized) return admin.response;
  const { id } = await params;

  return withSafeErrors(async () => {
    const body = await req.json().catch(() => null);
    const parsed = adminOrderUpdateSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.errors[0]?.message ?? "Invalid input" }, { status: 400 });
    }

    const existing = await prisma.order.findUnique({ where: { id } });
    if (!existing) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const { status, carrier, trackingNumber, trackingUrl, estimatedDelivery, note } = parsed.data;

    if (existing.paymentReviewRequired && status && status !== existing.status && status !== "PAID" && status !== "REFUNDED") {
      return NextResponse.json({ error: "Reconcile this payment and inventory first, then mark the order Paid or Refunded to resolve its payment review." }, { status: 409 });
    }

    // Admins can move an order's status and attach tracking info, but this
    // never touches price, items, or payment fields — those stay locked to
    // what checkout and payment verification set, even for admins, since
    // an admin account being compromised shouldn't be a path to altering a
    // charge that already happened.
    const order = await prisma.order.update({
      // The review guard and write must agree even when a settlement arrives
      // during this request. Prisma applies this predicate and history together.
      where: { id, status: existing.status, paymentReviewRequired: existing.paymentReviewRequired },
      data: {
        ...(status ? { status } : {}),
        // Resolving a late captured payment is an explicit admin action:
        // first reconcile stock/payment externally, then mark Paid or Refunded.
        ...(existing.paymentReviewRequired && (status === "PAID" || status === "REFUNDED")
          ? { paymentReviewRequired: false }
          : {}),
        ...(carrier !== undefined ? { carrier: carrier || null } : {}),
        ...(trackingNumber !== undefined ? { trackingNumber: trackingNumber || null } : {}),
        ...(trackingUrl !== undefined ? { trackingUrl: trackingUrl || null } : {}),
        ...(estimatedDelivery !== undefined
          ? { estimatedDelivery: estimatedDelivery ? new Date(estimatedDelivery) : null }
          : {}),
        ...(status
          ? { statusHistory: { create: { status, note: note || `Updated by admin` } } }
          : {})
      },
      include: { statusHistory: true }
    }).catch((error: unknown) => {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") return null;
      throw error;
    });
    if (!order) {
      return NextResponse.json({ error: "This order changed while you were editing it. Reload and review its payment status before saving." }, { status: 409 });
    }

    await logAdminAction(admin.session.user!.id!, "order.update", "Order", order.id, {
      status,
      carrier,
      trackingNumber
    });

    // Notify only on the transition INTO shipped, not on every save of an
    // order that is already shipped — otherwise correcting a typo in a
    // tracking number sends the customer a second "on its way" email.
    // Deliberately not awaited for its result: the status change is done and
    // saved, and a mail failure must not turn a successful update into a 500.
    if (status === "SHIPPED" && existing.status !== "SHIPPED") {
      await sendOrderShipped(order.id);
    }

    return NextResponse.json({ order });
  });
}
