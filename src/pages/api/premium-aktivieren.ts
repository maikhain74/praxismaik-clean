export const prerender = false;

import { createClient } from "@supabase/supabase-js";

import {
  verifyPremiumPayment,
} from "../../lib/premium-zahlungspruefung";


import {
  hashActivationToken,
} from "../../lib/premium-aktivierung-token";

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

function json(
  data: Record<string, unknown>,
  status = 200
) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "private, no-store",
    },
  });
}

export async function POST({
  request,
  cookies,
}: import("astro").APIContext) {
  try {
    const authorization =
      request.headers.get("authorization");

    if (!authorization?.startsWith("Bearer ")) {
      return json(
        {
          error:
            "Bitte melde dich zuerst bei PraxisMaik an.",
        },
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

    if (!user.email_confirmed_at) {
      return json(
        {
          error:
            "Bitte bestätige zuerst deine E-Mail-Adresse.",
        },
        403
      );
    }

    const token = cookies.get(
      "praxismaik_premium_activation"
    )?.value;

    if (
      typeof token !== "string" ||
      !/^[a-f0-9]{64}$/.test(token)
    ) {
      return json(
        {
          error:
            "Der Aktivierungslink ist ungültig.",
        },
        400
      );
    }

    const tokenHash =
      hashActivationToken(token);

    const { data: order, error: orderError } =
      await supabase
        .from("premium_orders")
        .select("*")
        .eq("activation_token_hash", tokenHash)
        .maybeSingle();

    if (orderError) {
      return json(
        {
          error:
            "Deine Bestellung konnte momentan nicht geprüft werden.",
        },
        500
      );
    }

    if (
      !order ||
      order.customer_email.trim().toLowerCase() !==
        user.email.trim().toLowerCase() ||
      order.payment_status !== "paid" ||
      order.payment_review_required !== false ||
      order.withdrawal_consent !== true ||
      !order.withdrawal_consent_text ||
      order.activated_at ||
      order.activation_token_used_at ||
      (order.user_id && order.user_id !== user.id) ||
      !order.activation_expires_at ||
      !Number.isFinite(
        Date.parse(order.activation_expires_at)
      ) ||
      Date.parse(order.activation_expires_at) <= Date.now()
    ) {
      return json(
        {
          error:
            "Die Aktivierung ist momentan nicht möglich. Bitte prüfe deine Kauf-E-Mail-Adresse und die Gültigkeit des Aktivierungslinks oder kontaktiere uns.",
        },
        409
      );
    }

    try {

      await verifyPremiumPayment(order);

    } catch {

      console.error(
        "Premium-Aktivierung: Zahlungspruefung nicht erfolgreich."
      );

      return json(
        {
          error:
            "Deine Zahlung konnte momentan nicht bestätigt werden. Bitte versuche es erneut oder kontaktiere uns. Eine erneute Zahlung ist nicht erforderlich.",
        },
        409
      );
    }


    const {
      data: activated,
      error: activationError,
    } = await supabase.rpc(
      "activate_premium_order",
      {
        p_token_hash: tokenHash,
        p_user_id: user.id,
      }
    );

    if (activationError) {
      console.error(
        "Premium-Aktivierung fehlgeschlagen:",
        activationError.code
      );

      return json(
        {
          error:
            "Dein Zugang konnte momentan nicht aktiviert werden. Bitte versuche es erneut oder kontaktiere uns.",
        },
        500
      );
    }

    if (activated !== true) {
      return json(
        {
          error:
            "Die Aktivierung war nicht möglich. Bitte prüfe, ob du mit deiner Kauf-E-Mail-Adresse angemeldet bist und dein Aktivierungslink noch gültig ist. Falls du deinen Zugang bereits aktiviert hast, kannst du Premium direkt nutzen.",
        },
        409
      );
    }

    cookies.delete(
      "praxismaik_premium_activation",
      { path: "/" }
    );

    return json({
      success: true,
      message:
        "Dein PraxisMaik Premium-Zugang wurde erfolgreich freigeschaltet.",
    });

  } catch {
    console.error(
      "Unerwarteter Fehler bei der Premium-Aktivierung."
    );

    return json(
      {
        error:
          "Die Aktivierung konnte nicht abgeschlossen werden.",
      },
      500
    );
  }
}
