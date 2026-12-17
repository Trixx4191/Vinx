"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useCart } from "@/context/CartContext";
import { formatPrice } from "@/types/product";
import { Kicker } from "@/components/luxury";
import { STORE_CURRENCY } from "@/lib/currency";
import type { CheckoutProvider } from "@/lib/payments/providers";
import { createCheckoutRedirect } from "@/lib/payments/checkoutRedirect";

const PROVIDERS = [
  { value: "WORLDPAY", label: "Credit or debit card", note: "Worldpay secure checkout" },
  { value: "STRIPE", label: "Card", note: "Stripe" },
  { value: "PAYPAL", label: "PayPal", note: "PayPal checkout" }
] as const;

type Step = "shipping" | "payment";
export default function CheckoutClient({ availableProviders }: { availableProviders: CheckoutProvider[] }) {
  const router = useRouter();
  const { items, totalPrice, clear } = useCart();
  const [step, setStep] = useState<Step>("shipping");
  const [fullName, setFullName] = useState("");
  const [phone, setPhone] = useState("");
  const [line1, setLine1] = useState("");
  const [city, setCity] = useState("");
  const [region, setRegion] = useState("");
  const [provider, setProvider] = useState<CheckoutProvider | null>(availableProviders[0] ?? null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const submitting = useRef(false);
  const cartUsesUSD = items.length > 0 && items.every((item) => item.currency === STORE_CURRENCY);
  const providers = PROVIDERS.filter((option) => availableProviders.includes(option.value));

  useEffect(() => {
    setProvider((current) => current && availableProviders.includes(current) ? current : availableProviders[0] ?? null);
  }, [availableProviders]);

  if (items.length === 0) {
    return (
      <div className="flex flex-col items-center py-40 text-center" aria-busy={loading}>
        <h1>Checkout</h1>
        <p role="status" className="type-label mt-3 text-[var(--muted)]">
          {loading ? "Opening payment…" : "Your bag is empty."}
        </p>
      </div>
    );
  }

  function validateShipping() {
    if (!fullName.trim() || !phone.trim() || !line1.trim() || !city.trim() || !region.trim()) {
      setError("Please complete every shipping field.");
      return false;
    }
    if (phone.trim().length < 7) {
      setError("Please enter a valid phone number.");
      return false;
    }
    return true;
  }

  function continueToPayment(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    if (validateShipping()) setStep("payment");
  }

  async function placeOrder() {
    if (submitting.current) return;
    setError(null);
    if (!validateShipping()) {
      setStep("shipping");
      return;
    }
    if (!cartUsesUSD) {
      setError("Your bag contains earlier prices. Remove those items and add them again to checkout in USD.");
      return;
    }
    if (!provider || !availableProviders.includes(provider)) {
      setError("Please select an available payment method.");
      return;
    }
    submitting.current = true;
    setLoading(true);
    let leavingCheckout = false;
    try {
      const destination = await createCheckoutRedirect(
        {
          items: items.map((item) => ({ variantId: item.variantId, quantity: item.quantity })),
          address: { fullName, phone, line1, city, region, country: "GH" },
          paymentProvider: provider
        },
        window.location.origin
      );
      clear();
      if (destination.hosted) {
        try {
          window.location.assign(destination.url);
        } catch {
          router.replace(`/orders/${encodeURIComponent(destination.orderId)}?payment=start_failed`);
        }
      } else {
        router.replace(destination.url);
      }
      leavingCheckout = true;
    } catch (err) {
      setError(
        err instanceof TypeError
          ? "We could not connect. Please check your account for an order before trying again."
          : err instanceof Error
          ? err.message
          : "We could not place your order. Please try again."
      );
    } finally {
      if (!leavingCheckout) {
        submitting.current = false;
        setLoading(false);
      }
    }
  }

  return (
    <div className="mx-auto max-w-4xl pt-10">
      <h1 className="text-center">Checkout</h1>

      <nav aria-label="Checkout progress" className="mt-4 flex items-center justify-center gap-4">
        <span className={`type-micro ${step === "shipping" ? "text-black" : "text-[var(--muted)]"}`}>
          01 Shipping
        </span>
        <span className="h-px w-6 bg-black/15" aria-hidden />
        <span className={`type-micro ${step === "payment" ? "text-black" : "text-[var(--muted)]"}`}>
          02 Payment
        </span>
      </nav>

      {!providers.length && (
        <p role="status" className="mt-8 text-center text-sm text-soft-500">
          Payment is temporarily unavailable. Please try again later.
        </p>
      )}
      {!cartUsesUSD && (
        <p role="alert" className="mt-8 text-center text-sm text-[var(--error)]">
          Your bag contains earlier prices. Remove those items and add them again to checkout in USD.
        </p>
      )}

      <div className="mt-14 grid gap-14 lg:grid-cols-[minmax(0,1fr)_300px] lg:gap-20">
        <div>
          {step === "shipping" ? (
            <form onSubmit={continueToPayment}>
              <h2>Shipping details</h2>

              <div className="mt-8 space-y-6">
                <Field label="Full name" value={fullName} onChange={setFullName} autoComplete="name" />
                <Field label="Phone" value={phone} onChange={setPhone} type="tel" autoComplete="tel" />
                <Field label="Address" value={line1} onChange={setLine1} autoComplete="street-address" />
                <div className="grid gap-6 sm:grid-cols-2">
                  <Field label="City" value={city} onChange={setCity} autoComplete="address-level2" />
                  <Field label="Region" value={region} onChange={setRegion} autoComplete="address-level1" />
                </div>
              </div>

              {error && (
                <p role="alert" className="type-micro mt-6 text-[var(--error)]">
                  {error}
                </p>
              )}

              <button type="submit" className="btn-primary mt-10 w-full">
                Continue to payment
              </button>
            </form>
          ) : (
            <div>
              <div className="flex items-start justify-between gap-4">
                <div>
                  <h2>Payment method</h2>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setError(null);
                    setStep("shipping");
                  }}
                  className="type-micro shrink-0 text-soft-500 transition-colors hover:text-soft-800"
                >
                  Edit shipping
                </button>
              </div>

              <div className="mt-8 divide-y divide-soft-200 border-y border-soft-200">
                {providers.map((option) => (
                  <label
                    key={option.value}
                    className={`flex cursor-pointer items-center justify-between gap-4 py-5 transition-opacity ${
                      provider === option.value ? "opacity-100" : "opacity-55 hover:opacity-100"
                    }`}
                  >
                    <span className="flex items-center gap-4">
                      <input
                        type="radio"
                        name="provider"
                        value={option.value}
                        checked={provider === option.value}
                        onChange={() => setProvider(option.value)}
                        disabled={loading}
                        className="accent-soft-800"
                      />
                      <span>
                        <span className="block text-sm text-soft-800">{option.label}</span>
                        <span className="type-micro mt-1.5 block text-soft-400">{option.note}</span>
                      </span>
                    </span>
                    <span className="type-micro text-soft-400">Secure</span>
                  </label>
                ))}
              </div>

              {error && (
                <p role="alert" className="type-micro mt-6 text-[var(--error)]">
                  {error}
                </p>
              )}

              <button
                type="button"
                onClick={placeOrder}
                disabled={loading || !provider || !cartUsesUSD}
                className="btn-primary mt-10 w-full disabled:opacity-40"
              >
                {loading ? "Opening payment…" : "Continue to payment"}
              </button>

              <p className="mt-5 text-center text-xs leading-relaxed text-soft-400">
                All payments are charged in US dollars (USD).
              </p>
            </div>
          )}
        </div>

        <aside className="h-fit border-t border-soft-200 pt-7 lg:sticky lg:top-28 lg:border-t-0">
          <Kicker>Order summary</Kicker>

          <ul className="mt-6 space-y-4">
            {items.map((item) => (
              <li key={item.variantId} className="flex justify-between gap-4 text-sm">
                <span className="min-w-0 text-soft-500">
                  {item.name}
                  <span className="type-micro mt-1 block text-soft-400">
                    {item.size} — {item.color} × {item.quantity}
                  </span>
                </span>
                <span className="shrink-0 tabular-nums text-soft-800">
                  {formatPrice(item.price * item.quantity, item.currency)}
                </span>
              </li>
            ))}
          </ul>

          <div className="mt-8 flex justify-between border-t border-soft-200 pt-5">
            <span className="text-sm text-soft-500">Estimated total</span>
            <span className="text-sm tabular-nums text-soft-800">
              {cartUsesUSD ? formatPrice(totalPrice, STORE_CURRENCY) : "Update your bag"}
            </span>
          </div>
        </aside>
      </div>
    </div>
  );
}

function Field({
  label,
  value,
  onChange,
  type = "text",
  autoComplete
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  type?: string;
  autoComplete?: string;
}) {
  return (
    <label className="block">
      <span className="type-micro mb-2 block text-soft-400">{label}</span>
      <input
        type={type}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        required
        autoComplete={autoComplete}
        className="input-soft"
      />
    </label>
  );
}
