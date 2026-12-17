import { NextRequest, NextResponse } from "next/server";

export async function GET(req: NextRequest) {
  // Returning to Vinx does not prove the card was charged. Only the signed
  // Worldpay settlement webhook can grant membership time.
  return NextResponse.redirect(new URL("/account?vip=pending#vip", req.url));
}
