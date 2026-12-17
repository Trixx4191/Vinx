import { getServerSession } from "next-auth";
import { redirect, notFound } from "next/navigation";
import Link from "next/link";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { formatPrice } from "@/types/product";
import PayButton from "@/components/PayButton";
import { isAdminRole } from "@/lib/roles";
import { Kicker } from "@/components/luxury";
import OrderTimeline from "./OrderTimeline";
import { STORE_CURRENCY } from "@/lib/currency";
import { getCheckoutProviders } from "@/lib/payments/providers";

export default async function OrderDetailPage({
  params,
  searchParams
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ created?: string; payment?: string }>;
}) {
  const session = await getServerSession(authOptions);
  const userId = (session?.user as { id?: string } | undefined)?.id;
  const role = (session?.user as { role?: string } | undefined)?.role;
  if (!session || !userId) redirect("/login");
  const { id } = await params;
  const { created, payment } = await searchParams;

  const order = await prisma.order.findUnique({
    where: { id },
    include: {
      items: { include: { variant: { include: { product: true } } } },
      address: true,
      statusHistory: { orderBy: { createdAt: "asc" } }
    }
  });

  if (!order) notFound();

  // Ownership check: a customer can only ever see their own order, no
  // matter what ID is in the URL. Admins can see any order.
  if (order.userId !== userId && !isAdminRole(role)) notFound();

  const isPending = order.status === "PENDING";
  const isPaid = order.status === "PAID";
  const needsPaymentReview = order.paymentReviewRequired;
  const usesPreviousCurrency = isPending && order.currency !== STORE_CURRENCY;
  const canResumePayment = isPending && !needsPaymentReview && !usesPreviousCurrency &&
    getCheckoutProviders().some((provider) => provider === order.paymentProvider) &&
    !!order.paymentExpiresAt && order.paymentExpiresAt > new Date();
  const hasFailed = order.status === "FAILED" || order.status === "CANCELLED";
  const hasConfirmedPayment = ["PAID", "SHIPPED", "DELIVERED"].includes(order.status);
  const awaitingWorldpay = isPending && !needsPaymentReview && order.paymentProvider === "WORLDPAY" && payment === "pending";
  const returnedWithoutPayment = isPending && !needsPaymentReview && order.paymentProvider === "WORLDPAY" && payment === "cancelled";
  const paymentDidNotOpen = canResumePayment && payment === "start_failed";

  return (
    <div className="mx-auto max-w-5xl">
      {/* Status notice. A hairline in the margin rather than a tinted panel —
          a filled colour block is the loudest thing on an otherwise white page
          and pulls attention away from the order itself. */}
      {needsPaymentReview && (
        <p role="status" className="mb-10 border-l-2 border-soft-800 pl-4 text-sm leading-relaxed text-soft-600">
          We received your payment after this order's reservation ended.{" "}
          <Link href="/contact" className="underline underline-offset-4">Contact support</Link>{" "}
          with order number {order.id} before placing another order.
        </p>
      )}
      {created === "1" && canResumePayment && !awaitingWorldpay && !returnedWithoutPayment && (
        <p className="mb-10 border-l-2 border-soft-800 pl-4 text-sm text-soft-600">
          Your order is reserved. Complete payment below to confirm it.
        </p>
      )}
      {usesPreviousCurrency && !needsPaymentReview && (
        <p role="status" className="mb-10 border-l-2 border-soft-800 pl-4 text-sm text-soft-600">
          The store now charges in USD. This unpaid order keeps its earlier currency and cannot start another payment.{" "}
          <Link href="/" className="underline underline-offset-4">Shop at current USD prices</Link>.
        </p>
      )}
      {awaitingWorldpay && (
        <p role="status" className="mb-10 border-l-2 border-soft-800 pl-4 text-sm text-soft-600">
          We are waiting for payment confirmation. Check your payment status before trying again.{" "}
          <a href={`/orders/${order.id}?payment=pending`} className="underline underline-offset-4">
            Refresh payment status
          </a>
        </p>
      )}
      {returnedWithoutPayment && (
        <p role="status" className="mb-10 border-l-2 border-soft-800 pl-4 text-sm text-soft-600">
          Payment has not been confirmed. Your order is reserved, and you can continue payment below.
        </p>
      )}
      {paymentDidNotOpen && (
        <p role="status" className="mb-10 border-l-2 border-soft-800 pl-4 text-sm text-soft-600">
          Your order is saved. Payment did not open. Continue with Pay now below.
        </p>
      )}
      {isPaid && !needsPaymentReview && (
        <p className="mb-10 border-l-2 border-vienna-green pl-4 text-sm text-soft-600">
          Payment confirmed. We will let you know when your order ships.
        </p>
      )}
      {hasFailed && !needsPaymentReview && (
        <p className="type-micro mb-10 text-center text-[var(--error)]">
          This order could not be completed. Please return to your bag and try again.
        </p>
      )}

      <header className="pt-10 text-center">
        <h1>{needsPaymentReview ? "Payment under review" : isPaid ? "Order confirmed" : hasFailed ? "Order incomplete" : "Order placed"}</h1>
        <p className="type-micro mt-2 text-[var(--muted)]">{order.id}</p>
      </header>

      {isPending && !needsPaymentReview && !usesPreviousCurrency && (
        <section className="mt-14 text-center">
          <Kicker>Payment outstanding</Kicker>
          <p className="type-body mx-auto mt-3 max-w-md">
            Your pieces are reserved while this order is pending. Complete payment to confirm it.
          </p>
          <div className="mt-6">
            {canResumePayment ? (
              <PayButton orderId={order.id} provider={order.paymentProvider} />
            ) : (
              <p className="text-sm text-soft-500">Payment is currently unavailable for this order. Please refresh or contact us for help.</p>
            )}
          </div>
        </section>
      )}

      <div className="mt-14 grid gap-14 lg:grid-cols-[minmax(0,1fr)_320px] lg:gap-16">
        <div>
          <section>
            <Kicker>Items</Kicker>
            <ul className="mt-6 divide-y divide-soft-200 border-y border-soft-200">
              {order.items.map((item) => (
                <li key={item.id} className="flex justify-between gap-6 py-5">
                  <div className="min-w-0">
                    <p className="text-sm text-soft-800">{item.variant.product.name}</p>
                    <p className="type-micro mt-1.5 text-soft-400">
                      {item.variant.size} — {item.variant.color} × {item.quantity}
                    </p>
                  </div>
                  <p className="shrink-0 text-sm tabular-nums text-soft-800">
                    {formatPrice(item.priceAtPurchase * item.quantity, order.currency)}
                  </p>
                </li>
              ))}
            </ul>

            <div className="mt-6 flex justify-between">
              <span className="text-sm text-soft-500">
                {needsPaymentReview ? "Payment received" : hasConfirmedPayment ? "Total paid" : isPending ? "Total due" : "Order total"}
              </span>
              <span className="text-sm tabular-nums text-soft-800">
                {formatPrice(order.totalAmount, order.currency)}
              </span>
            </div>
          </section>

          <section className="mt-12">
            <Kicker>Shipping to</Kicker>
            <address className="mt-5 text-sm not-italic leading-relaxed text-soft-500">
              <span className="block text-soft-800">{order.address.fullName}</span>
              {order.address.line1}
              {order.address.line2 && <>, {order.address.line2}</>}
              <br />
              {order.address.city}, {order.address.region}
              <br />
              {order.address.phone}
            </address>
          </section>

          {order.trackingNumber && (
            <section className="mt-12">
              <Kicker>Tracking</Kicker>
              <p className="mt-5 text-sm text-soft-500">
                <span className="text-soft-800">{order.carrier}</span> — {order.trackingNumber}
              </p>
              {order.trackingUrl && (
                <a
                  href={order.trackingUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="type-micro mt-4 inline-block border-b border-soft-800 pb-1 text-soft-800 transition-opacity hover:opacity-50"
                >
                  Track this parcel
                </a>
              )}
              {order.estimatedDelivery && (
                <p className="type-micro mt-4 text-soft-400">
                  Estimated {new Date(order.estimatedDelivery).toLocaleDateString()}
                </p>
              )}
            </section>
          )}
        </div>

        <aside>
          <Kicker>Progress</Kicker>
          <div className="mt-6">
            <OrderTimeline events={order.statusHistory} currentStatus={order.status} />
          </div>

          <Link
            href="/account"
            className="type-micro mt-12 inline-block border-b border-soft-300 pb-1 text-soft-500 transition-colors hover:border-soft-800 hover:text-soft-800"
          >
            All orders
          </Link>
        </aside>
      </div>
    </div>
  );
}
