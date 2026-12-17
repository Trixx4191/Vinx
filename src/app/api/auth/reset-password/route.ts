import { NextRequest, NextResponse } from "next/server";
import { resetPasswordSchema } from "@/lib/validation";
import { rateLimit } from "@/lib/rateLimit";
import { clientIpKey } from "@/lib/clientIp";
import { withSafeErrors } from "@/lib/safeErrors";
import { resetPassword } from "@/lib/passwordReset";

export async function POST(req: NextRequest) {
  return withSafeErrors(async () => {
    // Tokens are unguessable, but a cap still costs nothing and keeps anyone
    // from making bcrypt the thing they exhaust.
    const ip = clientIpKey((name) => req.headers.get(name));
    const { ok } = await rateLimit(`reset:ip:${ip}`, 10, 15 * 60_000);
    if (!ok) return NextResponse.json({ error: "Too many attempts. Wait 15 minutes and try again." }, { status: 429 });

    const parsed = resetPasswordSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.errors[0]?.message ?? "Invalid input" }, { status: 400 });
    }

    const result = await resetPassword(parsed.data.token, parsed.data.password);
    if (!result.ok) {
      return NextResponse.json(
        { error: "This reset link is invalid or has expired. Request a new one." },
        { status: 400 }
      );
    }
    return NextResponse.json({ ok: true });
  });
}
