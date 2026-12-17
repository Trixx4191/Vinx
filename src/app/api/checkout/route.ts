import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { checkoutSchema } from "@/lib/validation";
import { withSafeErrors } from "@/lib/safeErrors";
import { rateLimit } from "@/lib/rateLimit";
import { expirePendingOrders, PENDING_ORDER_TTL_MS } from "@/lib/orders";
import { releaseState, canBuy } from "@/lib/release";
import { getCheckoutProviders } from "@/lib/payments/providers";
import { STORE_CURRENCY } from "@/lib/currency";

export async function POST(req: NextRequest) {
  // Layer 1: must be logged in at all. Middleware already enforces this for
  // the /checkout page, but this API route is re-checked independently —
  // it must never assume the request came through the page.
  const session = await getServerSession(authOptions);
  const userId = (session?.user as { id?: string } | undefined)?.id;
  if (!session || !userId) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  }
  // Read fresh from the database by the session callback on this request, not
  // from the login token — so leaving VIP takes effect at the next checkout.
  const isVip = Boolean(session.user.vip);

  const { ok } = await rateLimit(`checkout:${userId}`, 10, 60_000);
  if (!ok) {
    return NextResponse.json({ error: "Too many requests. Try again shortly." }, { status: 429 });
  }

  return withSafeErrors(async () => {
    const body = await req.json().catch(() => null);
    const parsed = checkoutSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.errors[0]?.message ?? "Invalid input" }, { status: 400 });
    }

    const { address, paymentProvider } = parsed.data;
    const items = [...new Map(parsed.data.items.map((item) => [item.variantId, item])).values()];
    if (!getCheckoutProviders().some((provider) => provider === paymentProvider)) {
      return NextResponse.json({ error: "This payment method is unavailable for USD checkout. Please choose another payment method." }, { status: 503 });
    }
    await expirePendingOrders();

    // Whatever price the client's cart *displayed* is irrelevant from here on.
    // Everything charge-related below is derived fresh from the database.
    let order;
    try {
      order = await prisma.$transaction(async (tx) => {
        const addressRecord = await tx.address.create({
          data: { ...address, userId }
        });

        let totalAmount = 0;
        const currency = STORE_CURRENCY;
        const orderItemsData: { variantId: string; quantity: number; priceAtPurchase: number }[] = [];

        for (const item of items) {
          const variant = await tx.productVariant.findUnique({
            where: { id: item.variantId },
            include: { product: true }
          });

          if (!variant || !variant.product.isPublished) {
            throw new Error("STOCK_ERROR: item is no longer available");
          }

          if (variant.product.currency !== STORE_CURRENCY) {
            throw new Error("PAYMENT_ERROR: This item needs a USD price before it can be purchased. Refresh your bag and try again.");
          }

          // The drop rules, enforced where they cannot be bypassed. The product
          // page hides "add to bag" for a non-VIP during early access, but that
          // is presentation: anyone can POST to this route with any variant id,
          // including one taken from a VIP's shared bag or guessed. Evaluated
          // inside the transaction, so a drop cannot open or close between the
          // check and the stock decrement.
          if (!canBuy(releaseState(variant.product), { isVip })) {
            throw new Error(`STOCK_ERROR: ${variant.product.name} is not available to buy yet`);
          }

          // Atomic check-and-decrement: only succeeds if enough stock exists
          // right now, inside this same transaction. This is what actually
          // prevents overselling under concurrent checkouts, not a prior
          // read of quantity that could be stale by the time we write.
          const decremented = await tx.productVariant.updateMany({
            where: { id: variant.id, quantity: { gte: item.quantity } },
            data: { quantity: { decrement: item.quantity } }
          });

          if (decremented.count === 0) {
            throw new Error(`STOCK_ERROR: not enough stock for ${variant.sku}`);
          }

          const remaining = variant.quantity - item.quantity;
          if (remaining <= 0) {
            await tx.productVariant.update({ where: { id: variant.id }, data: { inStock: false } });
          }

          // Authoritative price, read from the product record in the same
          // transaction — never taken from anything the client sent.
          const linePrice = variant.product.price;
          totalAmount += linePrice * item.quantity;

          orderItemsData.push({ variantId: variant.id, quantity: item.quantity, priceAtPurchase: linePrice });
        }

        return tx.order.create({
          data: {
            userId,
            addressId: addressRecord.id,
            status: "PENDING",
            paymentProvider,
            totalAmount,
            currency,
            paymentExpiresAt: new Date(Date.now() + PENDING_ORDER_TTL_MS),
            items: { create: orderItemsData },
            statusHistory: { create: { status: "PENDING", note: "Order created, awaiting payment" } }
          },
          include: { items: true }
        });
      });
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("STOCK_ERROR")) {
        return NextResponse.json({ error: err.message.replace("STOCK_ERROR: ", "") }, { status: 409 });
      }
      if (err instanceof Error && err.message.startsWith("PAYMENT_ERROR: ")) {
        return NextResponse.json({ error: err.message.slice("PAYMENT_ERROR: ".length) }, { status: 409 });
      }
      throw err; // genuinely unexpected — let withSafeErrors log it and return a generic 500
    }

    // The order page starts (or resumes) hosted checkout using this server
    // total. A provider result must be verified before the order is paid.
    return NextResponse.json({ order }, { status: 201 });
  });
}
