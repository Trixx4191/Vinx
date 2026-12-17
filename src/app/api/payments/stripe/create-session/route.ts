import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { withSafeErrors } from "@/lib/safeErrors";
import { startStripeCheckout, StripeCheckoutError } from "@/lib/payments/stripeOrders";

export const runtime = "nodejs";

export async function POST(req: NextRequest) {
  const session = await getServerSession(authOptions);
  const userId = (session?.user as { id?: string } | undefined)?.id;
  if (!session || !userId) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  }

  return withSafeErrors(async () => {
    const body = await req.json().catch(() => null);
    const orderId = body?.orderId;
    if (typeof orderId !== "string" || !orderId || orderId.length > 100) {
      return NextResponse.json({ error: "orderId required" }, { status: 400 });
    }

    try {
      return NextResponse.json(await startStripeCheckout(orderId, userId), { headers: { "Cache-Control": "no-store" } });
    } catch (error) {
      if (error instanceof StripeCheckoutError) return NextResponse.json({ error: error.message }, { status: error.status });
      throw error;
    }
  });
}
