"use client";

import { useRef, useState } from "react";
import { requestPaymentRedirect, type HostedPaymentProvider } from "@/lib/payments/checkoutRedirect";

type Props = { orderId: string; provider: HostedPaymentProvider };

export default function PayButton({ orderId, provider }: Props) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submitting = useRef(false);

  async function handlePay() {
    if (submitting.current) return;
    submitting.current = true;
    setLoading(true);
    setError(null);

    try {
      const url = await requestPaymentRedirect(orderId, provider, window.location.origin);
      window.location.assign(url);
    } catch (err) {
      setError(
        err instanceof TypeError
          ? "We could not connect to secure payment. Please check your connection and try again."
          : err instanceof Error
          ? err.message
          : "Could not start payment. Please try again."
      );
      submitting.current = false;
      setLoading(false);
    }
  }

  return (
    <div>
      <button
        type="button"
        onClick={handlePay}
        disabled={loading}
        aria-busy={loading}
        className="btn-primary w-full disabled:bg-soft-300"
      >
        {loading ? "Opening secure payment…" : "Pay now"}
      </button>
      {error && <p role="alert" className="mt-2 text-sm text-red-600">{error}</p>}
    </div>
  );
}
