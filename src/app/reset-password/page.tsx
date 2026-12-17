"use client";

import { Suspense, useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";

function ResetPasswordForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  // Read once, then taken out of the address bar so the token does not linger
  // in history, bookmarks or a screenshot of the page.
  const [token] = useState(() => searchParams.get("token") ?? "");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (window.location.search) window.history.replaceState(null, "", window.location.pathname);
  }, []);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (password !== confirm) {
      setError("The two passwords do not match.");
      return;
    }
    setLoading(true);
    try {
      const response = await fetch("/api/auth/reset-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, password })
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(data.error ?? "Could not reset your password. Request a new link.");
        return;
      }
      router.replace("/login?reason=password-reset");
    } catch {
      setError("Could not reset your password. Try again shortly.");
    } finally {
      setLoading(false);
    }
  }

  if (!token) {
    return (
      <div className="mx-auto max-w-xs py-20 text-center sm:py-28">
        <h1>Reset password</h1>
        <p className="type-micro mt-12 text-[var(--muted)]">This reset link is incomplete. Open the link from your email again, or request a new one.</p>
        <Link href="/forgot-password" className="btn-primary mt-10 inline-block w-full">
          Request a new link
        </Link>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-xs py-20 sm:py-28">
      <h1 className="text-center">Choose a new password</h1>

      <form onSubmit={handleSubmit} className="mt-12">
        <div className="space-y-7">
          <div>
            <label className="field-label" htmlFor="reset-password">
              New password
            </label>
            <input
              id="reset-password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              minLength={10}
              maxLength={72}
              autoComplete="new-password"
              className="input-soft"
            />
            <p className="type-micro mt-2 text-[var(--muted)]">At least 10 characters, with a letter and a number.</p>
          </div>
          <div>
            <label className="field-label" htmlFor="reset-confirm">
              Confirm new password
            </label>
            <input
              id="reset-confirm"
              type="password"
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
              required
              autoComplete="new-password"
              className="input-soft"
            />
          </div>
        </div>

        {error && (
          <p role="alert" className="type-micro mt-6 text-[var(--error)]">
            {error}{" "}
            {error.includes("expired") && (
              <Link href="/forgot-password" className="underline underline-offset-4">
                Request a new link
              </Link>
            )}
          </p>
        )}

        <button type="submit" disabled={loading} className="btn-primary mt-10 w-full disabled:opacity-40">
          {loading ? "Saving…" : "Set new password"}
        </button>
      </form>
    </div>
  );
}

export default function ResetPasswordPage() {
  return (
    <Suspense fallback={<div className="mx-auto max-w-sm py-16" />}>
      <ResetPasswordForm />
    </Suspense>
  );
}
