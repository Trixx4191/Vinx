import { NextRequest, NextResponse, after } from "next/server";
import { forgotPasswordSchema } from "@/lib/validation";
import { rateLimit } from "@/lib/rateLimit";
import { clientIpKey } from "@/lib/clientIp";
import { withSafeErrors } from "@/lib/safeErrors";
import { requestPasswordReset } from "@/lib/passwordReset";

// The same answer for every well-formed request, account or not. Anything
// else — a different message, status, or even response time — tells a
// stranger which emails are customers here.
const ACCEPTED = { ok: true, message: "If an account uses that email, a reset link is on its way." };

export async function POST(req: NextRequest) {
  return withSafeErrors(async () => {
    const parsed = forgotPasswordSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.errors[0]?.message ?? "Invalid input" }, { status: 400 });
    }
    const { email } = parsed.data;

    // Per address, so nobody can flood one inbox; per IP, so one machine
    // cannot spray every address. Counted for unknown emails too, so the limit
    // itself reveals nothing.
    const ip = clientIpKey((name) => req.headers.get(name));
    const [perEmail, perIp] = await Promise.all([
      rateLimit(`forgot:email:${email}`, 3, 15 * 60_000),
      rateLimit(`forgot:ip:${ip}`, 10, 15 * 60_000)
    ]);
    if (!perEmail.ok || !perIp.ok) {
      return NextResponse.json({ error: "Too many requests. Wait 15 minutes and try again." }, { status: 429 });
    }

    // After the response, so the time an SMTP round trip takes is not visible
    // as a slower answer for real accounts.
    after(async () => {
      try {
        await requestPasswordReset(email);
      } catch (error) {
        console.error("[auth] password reset request failed", error);
      }
    });

    return NextResponse.json(ACCEPTED);
  });
}
