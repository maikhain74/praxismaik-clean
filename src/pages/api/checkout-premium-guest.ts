export const prerender = false;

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

const CONSENT_TEXT =
  "Ich stimme ausdrücklich zu, dass vor Ablauf der Widerrufsfrist mit der Bereitstellung der digitalen Premium-Inhalte begonnen wird. Ich bestätige meine Kenntnis davon, dass ich dadurch mit Beginn der Vertragserfüllung mein Widerrufsrecht verliere.";

function json(
  data: Record<string, unknown>,
  status = 200
) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}

export async function POST({
  request,
}: {
  request: Request;
}) {
  if (
    import.meta.env.PREMIUM_GUEST_CHECKOUT_ENABLED !== "true"
  ) {
    return json(
      {
        error: "Dieser Kaufweg ist noch nicht verfügbar.",
      },
      503
    );
  }

  try {
    let body;

    try {
      body = await request.json();
    } catch {
      return json(
        { error: "Ungültige Anfrage." },
        400
      );
    }

    if (
      body?.withdrawal_consent !== true ||
      body?.withdrawal_consent_version !== CONSENT_VERSION
    ) {
      return json(
        {
          error:
            "Bitte bestätige die Zustimmung zur sofortigen Bereitstellung der digitalen Inhalte.",
        },
        400
      );
    }

    const consentAt = new Date().toISOString();

    const authorization =
      request.headers.get("authorization");

    let userId: string | undefined;
    let accountEmail: string | undefined;

    if (authorization) {
      if (!authorization.startsWith("Bearer ")) {
        return json(
          { error: "Ungültige Anmeldung." },
          401
        );
      }

      const accessToken = authorization.slice(7);

      const {
        data: { user },
        error: userError,
      } = await supabase.auth.getUser(accessToken);

      if (userError || !user || !user.email) {
        return json(
          {
            error:
              "Deine Anmeldung konnte nicht bestätigt werden.",
          },
          401
        );
      }

      const {
        data: profile,
        error: profileError,
      } = await supabase
        .from("profiles")
        .select("id, premium, premium_azubi")
        .eq("id", user.id)
        .single();

      if (profileError || !profile) {
        return json(
          {
            error:
              "Dein PraxisMaik-Konto konnte nicht gefunden werden.",
          },
          400
        );
      }

      if (
        profile.premium === true ||
        profile.premium_azubi === true
      ) {
        return json(
          {
            error:
              "Dein Azubi-Premiumzugang ist bereits aktiv.",
          },
          409
        );
      }

      userId = user.id;
      accountEmail = user.email;
    }

    const priceId = import.meta.env.STRIPE_PRICE_ID;
    const siteUrl = import.meta.env.SITE_URL;

    if (!priceId || !siteUrl) {
      throw new Error(
        "Premium-Checkout-Konfiguration fehlt."
      );
    }

    const metadata: Record<string, string> = {
      premium_type: "azubi",
      checkout_flow: "premium_guest_v1",
      withdrawal_consent: "true",
      withdrawal_consent_at: consentAt,
      withdrawal_consent_version: CONSENT_VERSION,
      withdrawal_consent_text: CONSENT_TEXT,
    };

    if (userId && accountEmail) {
      metadata.user_id = userId;
      metadata.account_email = accountEmail;
    }

    const session = await stripe.checkout.sessions.create({
      mode: "payment",

      ...(accountEmail
        ? { customer_email: accountEmail }
        : {}),

      line_items: [
        {
          price: priceId,
          quantity: 1,
        },
      ],

      metadata,

      success_url:
        `${siteUrl}/premium-kauf-erfolg?session_id={CHECKOUT_SESSION_ID}`,

      cancel_url:
        `${siteUrl}/premium-interesse`,
    });

    if (!session.url) {
      throw new Error("Stripe Checkout URL fehlt.");
    }

    return json({
      url: session.url,
    });

  } catch (error) {
    console.error(
      "Premium-Gastcheckout konnte nicht erstellt werden:",
      error
    );

    return json(
      {
        error:
          "Der Bezahlvorgang konnte nicht gestartet werden. Bitte versuche es erneut.",
      },
      500
    );
  }
}
