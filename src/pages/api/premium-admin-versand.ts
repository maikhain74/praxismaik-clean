import type { APIContext } from "astro";

import { timingSafeEqual } from "node:crypto";

import { createClient } from "@supabase/supabase-js";

import {
  verifyPremiumPayment,
} from "../../lib/premium-zahlungspruefung";

import {
  sendPremiumActivation,
} from "../../lib/premium-versand";

export const prerender = false;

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
  body: Record<string, unknown>,
  status: number
) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "private, no-store",
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex, nofollow",
    },
  });
}

function isAuthorized(request: Request): boolean {

  const expected =
    import.meta.env.PREMIUM_ADMIN_SECRET;

  const authorization =
    request.headers.get("authorization") || "";

  if (
    typeof expected !== "string" ||
    !/^[a-f0-9]{64}$/.test(expected) ||
    !authorization.startsWith("Bearer ")
  ) {
    return false;
  }

  const supplied = authorization.slice(7);

  if (!/^[a-f0-9]{64}$/.test(supplied)) {
    return false;
  }

  return timingSafeEqual(
    Buffer.from(expected, "hex"),
    Buffer.from(supplied, "hex")
  );
}

export async function POST({
  request,
}: APIContext) {

  if (!isAuthorized(request)) {
    return json({
      error: "Nicht autorisiert.",
    }, 401);
  }

  if (
    !(request.headers.get("content-type") || "")
      .startsWith("application/json")
  ) {
    return json({
      error: "Ungültiges Anfrageformat.",
    }, 415);
  }

  try {

    const rawBody = await request.text();

    if (rawBody.length > 1024) {
      return json({
        error: "Ungültige Anfrage.",
      }, 413);
    }

    let body;

    try {
      body = JSON.parse(rawBody);
    } catch {
      return json({
        error: "Ungültige Anfrage.",
      }, 400);
    }

    const orderId = body?.order_id;
    const action = body?.action;

    if (
      typeof orderId !== "string" ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(orderId) ||
      !["retry", "reissue"].includes(action)
    ) {
      return json({
        error: "Ungültige Bestell-ID oder Aktion.",
      }, 400);
    }

    const { data: order, error: orderError } =
      await supabase
        .from("premium_orders")
        .select("*")
        .eq("id", orderId)
        .maybeSingle();

    if (orderError) {
      throw new Error(
        "Bestellung konnte nicht geladen werden."
      );
    }

    if (!order) {
      return json({
        error: "Bestellung nicht gefunden.",
      }, 404);
    }

    if (
      order.payment_status !== "paid" ||
      order.activated_at ||
      order.activation_token_used_at ||
      order.withdrawal_consent !== true ||
      !order.withdrawal_consent_text
    ) {
      return json({
        error: "Bestellung ist nicht für einen Neuversand geeignet.",
      }, 409);
    }

    if (order.delivery_status === "processing") {
      return json({
        error: "Laufender oder ungeklärter Versand muss zuerst geprüft werden.",
      }, 409);
    }

    if (
      action === "retry" &&
      !["pending", "failed"].includes(
        order.delivery_status
      )
    ) {
      return json({
        error: "Versand kann nicht wiederholt werden.",
      }, 409);
    }

    if (
      action === "retry" &&
      order.email_sent_at
    ) {
      return json({
        error: "Für diese Bestellung wurde bereits eine E-Mail versendet.",
      }, 409);
    }

    if (
      action === "retry" &&
      order.activation_expires_at &&
      (
        !Number.isFinite(
          Date.parse(order.activation_expires_at)
        ) ||
        Date.parse(order.activation_expires_at)
          <= Date.now()
      )
    ) {
      return json({
        error: "Aktivierungslink muss neu ausgestellt werden.",
      }, 409);
    }

    if (
      action === "reissue" &&
      !["sent", "failed"].includes(
        order.delivery_status
      )
    ) {
      return json({
        error: "Neuausstellung momentan nicht möglich.",
      }, 409);
    }

    try {
      await verifyPremiumPayment(order);
    } catch {
      return json({
        error: "Stripe-Zahlung konnte nicht zweifelsfrei bestätigt werden. Manuelle Prüfung erforderlich.",
      }, 409);
    }

    if (action === "reissue") {

      const { data: prepared, error: prepareError } =
        await supabase.rpc(
          "prepare_premium_reissue",
          {
            p_order_id: order.id,
          }
        );

      if (prepareError || prepared !== true) {
        return json({
          error: "Neuausstellung konnte nicht reserviert werden.",
        }, 409);
      }
    }

    await sendPremiumActivation(
      order.stripe_session_id
    );

    const { data: result, error: resultError } =
      await supabase
        .from("premium_orders")
        .select(
          "delivery_status, email_sent_at"
        )
        .eq("id", order.id)
        .single();

    if (
      resultError ||
      result?.delivery_status !== "sent" ||
      !result.email_sent_at
    ) {
      throw new Error(
        "Versand konnte nicht bestätigt werden."
      );
    }

    return json({
      success: true,
      action,
      order_id: order.id,
      delivery_status: "sent",
      message: "E-Mail wurde von Resend angenommen.",
    }, 200);

  } catch {

    console.error(
      "Administrativer Premium-Versand fehlgeschlagen."
    );

    return json({
      error: "Versand konnte nicht abgeschlossen werden. Versandstatus vor einem weiteren Versuch prüfen.",
    }, 500);
  }
}
