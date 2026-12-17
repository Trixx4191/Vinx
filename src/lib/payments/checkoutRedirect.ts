import type { z } from "zod";
import type { checkoutSchema } from "@/lib/validation";
import type { CheckoutProvider } from "./providers";

export type HostedPaymentProvider = CheckoutProvider | "PAYSTACK";

const PAYMENT_ENDPOINTS: Record<HostedPaymentProvider, string> = {
  PAYSTACK: "/api/payments/paystack/initialize",
  STRIPE: "/api/payments/stripe/create-session",
  PAYPAL: "/api/payments/paypal/create-order",
  WORLDPAY: "/api/payments/worldpay/create-session"
};

/** Start hosted payment using the saved order's amount and currency. */
export async function requestPaymentRedirect(orderId: string, provider: HostedPaymentProvider, siteOrigin: string): Promise<string> {
  const endpoint = PAYMENT_ENDPOINTS[provider];
  if (!endpoint) throw new Error("This payment method is unavailable. Please contact us for help.");

  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orderId })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(typeof data?.error === "string" ? data.error : "Could not start payment. Please try again.");
  }

  const destination = data?.authorizationUrl ?? data?.url;
  if (typeof destination !== "string" || !destination) {
    throw new Error("Could not open secure payment. Please try again.");
  }
  let url: URL;
  try {
    url = new URL(destination, siteOrigin);
  } catch {
    throw new Error("Could not open secure payment. Please try again.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("Could not open secure payment. Please try again.");
  }
  return url.href;
}

type CheckoutRedirect = { orderId: string; url: string; hosted: boolean };

/** Once an order exists, a payment-start failure resumes that same order. */
export async function createCheckoutRedirect(input: z.infer<typeof checkoutSchema>, siteOrigin: string): Promise<CheckoutRedirect> {
  const response = await fetch("/api/checkout", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(typeof data?.error === "string" ? data.error : "We could not place your order. Please check your bag and try again.");
  }
  const orderId = data?.order?.id;
  if (typeof orderId !== "string" || !orderId) {
    throw new Error("We could not open your order. Please check your account before trying again.");
  }

  try {
    const url = await requestPaymentRedirect(orderId, input.paymentProvider, siteOrigin);
    return { orderId, url, hosted: true };
  } catch {
    return { orderId, url: `/orders/${encodeURIComponent(orderId)}?payment=start_failed`, hosted: false };
  }
}
