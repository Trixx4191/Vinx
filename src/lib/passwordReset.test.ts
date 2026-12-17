import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createResetToken, hashResetToken, isResetTokenUsable, isWellFormedResetToken } from "@/lib/passwordReset";

describe("password reset tokens", () => {
  it("issues a 256-bit token and stores only its hash", () => {
    const { token, tokenHash } = createResetToken();
    assert.equal(isWellFormedResetToken(token), true);
    assert.equal(tokenHash, hashResetToken(token));
    assert.notEqual(tokenHash, token);
    assert.match(tokenHash, /^[0-9a-f]{64}$/);
  });

  it("never issues the same token twice", () => {
    const tokens = new Set(Array.from({ length: 200 }, () => createResetToken().token));
    assert.equal(tokens.size, 200);
  });

  it("rejects malformed tokens before any lookup", () => {
    for (const bad of ["", "short", "a".repeat(44), "a".repeat(42) + "!", null, 42]) {
      assert.equal(isWellFormedResetToken(bad), false, `expected ${String(bad)} to be refused`);
    }
  });

  it("is usable only while unexpired and unused", () => {
    const now = new Date("2026-12-17T12:00:00Z");
    const later = new Date("2026-12-17T12:30:00Z");
    const earlier = new Date("2026-12-17T11:59:59Z");
    assert.equal(isResetTokenUsable({ expiresAt: later, usedAt: null }, now), true);
    assert.equal(isResetTokenUsable({ expiresAt: earlier, usedAt: null }, now), false);
    assert.equal(isResetTokenUsable({ expiresAt: now, usedAt: null }, now), false);
    assert.equal(isResetTokenUsable({ expiresAt: later, usedAt: earlier }, now), false);
    assert.equal(isResetTokenUsable(null, now), false);
  });
});
