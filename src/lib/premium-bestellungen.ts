import Stripe from "stripe";
import { createClient } from "@supabase/supabase-js";

const stripe = new Stripe(import.meta.env.STRIPE_SECRET_KEY, {
  apiVersion: "2024-06-20",
});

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

const CONSENT_VERSION = "premium-azubi-v1";
const EXPECTED_AMOUNT = 3900;
const EXPECTED_CURRENCY = "eur";

export async function processPremiumGuestPurchase(
  session: Stripe.Checkout.Session
) {
  const metadata = session.metadata ?? {};

  if (metadata.checkout_flow !== "premium_guest_v1") {
    return null;
  }

  if (
    session.livemode !== true ||
    session.mode !== "payment" ||
    session.status !== "complete" ||
    session.payment_status !== "paid"
  ) {
    throw new Error(
      "Premium-Zahlung ist nicht vollständig bestätigt."
    );
  }

  if (metadata.premium_type !== "azubi") {
    throw new Error("Ungültiger Premium-Produkttyp.");
  }

  const expectedPriceId = import.meta.env.STRIPE_PRICE_ID;

  if (!expectedPriceId) {
    throw new Error("Premium-Preis-ID fehlt.");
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
    lineItems.data[0].price?.id !== expectedPriceId
  ) {
    throw new Error(
      "Premium-Produkt konnte nicht bestätigt werden."
    );
  }

  if (
    session.amount_total !== EXPECTED_AMOUNT ||
    session.currency !== EXPECTED_CURRENCY
  ) {
    throw new Error(
      "Premium-Kaufbetrag oder Währung stimmt nicht."
    );
  }

  if (
    metadata.withdrawal_consent !== "true" ||
    metadata.withdrawal_consent_version !== CONSENT_VERSION ||
    !metadata.withdrawal_consent_at ||
    !metadata.withdrawal_consent_text
  ) {
    throw new Error(
      "Widerrufszustimmung fehlt oder ist ungültig."
    );
  }

  const consentTimestamp = Date.parse(
    metadata.withdrawal_consent_at
  );

  if (
    !Number.isFinite(consentTimestamp) ||
    consentTimestamp > Date.now() ||
    consentTimestamp > (session.created + 60) * 1000
  ) {
    throw new Error(
      "Zeitpunkt der Widerrufszustimmung ist ungültig."
    );
  }

  const customerEmail = (
    session.customer_details?.email ??
    session.customer_email ??
    ""
  ).trim().toLowerCase();

  if (!customerEmail || !customerEmail.includes("@")) {
    throw new Error("Kunden-E-Mail fehlt.");
  }

  const paymentIntentId =
    typeof session.payment_intent === "string"
      ? session.payment_intent
      : session.payment_intent?.id ?? null;

  if (!paymentIntentId) {
    throw new Error("Stripe-Zahlungs-ID fehlt.");
  }

  const stripeCustomerId =
    typeof session.customer === "string"
      ? session.customer
      : session.customer?.id ?? null;

  const { error: insertError } = await supabase
    .from("premium_orders")
    .upsert(
      {
        stripe_session_id: session.id,
        stripe_payment_intent_id: paymentIntentId,
        stripe_customer_id: stripeCustomerId,
        stripe_price_id: expectedPriceId,

        customer_email: customerEmail,

        premium_type: "azubi",
        amount_total: EXPECTED_AMOUNT,
        currency: EXPECTED_CURRENCY,
        payment_status: "paid",

        withdrawal_consent: true,
        withdrawal_consent_at:
          new Date(consentTimestamp).toISOString(),
        withdrawal_consent_version: CONSENT_VERSION,
        withdrawal_consent_text:
          metadata.withdrawal_consent_text,

        delivery_status: "pending",
      },
      {
        onConflict: "stripe_session_id",
        ignoreDuplicates: true,
      }
    );

  if (insertError) {
    throw new Error(
      "Premium-Bestellung konnte nicht gespeichert werden: " +
      insertError.message
    );
  }

  const { data: order, error: orderError } =
    await supabase
      .from("premium_orders")
      .select("*")
      .eq("stripe_session_id", session.id)
      .single();

  if (orderError || !order) {
    throw new Error(
      "Gespeicherte Premium-Bestellung konnte nicht geladen werden."
    );
  }

  if (
    order.stripe_payment_intent_id !== paymentIntentId ||
    order.stripe_price_id !== expectedPriceId ||
    order.customer_email !== customerEmail ||
    order.premium_type !== "azubi" ||
    order.amount_total !== EXPECTED_AMOUNT ||
    order.currency !== EXPECTED_CURRENCY
  ) {
    throw new Error(
      "Gespeicherte Bestelldaten stimmen nicht mit Stripe überein."
    );
  }

  return order;
}
