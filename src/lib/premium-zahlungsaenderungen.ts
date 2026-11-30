import Stripe from "stripe";

import { createClient } from "@supabase/supabase-js";

const stripe = new Stripe(
  import.meta.env.STRIPE_SECRET_KEY,
  {
    apiVersion: "2024-06-20",
  }
);

const supabase = createClient(
  import.meta.env.PUBLIC_SUPABASE_URL,
  import.meta.env.SUPABASE_SERVICE_ROLE_KEY,
  {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  }
);

export async function processPremiumPaymentChange(
  event: Stripe.Event
): Promise<void> {

  if (!event.livemode) {
    return;
  }

  let paymentIntentId: string | null = null;

  if (event.type === "charge.refunded") {

    const charge = event.data.object as Stripe.Charge;

    paymentIntentId =
      typeof charge.payment_intent === "string"
        ? charge.payment_intent
        : charge.payment_intent?.id ?? null;

  } else if (
    event.type === "refund.created" ||
    event.type === "refund.updated" ||
    event.type === "refund.failed"
  ) {

    const refund = event.data.object as Stripe.Refund;

    paymentIntentId =
      typeof refund.payment_intent === "string"
        ? refund.payment_intent
        : refund.payment_intent?.id ?? null;

    if (!paymentIntentId) {

      const chargeId =
        typeof refund.charge === "string"
          ? refund.charge
          : refund.charge?.id;

      if (chargeId) {

        const charge =
          await stripe.charges.retrieve(chargeId);

        paymentIntentId =
          typeof charge.payment_intent === "string"
            ? charge.payment_intent
            : charge.payment_intent?.id ?? null;
      }
    }

  } else if (
    event.type === "charge.dispute.created" ||
    event.type === "charge.dispute.updated" ||
    event.type === "charge.dispute.closed"
  ) {

    const dispute = event.data.object as Stripe.Dispute;

    paymentIntentId =
      typeof dispute.payment_intent === "string"
        ? dispute.payment_intent
        : dispute.payment_intent?.id ?? null;

    if (!paymentIntentId) {

      const chargeId =
        typeof dispute.charge === "string"
          ? dispute.charge
          : dispute.charge?.id;

      if (chargeId) {

        const charge =
          await stripe.charges.retrieve(chargeId);

        paymentIntentId =
          typeof charge.payment_intent === "string"
            ? charge.payment_intent
            : charge.payment_intent?.id ?? null;
      }
    }

  } else {
    return;
  }

  if (!paymentIntentId) {
    throw new Error(
      "Stripe-Zahlungsreferenz fehlt."
    );
  }

  await synchronizePremiumPayment(
    paymentIntentId,
    event.id
  );
}

