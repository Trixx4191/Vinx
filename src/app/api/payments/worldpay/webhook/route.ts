import { NextRequest, NextResponse } from "next/server";
import { getWorldpayConfig } from "@/lib/payments/worldpay";
import { parseWorldpayPaymentEvent, verifyWorldpaySignature } from "@/lib/payments/worldpayEvents";
import { confirmWorldpayPayment } from "@/lib/payments/worldpayOrders";
import { confirmWorldpayVipPayment } from "@/lib/payments/worldpayVip";
import { withSafeErrors } from "@/lib/safeErrors";

export const runtime = "nodejs";

export async function POST(req: NextRequest) {
  const config = getWorldpayConfig();
  if (!config) return NextResponse.json({ error: "Not configured" }, { status: 503 });

  const rawBody = await req.text();
  if (!verifyWorldpaySignature(rawBody, req.headers.get("event-signature"), config.signing)) {
    return NextResponse.json({ error: "Invalid signature" }, { status: 400 });
  }

  let payment;
  try {
    payment = parseWorldpayPaymentEvent(rawBody);
  } catch {
    return NextResponse.json({ error: "Invalid payment event" }, { status: 400 });
  }
  if (!payment) return NextResponse.json({ received: true });

  return withSafeErrors(async () => {
    const result = await (payment.reference.startsWith("vinxvip_")
      ? confirmWorldpayVipPayment(payment)
      : confirmWorldpayPayment(payment));
    if (!result.ok) {
      console.error("[worldpay webhook] payment could not be applied:", result.reason);
      // A failed application must be retried, including a notification racing
      // a checkout transaction commit. Never acknowledge a lost paid order.
      return NextResponse.json({ error: "Payment could not be applied" }, { status: 409 });
    }
    return NextResponse.json({ received: true });
  });
}
