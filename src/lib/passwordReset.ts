import { createHash, randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/prisma";
import { sendPasswordChanged, sendPasswordReset } from "@/lib/email/notifications";

/**
 * "Forgot password", end to end.
 *
 * The properties that matter, and where each one comes from:
 *
 *  - A reset link cannot be guessed: 32 random bytes (256 bits).
 *  - A database leak does not hand out working links: only the SHA-256 of the
 *    token is stored. A fast hash is right here — the input is random, not a
 *    human password, so there is nothing for a slow hash to protect.
 *  - A link works once and briefly: 30 minutes, then consumed atomically, so
 *    two tabs racing the same link cannot both set a password.
 *  - Asking for a new link kills the old ones: only the latest email works.
 *  - Whoever was signed in is signed out: the reset bumps sessionVersion, the
 *    same lever as "sign out everywhere". A reset is often the response to a
 *    takeover, and the attacker's session must not outlive it.
 *  - Nothing reveals whether an email has an account: the request route always
 *    answers the same way, and the email is sent off the request path.
 */

export const RESET_TTL_MINUTES = 30;
const RESET_TTL_MS = RESET_TTL_MINUTES * 60_000;
const BCRYPT_ROUNDS = 12;

export function hashResetToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function createResetToken(): { token: string; tokenHash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, tokenHash: hashResetToken(token) };
}

/** Shape check before touching the database: 32 bytes is 43 base64url chars. */
export function isWellFormedResetToken(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
}

export function isResetTokenUsable(
  row: { expiresAt: Date; usedAt: Date | null } | null,
  now: Date = new Date()
): boolean {
  return !!row && row.usedAt === null && row.expiresAt.getTime() > now.getTime();
}

/**
 * Issue a reset link if the email belongs to an account. Resolves the same way
 * whether or not it does — the caller must not branch on anything here.
 */
export async function requestPasswordReset(email: string): Promise<void> {
  const user = await prisma.user.findUnique({ where: { email }, select: { id: true, email: true, name: true } });
  if (!user) return;

  const { token, tokenHash } = createResetToken();
  await prisma.$transaction([
    prisma.passwordResetToken.deleteMany({ where: { userId: user.id } }),
    prisma.passwordResetToken.create({
      data: { userId: user.id, tokenHash, expiresAt: new Date(Date.now() + RESET_TTL_MS) }
    })
  ]);

  await sendPasswordReset(user, token, RESET_TTL_MINUTES);
}

export type ResetResult = { ok: true } | { ok: false; reason: "invalid-or-expired" };

export async function resetPassword(token: string, newPassword: string): Promise<ResetResult> {
  if (!isWellFormedResetToken(token)) return { ok: false, reason: "invalid-or-expired" };

  const row = await prisma.passwordResetToken.findUnique({
    where: { tokenHash: hashResetToken(token) },
    select: { id: true, userId: true, expiresAt: true, usedAt: true }
  });
  if (!row || !isResetTokenUsable(row)) return { ok: false, reason: "invalid-or-expired" };

  // Hashed before the transaction: bcrypt is slow, and holding a transaction
  // open across it would only widen the window for conflicts.
  const passwordHash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);

  const consumed = await prisma.$transaction(async (tx) => {
    // The consume is the guard: only one request can flip usedAt from null,
    // so a link replayed in parallel sets the password at most once.
    const claim = await tx.passwordResetToken.updateMany({
      where: { id: row.id, usedAt: null, expiresAt: { gt: new Date() } },
      data: { usedAt: new Date() }
    });
    if (claim.count !== 1) return false;

    await tx.user.update({
      where: { id: row.userId },
      data: { passwordHash, sessionVersion: { increment: 1 } }
    });
    await tx.passwordResetToken.deleteMany({ where: { userId: row.userId, id: { not: row.id } } });
    return true;
  });

  if (!consumed) return { ok: false, reason: "invalid-or-expired" };

  await sendPasswordChanged(row.userId);
  return { ok: true };
}