export async function synchronizePremiumPayment(
  paymentIntentId: string,
  eventId: string,
  attempt: number = 1
): Promise<void> {
  const { data: order, error: orderError } =
    await supabase
      .from("premium_orders")
      .select("*")
      .eq("stripe_payment_intent_id", paymentIntentId)
      .maybeSingle();

  if (orderError) {
    throw new Error(
      "Premium-Bestellung konnte nicht geprüft werden."
    );
  }

  if (!order) {
    return;
  }

  const paymentIntent =
    await stripe.paymentIntents.retrieve(
      paymentIntentId,
      { expand: ["latest_charge"] }
    );

  const charge = paymentIntent.latest_charge;

  if (
    !paymentIntent.livemode ||
    !charge ||
    typeof charge === "string" ||
    !charge.livemode ||
    paymentIntent.amount !== order.amount_total ||
    paymentIntent.currency !== order.currency
  ) {
    throw new Error(
      "Stripe-Zahlungsdaten stimmen nicht überein."
    );
  }

  const refunds = await stripe.refunds.list({
    charge: charge.id,
    limit: 100,
  });

  const disputes = await stripe.disputes.list({
    payment_intent: paymentIntentId,
    limit: 100,
  });

  if (refunds.has_more || disputes.has_more) {
    throw new Error(
      "Zahlungsänderungen konnten nicht vollständig geprüft werden."
    );
  }

  const relevantRefunds = refunds.data.filter(
    (refund) =>
      refund.status !== "failed" &&
      refund.status !== "canceled"
  );

  const relevantDisputes = disputes.data.filter(
    (dispute) =>
      dispute.status !== "won" &&
      dispute.status !== "warning_closed"
  );

  const latestRefund =
    [...refunds.data].sort(
      (a, b) => b.created - a.created
    )[0];

  const latestDispute =
    [...disputes.data].sort(
      (a, b) => b.created - a.created
    )[0];

  const successfulRefunds = refunds.data.filter(
    (refund) => refund.status === "succeeded"
  );

  const successfulRefundAmount =
    successfulRefunds.reduce(
      (total, refund) => total + refund.amount,
      0
    );

  if (
    !Number.isSafeInteger(successfulRefundAmount) ||
    successfulRefundAmount < 0 ||
    successfulRefundAmount > order.amount_total ||
    successfulRefunds.some(
      (refund) => refund.currency !== order.currency
    )
  ) {
    throw new Error(
      "Rueckerstattungsbetraege stimmen nicht ueberein."
    );
  }

  const effectiveRefundStatus =
    successfulRefundAmount === order.amount_total
      ? "succeeded"
      : relevantRefunds.some(
          (refund) => refund.status !== "succeeded"
        )
        ? "pending"
        : successfulRefundAmount > 0
          ? "succeeded"
          : latestRefund?.status ?? null;

  const hasRefund =
    charge.refunded ||
    charge.amount_refunded > 0 ||
    relevantRefunds.length > 0;

  const hasDispute =
    relevantDisputes.length > 0 ||
    (charge.disputed && disputes.data.length === 0);

  const disputeResolved =
    disputes.data.length > 0 &&
    disputes.data.every(
      (dispute) =>
        dispute.status === "won" ||
        dispute.status === "warning_closed"
    );

  const reasons: string[] = [];

  if (hasRefund) {
    reasons.push("RUECKERSTATTUNG_PRUEFEN");
  }

  if (hasDispute) {
    reasons.push("ZAHLUNGSSTREIT_PRUEFEN");
  }

  if (order.activated_at && reasons.length > 0) {
    reasons.push("BESTEHENDEN_PREMIUM_ZUGANG_PRUEFEN");
  }

  // Gewonnene Streitfaelle wieder als bezahlt fuehren.
  // Rueckerstattungen behalten Vorrang.

  const paymentStatus = hasRefund
    ? "refunded"
    : hasDispute
      ? "disputed"
      : disputeResolved &&
          order.payment_status === "disputed"
        ? "paid"
        : order.payment_status;

  const previousReasons: string[] = (
    order.payment_review_reason ?? ""
  )
    .split(";")
    .map((reason: string) => reason.trim())
    .filter(Boolean);

  const canClearDisputeReview =
    disputeResolved &&
    !hasRefund &&
    !hasDispute &&
    paymentStatus === "paid" &&
    previousReasons.includes("ZAHLUNGSSTREIT_PRUEFEN") &&
    previousReasons.every(
      (reason) =>
        reason === "ZAHLUNGSSTREIT_PRUEFEN" ||
        reason === "BESTEHENDEN_PREMIUM_ZUGANG_PRUEFEN"
    );

  const reviewRequired =
    reasons.length > 0 ||
    paymentStatus !== "paid" ||
    (
      order.payment_review_required &&
      !canClearDisputeReview
    );

  const reviewReason = canClearDisputeReview
    ? null
    : [...new Set([...previousReasons, ...reasons])]
        .join("; ") || null;

  let updateQuery = supabase
      .from("premium_orders")
      .update({
        payment_status: paymentStatus,
        refunded_amount: successfulRefundAmount,
        refund_status: effectiveRefundStatus,
        refunded_at: latestRefund
          ? new Date(
              latestRefund.created * 1000
            ).toISOString()
          : null,
        stripe_dispute_id:
          latestDispute?.id ?? null,
        dispute_status:
          latestDispute?.status ?? null,
        disputed_at: latestDispute
          ? new Date(
              latestDispute.created * 1000
            ).toISOString()
          : null,
        payment_status_updated_at:
          new Date().toISOString(),
        payment_review_required: reviewRequired,
        payment_review_reason: reviewReason,
      })
      .eq("id", order.id)
      .eq("payment_status", order.payment_status);

  if (order.payment_status_updated_at == null) {
    updateQuery = updateQuery.is(
      "payment_status_updated_at",
      null
    );
  } else {
    updateQuery = updateQuery.eq(
      "payment_status_updated_at",
      order.payment_status_updated_at
    );
  }

  const { data: updated, error: updateError } =
    await updateQuery.select("id");

  if (!updateError && updated?.length === 0 && attempt < 3) {
    console.log(
      "Premium-Zahlungsabgleich wird wiederholt:",
      {
        orderId: order.id,
        eventId,
        attempt,
      }
    );

    await synchronizePremiumPayment(
      paymentIntentId,
      eventId,
      attempt + 1
    );

    return;
  }

  if (updateError || updated?.length !== 1) {
    throw new Error(
      "Premium-Zahlungsstatus konnte nicht aktualisiert werden."
    );
  }

  console.log(
    "Premium-Zahlungsänderung verarbeitet:",
    {
      orderId: order.id,
      eventId,
      paymentStatus,
      reviewRequired,
    }
  );
}
