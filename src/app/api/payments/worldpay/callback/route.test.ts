import assert from "node:assert/strict";
import { it } from "node:test";
import { NextRequest } from "next/server";
import { GET } from "./route";

it("treats browser success claims as pending, never as proof of payment", async () => {
  const response = await GET(new NextRequest("https://vinx.example/api/payments/worldpay/callback?orderId=order-123&status=0&payment=paid"));
  assert.equal(response.status, 307);
  assert.equal(response.headers.get("location"), "https://vinx.example/orders/order-123?payment=pending");
});

it("keeps cancellation advisory and redirects only to a local order path", async () => {
  const response = await GET(new NextRequest("https://vinx.example/api/payments/worldpay/callback?orderId=https://evil.example&cancelled=1"));
  const destination = new URL(response.headers.get("location")!);
  assert.equal(destination.origin, "https://vinx.example");
  assert.equal(destination.searchParams.get("payment"), "cancelled");
  assert.equal((await GET(new NextRequest("https://vinx.example/api/payments/worldpay/callback?status=0"))).headers.get("location"), "https://vinx.example/account");
});
