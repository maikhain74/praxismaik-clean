import { createClient } from "@supabase/supabase-js";

import {
  createActivationToken,
  hashActivationToken,
  encryptActivationToken,
  decryptActivationToken,
  verifyActivationToken,
  createActivationExpiry,
} from "./premium-aktivierung-token";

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

export async function sendPremiumActivation(
  sessionId: string
): Promise<void> {
  const resendApiKey = import.meta.env.RESEND_API_KEY;
  const siteUrl = import.meta.env.SITE_URL;

  if (!resendApiKey || !siteUrl) {
    throw new Error(
      "Premium-Versandkonfiguration fehlt."
    );
  }

  const { data: order, error: orderError } =
    await supabase
      .from("premium_orders")
      .select("*")
      .eq("stripe_session_id", sessionId)
      .single();

  if (orderError || !order) {
    throw new Error(
      "Premium-Bestellung nicht gefunden."
    );
  }

  if (
    order.payment_status !== "paid" ||
    order.payment_review_required !== false ||
    order.refunded_amount !== 0 ||
    order.premium_type !== "azubi" ||
    order.amount_total !== 3900 ||
    order.currency !== "eur" ||
    order.withdrawal_consent !== true ||
    !order.withdrawal_consent_text
  ) {
    throw new Error(
      "Premium-Bestellung ist nicht versandbereit."
    );
  }

  if (
    order.email_sent_at ||
    order.delivery_status === "sent" ||
    order.activated_at ||
    order.activation_token_used_at
  ) {
    return;
  }

  const { data: claimed, error: claimError } =
    await supabase.rpc("claim_premium_delivery", {
      p_session_id: sessionId,
    });

  if (claimError || claimed !== true) {
    throw new Error(
      "Premium-Versand konnte nicht reserviert werden."
    );
  }

  let resendRequestStarted = false;

  try {
    const { data: current, error: currentError } =
      await supabase
        .from("premium_orders")
        .select("*")
        .eq("stripe_session_id", sessionId)
        .eq("delivery_status", "processing")
        .single();

    if (
      currentError ||
      !current ||
      current.payment_status !== "paid" ||
      current.payment_review_required !== false ||
      current.refunded_amount !== 0 ||
      current.activated_at ||
      current.activation_token_used_at ||
      !current.delivery_attempt_id
    ) {
      throw new Error(
        "Premium-Versanddaten konnten nicht geladen werden."
      );
    }

    let token: string;
    let expiresAt: string;

    if (
      current.activation_token_encrypted ||
      current.activation_token_hash ||
      current.activation_expires_at
    ) {
      if (
        !current.activation_token_encrypted ||
        !current.activation_token_hash ||
        !current.activation_expires_at
      ) {
        throw new Error(
          "Gespeicherte Aktivierungsdaten sind unvollständig."
        );
      }

      token = decryptActivationToken(
        current.activation_token_encrypted
      );

      expiresAt = current.activation_expires_at;

      if (
        !verifyActivationToken(
          token,
          current.activation_token_hash
        ) ||
        !Number.isFinite(Date.parse(expiresAt)) ||
        Date.parse(expiresAt) <= Date.now() ||
        current.activation_token_used_at
      ) {
        throw new Error(
          "Aktivierungstoken erfordert eine manuelle Prüfung."
        );
      }
    } else {
      token = createActivationToken();
      expiresAt = createActivationExpiry();

      const { data: saved, error: tokenError } =
        await supabase
          .from("premium_orders")
          .update({
            activation_token_hash:
              hashActivationToken(token),
            activation_token_encrypted:
              encryptActivationToken(token),
            activation_expires_at: expiresAt,
          })
          .eq("stripe_session_id", sessionId)
          .eq("delivery_status", "processing")
          .eq("payment_status", "paid")
          .eq("payment_review_required", false)
          .eq("refunded_amount", 0)
          .is("activated_at", null)
          .is("activation_token_used_at", null)
          .select("id");

      if (tokenError || saved?.length !== 1) {
        throw new Error(
          "Aktivierungsdaten konnten nicht gespeichert werden."
        );
      }
    }

    const activationUrl = new URL(
      "/premium-aktivieren",
      siteUrl
    );

    activationUrl.hash = new URLSearchParams({
      token,
    }).toString();

    const emailText = [
      "Vielen Dank für deinen Einkauf bei PraxisMaik!",
      "",
      "Deine Zahlung wurde erfolgreich bestätigt.",
      "",
      "DEINE KAUFBESTÄTIGUNG",
      "Produkt: PraxisMaik Azubi-Premium",
      "Kaufpreis: 39,00 EUR",
      "Zahlungsmodell: Einmalzahlung, kein Abonnement",
      "Zahlungsstatus: Bezahlt",
      "Bestellnummer: " + current.id,
      "",
      "DEIN PERSÖNLICHER PREMIUM-ZUGANG",
      "",
      "Über diesen Link kannst du deinen Kauf",
      "deinem persönlichen Benutzerkonto zuordnen:",
      "",
      activationUrl.toString(),
      "",
      "Falls du bereits ein Konto besitzt, kannst du",
      "dieses weiterhin verwenden.",
      "",
      "Der Aktivierungslink ist 7 Tage gültig.",
      "Dein bezahlter Premium-Anspruch bleibt bestehen.",
      "",
      "DEINE ERKLÄRUNG ZUR SOFORTIGEN BEREITSTELLUNG",
      "",
      current.withdrawal_consent_text,
      "",
      "Bei Fragen oder einem abgelaufenen Link",
      "erreichst du uns unter kontakt@praxismaik.de.",
      "",
      "Viel Erfolg in deiner Pflegeausbildung!",
      "",
      "Dein PraxisMaik-Team",
    ].join("\n");

    resendRequestStarted = true;

    const response = await fetch(
      "https://api.resend.com/emails",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${resendApiKey}`,
          "Content-Type": "application/json",
          "Idempotency-Key":
            current.delivery_attempt_id,
        },
        body: JSON.stringify({
          from:
            "PraxisMaik <kontakt@praxismaik.de>",
          to: [current.customer_email],
          subject:
            "Dein persönlicher PraxisMaik Premium-Zugang",
          text: emailText,
        }),
      }
    );

    if (!response.ok) {
      throw new Error(
        `Premium-E-Mail-Versand fehlgeschlagen (${response.status}).`
      );
    }

    const resendResult = await response.json();

    if (
      typeof resendResult.id !== "string" ||
      !resendResult.id
    ) {
      throw new Error(
        "Resend-Versandbestätigung fehlt."
      );
    }

    const { data: updated, error: sentError } =
      await supabase
        .from("premium_orders")
        .update({
          delivery_status: "sent",
          email_sent_at: new Date().toISOString(),
          resend_email_id: resendResult.id,
          email_error: null,
        })
        .eq("stripe_session_id", sessionId)
        .eq("delivery_status", "processing")
        .select("id");

    if (sentError || updated?.length !== 1) {
      throw new Error(
        "Premium-Versandstatus konnte nicht gespeichert werden."
      );
    }

  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "Unbekannter Premium-Versandfehler.";

    const { error: statusError } =
      await supabase
        .from("premium_orders")
        .update(
          resendRequestStarted
            ? {
                email_error:
                  ("VERSAND_MANUELL_PRUEFEN: " +
                    message).slice(0, 1000),
              }
            : {
                delivery_status: "failed",
                delivery_claimed_at: null,
                email_error: message.slice(0, 1000),
              }
        )
        .eq("stripe_session_id", sessionId)
        .eq("delivery_status", "processing");

    if (statusError) {
      console.error(
        "Premium-Versandstatus konnte nicht aktualisiert werden."
      );
    }

    throw error;
  }
}
