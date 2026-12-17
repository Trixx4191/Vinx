"use client";

import { useState } from "react";
import Link from "next/link";

export default function ForgotPasswordPage() {
  const [email, setEmail] = useState("");
  const [sent, setSent] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const response = await fetch("/api/auth/forgot-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email })
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(data.error ?? "Could not send a reset link. Try again shortly.");
        return;
      }
      setSent(data.message ?? "If an account uses that email, a reset link is on its way.");
    } catch {
      setError("Could not send a reset link. Try again shortly.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="mx-auto max-w-xs py-20 sm:py-28">
      <h1 className="text-center">Reset password</h1>

      {sent ? (
        <p role="status" className="type-micro mt-12 text-center text-[var(--muted)]">
          {sent} Check your inbox and spam folder. The link expires in 30 minutes.
        </p>
      ) : (
        <form onSubmit={handleSubmit} className="mt-12">
          <p className="type-micro text-[var(--muted)]">Enter your account email and we will send you a link to choose a new password.</p>
          <div className="mt-7">
            <label className="field-label" htmlFor="forgot-email">
              Email
            </label>
            <input
              id="forgot-email"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              autoComplete="email"
              className="input-soft"
            />
          </div>

          {error && (
            <p role="alert" className="type-micro mt-6 text-[var(--error)]">
              {error}
            </p>
          )}

          <button type="submit" disabled={loading} className="btn-primary mt-10 w-full disabled:opacity-40">
            {loading ? "Sending…" : "Send reset link"}
          </button>
        </form>
      )}

      <p className="type-micro mt-10 text-center text-[var(--muted)]">
        <Link href="/login" className="text-black underline underline-offset-4 transition-opacity hover:opacity-50">
          Back to sign in
        </Link>
      </p>
    </div>
  );
}
