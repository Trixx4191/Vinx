import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { withSafeErrors } from "@/lib/safeErrors";
import { rateLimit } from "@/lib/rateLimit";
import { vipCheckoutSchema } from "@/lib/validation";
import { startWorldpayVipCheckout, WorldpayVipCheckoutError } from "@/lib/payments/worldpayVip";

/**
 * Start paying for a VIP period.
 *
 * The client names only WHICH plan. The price is read from the admin's
 * settings here, snapshotted onto the purchase, and sent to Worldpay from the
 * server — the same rule as orders: nothing charge-related is ever taken from
 * the request.
 *
 * New memberships are charged in USD through Worldpay's hosted card checkout.
 */
export async function POST(req: NextRequest) {
  const session = await getServerSession(authOptions);
  const userId = session?.user?.id;
  if (!userId) return NextResponse.json({ error: "Not signed in" }, { status: 401 });

  return withSafeErrors(async () => {
    const { ok } = await rateLimit(`vip-checkout:${userId}`, 6, 10 * 60_000);
    if (!ok) return NextResponse.json({ error: "Too many attempts. Try again shortly." }, { status: 429 });

    const parsed = vipCheckoutSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: "Choose a plan" }, { status: 400 });
    try {
      return NextResponse.json(await startWorldpayVipCheckout(userId, parsed.data.plan), {
        headers: { "Cache-Control": "no-store" }
      });
    } catch (error) {
      if (error instanceof WorldpayVipCheckoutError) return NextResponse.json({ error: error.message }, { status: error.status });
      throw error;
    }
  });
}
