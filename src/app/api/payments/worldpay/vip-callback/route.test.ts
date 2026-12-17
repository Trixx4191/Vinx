import assert from "node:assert/strict";
import { it } from "node:test";
import { NextRequest } from "next/server";
import { GET } from "./route";

it("never grants VIP based on a browser success claim", async () => {
  const response = await GET(new NextRequest("https://vinx.example/api/payments/worldpay/vip-callback?purchaseId=anything&status=0&vip=welcome"));
  assert.equal(response.headers.get("location"), "https://vinx.example/account?vip=pending#vip");
});
