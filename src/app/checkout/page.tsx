import CheckoutClient from "./CheckoutClient";
import { getCheckoutProviders } from "@/lib/payments/providers";

export const dynamic = "force-dynamic";

export default function CheckoutPage() {
  return <CheckoutClient availableProviders={getCheckoutProviders()} />;
}
