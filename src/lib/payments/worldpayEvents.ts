import { createHmac, timingSafeEqual } from "node:crypto";

type SigningKey = { keyId: string; secret: string };

/** Verify the exact bytes received, before parsing the webhook's JSON. */
export function verifyWorldpaySignature(
  rawBody: string,
  signatureHeader: string | null,
  signing: SigningKey
): boolean {
  if (!signing?.keyId?.trim() || !signing?.secret?.trim() || !signatureHeader) return false;

  const expected = createHmac("sha256", Buffer.from(signing.secret, "utf8"))
    .update(rawBody, "utf8")
    .digest();

  // Rotation can add signatures in either order. Split only the first two
  // slashes: a base64-encoded digest can itself contain a slash.
  return signatureHeader.split(",").some((entry) => {
    const parts = /^([^/]+)\/([^/]+)\/(.+)$/.exec(entry.trim());
    if (!parts || parts[1] !== signing.keyId || parts[2] !== "SHA256") return false;

    const encoded = parts[3];
    let signature: Buffer;
    if (/^[a-fA-F0-9]{64}$/.test(encoded)) {
      signature = Buffer.from(encoded, "hex");
    } else if (/^[A-Za-z0-9+/]{43}=?$/.test(encoded)) {
      signature = Buffer.from(encoded, "base64");
      // Buffer's decoder tolerates malformed base64. Require a canonical
      // representation, allowing the final padding character to be omitted.
      if (signature.toString("base64").replace(/=$/, "") !== encoded.replace(/=$/, "")) return false;
    } else {
      return false;
    }

    return signature.length === expected.length && timingSafeEqual(signature, expected);
  });
}

type PaymentEvent = { reference: string; amount: number; currency: string };

/**
 * Extract only capture/settlement notifications. An authorization merely
 * reserves funds; it must not confirm an order. Call after signature checking.
 */
export function parseWorldpayPaymentEvent(rawBody: string): PaymentEvent | null {
  const body: unknown = JSON.parse(rawBody);
  if (!isObject(body) || !isObject(body.eventDetails)) return null;

  const details = body.eventDetails;
  if (
    details.classification !== "payment" ||
    (details.type !== "sentForSettlement" && details.type !== "settled")
  ) {
    return null;
  }

  const reference = details.transactionReference;
  const amount = details.amount;
  if (
    typeof reference !== "string" ||
    reference.trim().length === 0 ||
    reference.length > 64 ||
    !isObject(amount) ||
    typeof amount.value !== "number" ||
    !Number.isSafeInteger(amount.value) ||
    amount.value <= 0 ||
    typeof amount.currencyCode !== "string" ||
    !/^[A-Z]{3}$/.test(amount.currencyCode)
  ) {
    throw new Error("Invalid Worldpay payment event");
  }

  return { reference, amount: amount.value, currency: amount.currencyCode };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
