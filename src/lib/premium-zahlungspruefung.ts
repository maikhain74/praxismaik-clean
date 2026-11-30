import Stripe from "stripe";

const stripe = new Stripe(
  import.meta.env.STRIPE_SECRET_KEY,
  {
    apiVersion: "2024-06-20",
  }
);

type PremiumPaymentReference = {
  stripe_session_id: string;
  stripe_payment_intent_id: string | null;
  stripe_price_id: string;
  customer_email: string;
  premium_type: string;
  amount_total: number;
  currency: string;
  payment_status: string;
};

export async function verifyPremiumPayment(
  order: PremiumPaymentReference
): Promise<void> {

  if (
    order.payment_status !== "paid" ||
    order.premium_type !== "azubi" ||
    order.amount_total !== 3900 ||
    order.currency !== "eur" ||
    !order.stripe_payment_intent_id ||
    !order.stripe_session_id.startsWith("cs_live_")
  ) {
    throw new Error(
      "Premium-Bestellung ist nicht zur Wiederherstellung berechtigt."
    );
  }

  const session =
    await stripe.checkout.sessions.retrieve(
      order.stripe_session_id
    );

  const paymentIntentId =
    typeof session.payment_intent === "string"
      ? session.payment_intent
      : session.payment_intent?.id;

  const customerEmail = (
    session.customer_details?.email ??
    session.customer_email ??
    ""
  ).trim().toLowerCase();

  if (
    session.livemode !== true ||
    session.mode !== "payment" ||
    session.status !== "complete" ||
    session.payment_status !== "paid" ||
    session.metadata?.checkout_flow !== "premium_guest_v1" ||
    session.metadata?.premium_type !== "azubi" ||
    session.amount_total !== order.amount_total ||
    session.currency !== order.currency ||
    paymentIntentId !== order.stripe_payment_intent_id ||
    customerEmail !== order.customer_email.trim().toLowerCase()
  ) {
    throw new Error(
      "Stripe-Bestelldaten konnten nicht bestätigt werden."
    );
  }

  const lineItems =
    await stripe.checkout.sessions.listLineItems(
      session.id,
      { limit: 2 }
    );

  if (
    lineItems.has_more ||
    lineItems.data.length !== 1 ||
    lineItems.data[0].quantity !== 1 ||
    lineItems.data[0].price?.id !== order.stripe_price_id
  ) {
    throw new Error(
      "Ursprüngliches Premium-Produkt konnte nicht bestätigt werden."
    );
  }

  const paymentIntent =
    await stripe.paymentIntents.retrieve(
      order.stripe_payment_intent_id,
      { expand: ["latest_charge"] }
    );

  if (
    paymentIntent.livemode !== true ||
    paymentIntent.status !== "succeeded" ||
    paymentIntent.amount !== order.amount_total ||
    paymentIntent.amount_received !== order.amount_total ||
    paymentIntent.currency !== order.currency
  ) {
    throw new Error(
      "Stripe-Zahlung ist nicht vollständig bestätigt."
    );
  }

  const charge = paymentIntent.latest_charge;

  if (!charge || typeof charge === "string") {
    throw new Error(
      "Zahlungsdetails konnten nicht geladen werden."
    );
  }

  if (
    charge.livemode !== true ||
    charge.status !== "succeeded" ||
    charge.paid !== true ||
    charge.captured !== true ||
    charge.amount !== order.amount_total ||
    charge.currency !== order.currency
  ) {
    throw new Error(
      "Ursprüngliche Belastung konnte nicht bestätigt werden."
    );
  }

  if (
    charge.refunded ||
    charge.amount_refunded > 0
  ) {
    throw new Error(
      "Für diese Zahlung liegt eine Rückerstattung vor."
    );
  }

  const refunds = await stripe.refunds.list({
    charge: charge.id,
    limit: 100,
  });

  if (
    refunds.has_more ||
    refunds.data.some(
      (refund) =>
        refund.status !== "failed" &&
        refund.status !== "canceled"
    )
  ) {
    throw new Error(
      "Rückerstattungsstatus erfordert eine manuelle Prüfung."
    );
  }

  const disputes = await stripe.disputes.list({
    payment_intent: paymentIntent.id,
    limit: 100,
  });

  if (
    disputes.has_more ||
    (charge.disputed && disputes.data.length === 0) ||
    disputes.data.some(
      (dispute) =>
        dispute.status !== "won" &&
        dispute.status !== "warning_closed"
    )
  ) {
    throw new Error(
      "Zahlungsstreit erfordert eine manuelle Prüfung."
    );
  }
}
