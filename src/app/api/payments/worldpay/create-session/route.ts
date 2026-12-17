import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { rateLimit } from "@/lib/rateLimit";
import { withSafeErrors } from "@/lib/safeErrors";
import { startWorldpayCheckout, WorldpayCheckoutError } from "@/lib/payments/worldpayOrders";

export const runtime = "nodejs";

export async function POST(req: NextRequest) {
  const session = await getServerSession(authOptions);
  const userId = session?.user?.id;
  if (!userId) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });

  return withSafeErrors(async () => {
    const { ok } = await rateLimit(`worldpay-start:${userId}`, 10, 60_000);
    if (!ok) return NextResponse.json({ error: "Too many requests. Try again shortly." }, { status: 429 });

    const body = await req.json().catch(() => null);
    if (typeof body?.orderId !== "string" || !body.orderId || body.orderId.length > 100) {
      return NextResponse.json({ error: "orderId required" }, { status: 400 });
    }
    try {
      return NextResponse.json(await startWorldpayCheckout(body.orderId, userId), {
        headers: { "Cache-Control": "no-store" }
      });
    } catch (error) {
      if (error instanceof WorldpayCheckoutError) {
        return NextResponse.json({ error: error.message }, { status: error.status });
      }
      throw error;
    }
  });
}
