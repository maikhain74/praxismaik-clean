export const prerender = false;

import Stripe from "stripe";

import {
  verifyPremiumPayment,
} from "../../lib/premium-zahlungspruefung";


import {
  processPremiumPaymentChange,
  synchronizePremiumPayment,
} from "../../lib/premium-zahlungsaenderungen";


import {
  processPremiumGuestPurchase,
} from "../../lib/premium-bestellungen";

import {
  sendPremiumActivation,
} from "../../lib/premium-versand";
import { createClient } from "@supabase/supabase-js";
import { sendMasterkitDownload } from "../../lib/masterkit-versand";
import {
  MASTERKIT_PRODUKTE,
  getMasterkitPreisId,
  type MasterkitProduktKey,
} from "../../lib/masterkit-produkte";

const stripe = new Stripe(import.meta.env.STRIPE_SECRET_KEY, {
  apiVersion: "2024-06-20",
});

const supabase = createClient(
  import.meta.env.PUBLIC_SUPABASE_URL,
  import.meta.env.SUPABASE_SERVICE_ROLE_KEY
);

async function processMasterkitPurchase(
  session: Stripe.Checkout.Session
): Promise<Response | null> {
  const preisZuordnung = new Map<string, MasterkitProduktKey>();

  for (const productKey of Object.keys(
    MASTERKIT_PRODUKTE
  ) as MasterkitProduktKey[]) {
    const priceId = getMasterkitPreisId(productKey);

    if (!priceId) {
      console.error("Masterkit-Preis-ID fehlt:", productKey);
      return new Response("Masterkit-Konfiguration fehlt.", {
        status: 500,
      });
    }

    if (preisZuordnung.has(priceId)) {
      console.error("Doppelte Masterkit-Preis-ID:", productKey);
      return new Response("Masterkit-Konfiguration ungültig.", {
        status: 500,
      });
    }

    preisZuordnung.set(priceId, productKey);
  }

  const lineItems = await stripe.checkout.sessions.listLineItems(
    session.id,
    { limit: 100 }
  );

  const gefundeneProdukte = lineItems.data
    .map((item) => {
      const priceId = item.price?.id;
      return priceId ? preisZuordnung.get(priceId) : undefined;
    })
    .filter(
      (key): key is MasterkitProduktKey => Boolean(key)
    );

  if (gefundeneProdukte.length === 0) {
    return null;
  }

  if (
    gefundeneProdukte.length !== 1 ||
    lineItems.has_more ||
    lineItems.data.length !== 1 ||
    lineItems.data[0].quantity !== 1
  ) {
    console.error("Unerwartete Masterkit-Bestellung:", session.id);
    return new Response("Unerwartete Bestellpositionen.", {
      status: 500,
    });
  }

  const productKey = gefundeneProdukte[0];
  const masterkitPriceId = getMasterkitPreisId(productKey)!;

  if (
    session.mode !== "payment" ||
    session.payment_status !== "paid" ||
    session.livemode !== true
  ) {
    return new Response("OK", { status: 200 });
  }

  if (lineItems.has_more) {
    console.error("Masterkit-Checkout enthält zu viele Positionen:", session.id);

    return new Response("Positionen konnten nicht vollständig geprüft werden.", {
      status: 500,
    });
  }

  if (
    lineItems.data.length !== 1 ||
    lineItems.data[0].quantity !== 1
  ) {
    console.error("Unerwartete Masterkit-Bestellung:", session.id);

    return new Response("Unerwartete Bestellpositionen.", {
      status: 500,
    });
  }

  const customerEmail =
    session.customer_details?.email ??
    session.customer_email;

  if (!customerEmail) {
    console.error("Masterkit-Kauf ohne E-Mail-Adresse:", session.id);

    return new Response("Kunden-E-Mail fehlt.", {
      status: 500,
    });
  }

  if (session.amount_total === null || !session.currency) {
    return new Response("Zahlungsdaten unvollständig.", {
      status: 500,
    });
  }

  const { error } = await supabase
    .from("masterkit_orders")
    .upsert(
      {
        stripe_session_id: session.id,
        stripe_payment_intent_id:
          typeof session.payment_intent === "string"
            ? session.payment_intent
            : session.payment_intent?.id ?? null,
        stripe_price_id: masterkitPriceId,
        customer_email: customerEmail,
        product_key: productKey,
        amount_total: session.amount_total,
        currency: session.currency,
        payment_status: "paid",
      },
      {
        onConflict: "stripe_session_id",
        ignoreDuplicates: true,
      }
    );

  if (error) {
    console.error("Masterkit Supabase Fehler:", error);

    return new Response("Masterkit-Bestellung konnte nicht gespeichert werden.", {
      status: 500,
    });
  }

  console.log("Masterkit-Kauf verarbeitet:", {
    sessionId: session.id,
  });

  try {
    await sendMasterkitDownload(session.id);
  } catch (error) {
    console.error("Masterkit-Versand fehlgeschlagen:", {
      sessionId: session.id,
      error,
    });

    return new Response(
      "Masterkit-Versand fehlgeschlagen.",
      { status: 500 }
    );
  }

  return new Response("OK", { status: 200 });
}

