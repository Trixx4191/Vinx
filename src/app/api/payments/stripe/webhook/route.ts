import { NextRequest, NextResponse } from "next/server";
import { stripe } from "@/lib/payments/stripe";
import { markOrderPaid } from "@/lib/payments/markOrderPaid";
import Stripe from "stripe";
import { withSafeErrors } from "@/lib/safeErrors";

export const runtime = "nodejs";

export async function POST(req: NextRequest) {
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!webhookSecret) {
    return NextResponse.json({ error: "Not configured" }, { status: 500 });
  }

  const rawBody = await req.text();
  const signature = req.headers.get("stripe-signature");

  let event: Stripe.Event;
  try {
    // constructEvent does the signature verification itself — this is the
    // only accepted way to trust a Stripe webhook payload.
    event = stripe.webhooks.constructEvent(rawBody, signature ?? "", webhookSecret);
  } catch {
    console.error("[stripe webhook] signature verification failed");
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
  }

  if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
    const checkoutSession = event.data.object as Stripe.Checkout.Session;
    const orderId = checkoutSession.metadata?.orderId;

    if (orderId && checkoutSession.payment_status === "paid") {
      const amountTotal = checkoutSession.amount_total ?? 0;
      const currency = (checkoutSession.currency ?? "").toUpperCase();
      return withSafeErrors(async () => {
        const result = await markOrderPaid(orderId, checkoutSession.id, amountTotal, currency, "STRIPE");
        if (!result.ok) {
          console.error("[stripe webhook] payment could not be applied:", result.reason);
          return NextResponse.json({ error: "Payment could not be applied" }, { status: 409 });
        }
        return NextResponse.json({ received: true });
      });
    }
  }

  return NextResponse.json({ received: true });
}
