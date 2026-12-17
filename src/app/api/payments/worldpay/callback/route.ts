import { NextRequest, NextResponse } from "next/server";

export async function GET(req: NextRequest) {
  const orderId = req.nextUrl.searchParams.get("orderId");
  if (!orderId || orderId.length > 100) return NextResponse.redirect(new URL("/account", req.url));

  // All result URLs return to the order. Query parameters are advisory UI
  // state; only a verified Worldpay settlement event can confirm payment.
  const orderUrl = new URL(`/orders/${encodeURIComponent(orderId)}`, req.url);
  orderUrl.searchParams.set("payment", req.nextUrl.searchParams.get("cancelled") === "1" ? "cancelled" : "pending");
  return NextResponse.redirect(orderUrl);
}
