import { NextResponse } from "next/server";
import { authenticator } from "otplib";
import QRCode from "qrcode";
import { requireAdmin } from "@/lib/requireAdmin";
import { withSafeErrors } from "@/lib/safeErrors";
import { prisma } from "@/lib/prisma";

// Step 1 of enabling 2FA: generate a fresh secret, store it (but leave
// twoFactorEnabled false), and hand back a QR code to scan. It only takes
// effect once /api/admin/2fa/verify confirms the admin can actually produce
// a valid code from it — otherwise someone could lock themselves out with a
// typo'd authenticator app setup.
//
// Refused while 2FA is already on. Setup writes a new secret and sets enabled
// to false, so allowing it here would be a second, unguarded "disable" button:
// a hijacked session could strip 2FA without the current code that
// /api/admin/2fa/disable insists on. Turning it off has to go through there.
export async function POST() {
  const admin = await requireAdmin();
  if (!admin.authorized) return admin.response;

  return withSafeErrors(async () => {
    const current = await prisma.user.findUnique({
      where: { id: admin.session.user!.id! },
      select: { twoFactorEnabled: true }
    });
    if (current?.twoFactorEnabled) {
      return NextResponse.json(
        { error: "Two-factor authentication is already on. Disable it with a current code first." },
        { status: 409 }
      );
    }

    const secret = authenticator.generateSecret();
    const email = admin.session.user!.email!;

    await prisma.user.update({
      where: { id: admin.session.user!.id! },
      data: { twoFactorSecret: secret, twoFactorEnabled: false }
    });

    const otpauthUrl = authenticator.keyuri(email, "Vinx Admin", secret);
    const qrCodeDataUrl = await QRCode.toDataURL(otpauthUrl);

    return NextResponse.json({ qrCodeDataUrl, secret });
  });
}
