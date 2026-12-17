import type Stripe from "stripe";
import type { Order } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { STORE_CURRENCY } from "@/lib/currency";
import { stripe } from "./stripe";
import { getCheckoutProviders } from "./providers";

const PENDING_REFERENCE = "stripe_pending_";
const PAYMENT_BUFFER_SECONDS = 60;

export class StripeCheckoutError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

function assertPayable(order: Order | null, userId: string): asserts order is Order {
  if (!order || order.userId !== userId) throw new StripeCheckoutError("Order not found", 404);
  if (order.paymentProvider !== "STRIPE" || order.status !== "PENDING" || order.paymentReviewRequired ||
      order.currency !== STORE_CURRENCY || !order.paymentExpiresAt || order.paymentExpiresAt.getTime() <= Date.now() ||
      !Number.isSafeInteger(order.totalAmount) || order.totalAmount <= 0) {
    throw new StripeCheckoutError("This order is no longer payable. Please check your order before trying again.", 409);
  }
}

function checkoutOrigin(): string {
  try {
    const url = new URL(process.env.NEXTAUTH_URL ?? "");
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.username || url.password || (url.protocol !== "https:" && !(local && url.protocol === "http:"))) throw new Error();
    return url.origin;
  } catch {
    throw new StripeCheckoutError("Card checkout is currently unavailable. Please try again later.", 503);
  }
}

function savedCheckout(order: Order) {
  if (!order.paymentCheckoutUrl || !order.paymentRef?.startsWith("cs_")) return null;
  if (order.paymentExpiresAt!.getTime() <= Date.now() + PAYMENT_BUFFER_SECONDS * 1000) {
    throw new StripeCheckoutError("The payment window has closed. Please check your order before trying again.", 409);
  }
  return { url: order.paymentCheckoutUrl };
}

function validateSession(session: Stripe.Checkout.Session, order: Order): string {
  if (session.mode !== "payment" || session.status !== "open" || session.metadata?.orderId !== order.id ||
      session.amount_total !== order.totalAmount || session.currency?.toUpperCase() !== order.currency ||
      !session.id.startsWith("cs_") || !session.url || session.expires_at <= Math.floor(Date.now() / 1000)) {
    throw new StripeCheckoutError("Payment is already complete or unavailable. Please refresh your order.", 409);
  }
  try {
    const url = new URL(session.url);
    if (url.protocol !== "https:" || url.username || url.password) throw new Error();
    return url.href;
  } catch {
    throw new StripeCheckoutError("Could not open secure payment. Please try again.", 503);
  }
}

/** One durable preparation and idempotency key per order, including uncertain API responses. */
export async function startStripeCheckout(orderId: string, userId: string) {
  if (!getCheckoutProviders().includes("STRIPE")) {
    throw new StripeCheckoutError("Card checkout is currently unavailable. Please try again later.", 503);
  }
  const origin = checkoutOrigin();
  let order = await prisma.order.findUnique({ where: { id: orderId } });
  assertPayable(order, userId);
  const existing = savedCheckout(order);
  if (existing) return existing;

  if (!order.paymentRef && !order.paymentCheckoutUrl) {
    // Stripe requires expires_at at least 30 minutes in the future. Prepare
    // 31 minutes, leaving time for its API request, then reserve stock for one
    // further minute. Persist this before the API call so retries send exactly
    // the same parameters even if the first API response is lost.
    const expiresAt = Math.ceil(Date.now() / 1000) + 31 * 60;
    const claim = await prisma.order.updateMany({
      where: {
        id: order.id, userId, status: "PENDING", paymentProvider: "STRIPE",
        currency: STORE_CURRENCY, totalAmount: order.totalAmount, paymentReviewRequired: false,
        paymentRef: null, paymentCheckoutUrl: null, paymentExpiresAt: { gt: new Date() }
      },
      data: {
        paymentRef: `${PENDING_REFERENCE}${expiresAt}`,
        paymentExpiresAt: new Date((expiresAt + PAYMENT_BUFFER_SECONDS) * 1000)
      }
    });
    order = await prisma.order.findUnique({ where: { id: orderId } });
    assertPayable(order, userId);
    const winner = claim.count !== 1 ? savedCheckout(order) : null;
    if (winner) return winner;
  }

  const preparedReference = order.paymentRef;
  let checkout: Stripe.Checkout.Session;
  try {
    if (preparedReference?.startsWith(PENDING_REFERENCE)) {
      const expiryText = preparedReference.slice(PENDING_REFERENCE.length);
      const expiresAt = Number(expiryText);
      if (!/^\d+$/.test(expiryText) || !Number.isSafeInteger(expiresAt) ||
          order.paymentExpiresAt!.getTime() !== (expiresAt + PAYMENT_BUFFER_SECONDS) * 1000) {
        throw new StripeCheckoutError("Payment could not be started. Please contact us for help.", 409);
      }
      checkout = await stripe.checkout.sessions.create({
        mode: "payment",
        billing_address_collection: "auto",
        phone_number_collection: { enabled: false },
        payment_method_options: { card: { request_three_d_secure: "automatic" } },
        // The saved total and order ID stay stable across retries, including
        // product-name or account-email edits after an uncertain API response.
        line_items: [{
          quantity: 1,
          price_data: {
            currency: order.currency.toLowerCase(), unit_amount: order.totalAmount,
            product_data: { name: `Vinx order ${order.id}` }
          }
        }],
        metadata: { orderId: order.id },
        expires_at: expiresAt,
        success_url: `${origin}/orders/${encodeURIComponent(order.id)}`,
        cancel_url: `${origin}/orders/${encodeURIComponent(order.id)}`
      }, { idempotencyKey: `vinx-checkout-${order.id}`, timeout: 8_000, maxNetworkRetries: 0 });
    } else if (preparedReference?.startsWith("cs_")) {
      // Older sessions stored a Stripe reference without the hosted URL. Reuse
      // that same session rather than creating a second payable reference.
      checkout = await stripe.checkout.sessions.retrieve(preparedReference, {}, { timeout: 8_000, maxNetworkRetries: 0 });
    } else {
      throw new StripeCheckoutError("Payment could not be started. Please refresh your order.", 409);
    }
  } catch (error) {
    if (error instanceof StripeCheckoutError) throw error;
    throw new StripeCheckoutError("Payment could not open. Please retry this order shortly.", 503);
  }

  const url = validateSession(checkout, order);
  const stored = await prisma.order.updateMany({
    where: {
      id: order.id, userId, status: "PENDING", paymentProvider: "STRIPE",
      currency: order.currency, totalAmount: order.totalAmount, paymentReviewRequired: false,
      paymentRef: preparedReference, paymentExpiresAt: { gt: new Date() }
    },
    data: {
      paymentRef: checkout.id, paymentCheckoutUrl: url,
      paymentExpiresAt: new Date(Math.max(order.paymentExpiresAt!.getTime(), (checkout.expires_at + PAYMENT_BUFFER_SECONDS) * 1000))
    }
  });
  if (stored.count !== 1) {
    const current = await prisma.order.findUnique({ where: { id: orderId } });
    assertPayable(current, userId);
    if (current.paymentRef !== checkout.id || current.paymentCheckoutUrl !== url || current.totalAmount !== order.totalAmount) {
      throw new StripeCheckoutError("Payment changed while opening. Please refresh your order.", 409);
    }
  }
  return { url };
}
