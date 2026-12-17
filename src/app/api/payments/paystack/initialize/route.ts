import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { withSafeErrors } from "@/lib/safeErrors";

export async function POST(req: NextRequest) {
  const session = await getServerSession(authOptions);
  const userId = (session?.user as { id?: string } | undefined)?.id;
  if (!session || !userId) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  }

  return withSafeErrors(async () => {
    const body = await req.json().catch(() => null);
    const orderId = body?.orderId;
    if (typeof orderId !== "string") {
      return NextResponse.json({ error: "orderId required" }, { status: 400 });
    }

    const order = await prisma.order.findUnique({ where: { id: orderId } });

    if (!order || order.userId !== userId) {
      return NextResponse.json({ error: "Order not found" }, { status: 404 });
    }

    if (order.status !== "PENDING") {
      return NextResponse.json({ error: "Order is not payable" }, { status: 409 });
    }

    if (order.paymentProvider !== "PAYSTACK") {
      return NextResponse.json({ error: "Order was not created for Paystack" }, { status: 400 });
    }

    // Keep reconciliation callbacks for prior GHS payments, but this Ghana
    // account cannot initiate the USD charge now required by the store.
    return NextResponse.json({ error: "Paystack is unavailable for USD checkout. Please place a new order with a USD payment method." }, { status: 409 });
  });
}