function verifyStripeEvent(
  body: string,
  signature: string
): Stripe.Event {
  const liveSecret =
    import.meta.env.STRIPE_WEBHOOK_SECRET;

  if (!liveSecret) {
    throw new Error(
      "Stripe-Live-Signaturgeheimnis fehlt."
    );
  }

  const event = stripe.webhooks.constructEvent(
    body,
    signature,
    liveSecret
  );

  if (event.livemode !== true) {
    throw new Error(
      "Testereignisse sind nicht zugelassen."
    );
  }

  return event;
}

export async function POST({
  request,
}: {
  request: Request;
}) {
  const body = await request.text();

  const signature =
    request.headers.get("stripe-signature");

  if (!signature) {
    return new Response(
      "Stripe-Signatur fehlt.",
      {
        status: 400,
      }
    );
  }

  let event: Stripe.Event;

  try {
    event = verifyStripeEvent(
      body,
      signature
    );
  } catch (err) {
    const message =
      err instanceof Error
        ? err.message
        : "Unbekannter Webhook-Fehler";

    console.error(
      "Stripe Webhook Signaturfehler:",
      message
    );

    return new Response(
      `Webhook Error: ${message}`,
      {
        status: 400,
      }
    );
  }

  /*
   * Sandbox-Ereignisse niemals für produktive
   * Premium-Freischaltungen verwenden.
   *
   * Stripe erhält trotzdem HTTP 200 und versucht
   * das Ereignis deshalb nicht erneut zuzustellen.
   */
  if (!event.livemode) {
    console.log(
      "Stripe Sandbox-Ereignis ignoriert:",
      {
        eventId: event.id,
        eventType: event.type,
      }
    );

    return new Response("OK", {
      status: 200,
    });
  }

  /*
   * Für PraxisMaik interessiert uns hier nur
   * ein erfolgreich abgeschlossener Checkout.
   */
  /*
   * Nachtraegliche Zahlungsaenderungen fuer
   * Premium-Gastbestellungen verarbeiten.
   */

  if (
    event.type === "charge.refunded" ||
    event.type === "refund.created" ||
    event.type === "refund.updated" ||
    event.type === "refund.failed" ||
    event.type === "charge.dispute.created" ||
    event.type === "charge.dispute.updated" ||
    event.type === "charge.dispute.closed"
  ) {
    try {

      await processPremiumPaymentChange(event);

      if (
        event.type === "charge.dispute.closed" ||
        event.type === "charge.dispute.updated"
      ) {
        const dispute = event.data.object as Stripe.Dispute;

        if (
          dispute.status === "won" ||
          dispute.status === "warning_closed"
        ) {
          let paymentIntentId =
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

          if (!paymentIntentId) {
            throw new Error(
              "Stripe-Zahlungsreferenz fehlt."
            );
          }

          const {
            data: recoveredOrder,
            error: recoveredOrderError,
          } = await supabase
            .from("premium_orders")
            .select("*")
            .eq("stripe_payment_intent_id", paymentIntentId)
            .maybeSingle();

          if (recoveredOrderError) {
            throw new Error(
              "Premium-Bestellung konnte nicht geladen werden."
            );
          }

          if (
            recoveredOrder &&
            recoveredOrder.payment_status === "paid" &&
            recoveredOrder.payment_review_required === false &&
            recoveredOrder.refunded_amount === 0 &&
            recoveredOrder.premium_type === "azubi" &&
            !recoveredOrder.activated_at &&
            !recoveredOrder.activation_token_used_at &&
            !recoveredOrder.email_sent_at &&
            (
              recoveredOrder.delivery_status === "pending" ||
              recoveredOrder.delivery_status === "failed"
            )
          ) {
            await verifyPremiumPayment(recoveredOrder);

            await sendPremiumActivation(
              recoveredOrder.stripe_session_id
            );

            console.log(
              "Premium-Versand nach gewonnenem Streitfall fortgesetzt:",
              {
                orderId: recoveredOrder.id,
                eventId: event.id,
              }
            );
          }
        }
      }

      return new Response("OK", {
        status: 200,
      });

    } catch {

      console.error(
        "Premium-Zahlungsaenderung fehlgeschlagen:",
        {
          eventId: event.id,
          eventType: event.type,
        }
      );

      return new Response(
        "Zahlungsaenderung konnte nicht verarbeitet werden.",
        {
          status: 500,
        }
      );
    }
  }

  if (
    event.type !== "checkout.session.completed" &&
    event.type !== "checkout.session.async_payment_succeeded"
  ) {
    return new Response("OK", {
      status: 200,
    });
  }

  const session =
    event.data.object as Stripe.Checkout.Session;

  if (session.payment_status !== "paid") {
    console.log("Premium-Freischaltung wartet auf Zahlung:", {
      sessionId: session.id,
      paymentStatus: session.payment_status,
    });

    return new Response("OK", {
      status: 200,
    });
  }

  /*
   * Masterkit-Käufe getrennt von Premium verarbeiten.
   */
  /*
   * Neuer Premium-Gastcheckout.
   * Verarbeitung getrennt von bestehenden Kaufprozessen.
   */

  if (
    session.metadata?.checkout_flow ===
    "premium_guest_v1"
  ) {
    try {
      const order =
        await processPremiumGuestPurchase(session);

      if (!order) {
        throw new Error(
          "Premium-Gastbestellung konnte nicht verarbeitet werden."
        );
      }

      await synchronizePremiumPayment(
        order.stripe_payment_intent_id,
        event.id
      );

      const {
        data: currentOrder,
        error: currentOrderError,
      } = await supabase
        .from("premium_orders")
        .select("*")
        .eq("stripe_session_id", session.id)
        .single();

      if (currentOrderError || !currentOrder) {
        throw new Error(
          "Aktueller Premium-Bestellstatus konnte nicht geladen werden."
        );
      }

      if (
        currentOrder.payment_status !== "paid" ||
        currentOrder.payment_review_required
      ) {
        console.log(
          "Premium-Bestellung wartet auf manuelle Zahlungspruefung:",
          {
            sessionId: session.id,
            paymentStatus: currentOrder.payment_status,
          }
        );

        return new Response("OK", { status: 200 });
      }

      await verifyPremiumPayment(currentOrder);

      await sendPremiumActivation(session.id);

      console.log(
        "Premium-Gastbestellung verarbeitet:",
        {
          sessionId: session.id,
        }
      );

      return new Response("OK", {
        status: 200,
      });

    } catch {
      console.error(
        "Premium-Gastbestellung fehlgeschlagen:",
        {
          sessionId: session.id,
        }
      );

      return new Response(
        "Premium-Gastbestellung konnte nicht vollständig verarbeitet werden.",
        {
          status: 500,
        }
      );
    }
  }

  /*
   * Bestehende Masterkit-Kaufverarbeitung.
   */

  const masterkitResponse =
    await processMasterkitPurchase(session);

  if (masterkitResponse) {
    return masterkitResponse;
  }

  const premiumType =
    session.metadata?.premium_type;

  const userId =
    session.metadata?.user_id;

  /*
   * Checkout ohne Premium-Kennzeichnung.
   *
   * Das kann zum Beispiel die 1:1-Lernhilfe
   * oder ein anderes Produkt sein.
   *
   * Das Ereignis ist gültig, deshalb HTTP 200.
   */
  if (!premiumType) {
    console.log(
      "Nicht-Premium-Checkout ignoriert:",
      {
        sessionId: session.id,
      }
    );

    return new Response("OK", {
      status: 200,
    });
  }

  /*
   * Jeder Premium-Kauf muss eindeutig einem
   * angemeldeten PraxisMaik-Konto zugeordnet sein.
   */
  if (!userId) {
    console.error(
      "Premium-Checkout ohne user_id:",
      {
        premiumType,
        sessionId: session.id,
      }
    );

    return new Response(
      "Keine Benutzer-ID für Premium-Kauf gefunden.",
      {
        status: 400,
      }
    );
  }

  if (premiumType === "azubi") {
    const updateData = {
      premium_azubi: true,
      premium_azubi_legacy: true,

      stripe_customer_id:
        String(session.customer ?? ""),

      stripe_checkout_session_id:
        session.id,
    };

    const {
      data,
      error,
    } = await supabase
      .from("profiles")
      .update(updateData)
      .eq("id", userId)
      .select("id");

    if (error) {
      console.error(
        "Supabase Azubi Update Error:",
        error
      );

      return new Response(
        "Supabase Update fehlgeschlagen.",
        {
          status: 500,
        }
      );
    }

    if (!data || data.length !== 1) {
      console.error(
        "Azubi-Profil nicht eindeutig gefunden:",
        {
          userId,
          sessionId: session.id,
          updatedRows:
            data?.length ?? 0,
        }
      );

      return new Response(
        "PraxisMaik-Profil konnte nicht eindeutig aktualisiert werden.",
        {
          status: 500,
        }
      );
    }

    console.log(
      "Azubi-Premium erfolgreich freigeschaltet:",
      {
        userId,
        sessionId: session.id,
      }
    );

    return new Response("OK", {
      status: 200,
    });
  }

  if (
    premiumType ===
    "praxisanleiter"
  ) {
    const updateData = {
      premium_praxisanleiter: true,

      stripe_customer_id:
        String(session.customer ?? ""),

      stripe_checkout_session_id:
        session.id,
    };

    const {
      data,
      error,
    } = await supabase
      .from("profiles")
      .update(updateData)
      .eq("id", userId)
      .select("id");

    if (error) {
      console.error(
        "Supabase Praxisanleiter Update Error:",
        error
      );

      return new Response(
        "Supabase Update fehlgeschlagen.",
        {
          status: 500,
        }
      );
    }

    if (!data || data.length !== 1) {
      console.error(
        "Praxisanleiter-Profil nicht eindeutig gefunden:",
        {
          userId,
          sessionId: session.id,
          updatedRows:
            data?.length ?? 0,
        }
      );

      return new Response(
        "PraxisMaik-Profil konnte nicht eindeutig aktualisiert werden.",
        {
          status: 500,
        }
      );
    }

    console.log(
      "Praxisanleiter-Premium erfolgreich freigeschaltet:",
      {
        userId,
        sessionId: session.id,
      }
    );

    return new Response("OK", {
      status: 200,
    });
  }

  /*
   * Es gibt zwar premium_type, aber keinen
   * von PraxisMaik unterstützten Wert.
   */
  console.error(
    "Unbekannter Premium-Typ ignoriert:",
    {
      premiumType,
      sessionId: session.id,
    }
  );

  return new Response("OK", {
    status: 200,
  });
}