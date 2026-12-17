import { randomUUID } from "crypto";

const HPP_MEDIA_TYPE = "application/vnd.worldpay.payment_pages-v1.hal+json";

type Environment = Record<string, string | undefined>;

export type WorldpayConfig = {
  username: string;
  password: string;
  entity: string;
  baseUrl: string;
  siteOrigin: string;
  statementName: string;
  currencies: string[];
  signing: { keyId: string; secret: string };
};

/** No merchant or currency support is inferred from the visitor's country. */
export function getWorldpayConfig(env: Environment = process.env): WorldpayConfig | null {
  const username = env.WORLDPAY_API_USERNAME?.trim();
  const password = env.WORLDPAY_API_PASSWORD;
  const entity = env.WORLDPAY_ENTITY?.trim();
  const secret = env.WORLDPAY_WEBHOOK_SECRET;
  const keyId = env.WORLDPAY_WEBHOOK_KEY_ID?.trim();
  const environment = env.WORLDPAY_ENVIRONMENT?.trim() || "try";
  const statementName = env.WORLDPAY_STATEMENT_NAME?.trim() || "Vinx";
  const currencies = [...new Set((env.WORLDPAY_CURRENCIES ?? "").split(",").map((value) => value.trim().toUpperCase()).filter(Boolean))];

  if (!username || !password?.trim() || !entity || entity.length > 32 || !secret?.trim() || !keyId || !/^\d+$/.test(keyId)) return null;
  if (environment !== "try" && environment !== "live") return null;
  if (!/^[A-Za-z0-9., -]{1,24}$/.test(statementName)) return null;
  // Vinx stores prices with two decimal places. Do not send, for example,
  // yen or dinars with an incorrect exponent to a second payment provider.
  if (!currencies.length || currencies.some((currency) => !/^[A-Z]{3}$/.test(currency) || new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits !== 2)) return null;

  let siteOrigin: string;
  try {
    const siteUrl = new URL(env.NEXTAUTH_URL ?? "");
    if (siteUrl.username || siteUrl.password) return null;
    if (siteUrl.protocol !== "https:" && !(environment === "try" && siteUrl.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(siteUrl.hostname))) return null;
    siteOrigin = siteUrl.origin;
  } catch {
    return null;
  }

  return {
    username, password, entity, siteOrigin, statementName, currencies,
    baseUrl: environment === "live" ? "https://access.worldpay.com" : "https://try.access.worldpay.com",
    signing: { keyId, secret }
  };
}

/** Only public currency codes are passed to the checkout client. */
export function getWorldpaySupportedCurrencies(): string[] {
  return getWorldpayConfig()?.currencies ?? [];
}

export function canStartWorldpayPayment(order: {
  status: string;
  paymentProvider: string;
  paymentExpiresAt: Date | null;
}, now = new Date()): boolean {
  // HPP links have a five-minute minimum lifetime. Leave one extra minute
  // for checkout creation and provider notification before stock is released.
  return order.status === "PENDING" && order.paymentProvider === "WORLDPAY" &&
    order.paymentExpiresAt !== null && order.paymentExpiresAt.getTime() - now.getTime() >= 360_000;
}

export async function createWorldpayPaymentPage(params: {
  reference: string;
  orderId: string;
  amount: number;
  currency: string;
  expiresAt: Date;
  returnPath?: string;
}, config: WorldpayConfig) {
  if (!Number.isSafeInteger(params.amount) || params.amount <= 0 || !config.currencies.includes(params.currency)) {
    throw new Error("Unsupported Worldpay amount or currency");
  }
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(params.reference)) throw new Error("Invalid Worldpay reference");
  const expiry = Math.floor((params.expiresAt.getTime() - Date.now()) / 1000) - 60;
  if (expiry < 300) throw new Error("Payment reservation is expiring");

  const callback = new URL(params.returnPath ?? "/api/payments/worldpay/callback", config.siteOrigin);
  if (callback.origin !== config.siteOrigin) throw new Error("Invalid Worldpay return URL");
  if (!params.returnPath) callback.searchParams.set("orderId", params.orderId);
  const cancel = new URL(callback);
  cancel.searchParams.set("cancelled", "1");

  const response = await fetch(`${config.baseUrl}/payment_pages`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(`${config.username}:${config.password}`).toString("base64")}`,
      "Content-Type": HPP_MEDIA_TYPE,
      Accept: HPP_MEDIA_TYPE,
      "WP-CorrelationId": randomUUID()
    },
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(8_000),
    body: JSON.stringify({
      transactionReference: params.reference,
      merchant: { entity: config.entity },
      narrative: { line1: config.statementName },
      value: { currency: params.currency, amount: params.amount },
      description: "Vinx order",
      expiry: Math.min(expiry, 2_592_000),
      // Auto settlement remains enabled (Worldpay's default). Authorization
      // alone never confirms an order; the signed webhook does that.
      resultURLs: {
        successURL: callback.href,
        pendingURL: callback.href,
        failureURL: callback.href,
        errorURL: callback.href,
        cancelURL: cancel.href,
        expiryURL: callback.href
      }
    })
  });

  if (!response.ok) throw new Error(`Worldpay checkout creation failed (${response.status})`);
  const data = await response.json();
  if (typeof data.url !== "string") throw new Error("Worldpay did not return a checkout URL");
  const url = new URL(data.url);
  // The URL comes from our authenticated API call. Worldpay uses multiple
  // hosted domains, so no hardcoded hostname list is imposed here.
  if (url.protocol !== "https:" || url.username || url.password) throw new Error("Invalid Worldpay checkout URL");
  return { authorizationUrl: url.href };
}
