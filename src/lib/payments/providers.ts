import { STORE_CURRENCY } from "@/lib/currency";
import { getWorldpayConfig } from "./worldpay";

export type CheckoutProvider = "WORLDPAY" | "STRIPE" | "PAYPAL";

/** Only configured gateways capable of the store's USD charge are offered. */
export function getCheckoutProviders(currency: string = STORE_CURRENCY): CheckoutProvider[] {
  if (currency !== STORE_CURRENCY) return [];
  const providers: CheckoutProvider[] = [];
  if (getWorldpayConfig()?.currencies.includes(currency)) providers.push("WORLDPAY");
  if (process.env.STRIPE_SECRET_KEY?.trim() && process.env.STRIPE_WEBHOOK_SECRET?.trim()) providers.push("STRIPE");
  const paypalBase = process.env.PAYPAL_API_BASE?.trim() || "https://api-m.paypal.com";
  if (process.env.PAYPAL_CLIENT_ID?.trim() && process.env.PAYPAL_CLIENT_SECRET?.trim() && ["https://api-m.paypal.com", "https://api-m.sandbox.paypal.com"].includes(paypalBase)) providers.push("PAYPAL");
  // Paystack accounts registered in Ghana can charge GHS, not USD. Legacy
  // callbacks stay active to reconcile payments already initiated in GHS.
  return providers;
}

export function canStartStorePayment(order: { status: string; currency: string; paymentExpiresAt: Date | null }, now = new Date()): boolean {
  return order.status === "PENDING" && order.currency === STORE_CURRENCY &&
    order.paymentExpiresAt !== null && order.paymentExpiresAt > now;
}
