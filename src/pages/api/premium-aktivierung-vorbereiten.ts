import type { APIContext } from "astro";

import { createClient } from "@supabase/supabase-js";

import {
  hashActivationToken,
} from "../../lib/premium-aktivierung-token";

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

export async function POST({
  request,
  cookies,
  url,
}: APIContext) {

  const cookieName = "praxismaik_premium_activation";

  if (
    request.headers.get("origin") !== url.origin
  ) {
    return json({
      error: "Unzulässige Anfrage.",
    }, 403);
  }

  const contentType =
    request.headers.get("content-type") || "";

  if (!contentType.startsWith("application/json")) {
    return json({
      error: "Ungültiges Anfrageformat.",
    }, 415);
  }

  try {
    const rawBody = await request.text();

    if (rawBody.length > 512) {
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

    const token = body?.token;

    if (
      typeof token !== "string" ||
      !/^[a-f0-9]{64}$/.test(token)
    ) {
      return json({
        error: "Der Aktivierungslink ist ungültig.",
      }, 400);
    }

    const tokenHash = hashActivationToken(token);

    const { data: order, error } = await supabase
      .from("premium_orders")
      .select(
        "payment_status, premium_type, amount_total, currency, withdrawal_consent, activation_expires_at, activation_token_used_at, activated_at"
      )
      .eq("activation_token_hash", tokenHash)
      .maybeSingle();

    if (error) {
      console.error(
        "Premium-Aktivierungsvorbereitung fehlgeschlagen."
      );

      return json({
        error: "Die Aktivierung ist momentan nicht möglich.",
      }, 503);
    }

    const expiresAt = Date.parse(
      order?.activation_expires_at || ""
    );

    if (
      !order ||
      order.payment_status !== "paid" ||
      order.premium_type !== "azubi" ||
      order.amount_total !== 3900 ||
      order.currency !== "eur" ||
      order.withdrawal_consent !== true ||
      order.activation_token_used_at ||
      order.activated_at ||
      !Number.isFinite(expiresAt) ||
      expiresAt <= Date.now()
    ) {
      return json({
        error:
          "Dieser Aktivierungslink ist ungültig, abgelaufen oder wurde bereits verwendet.",
      }, 400);
    }

    const remainingSeconds = Math.floor(
      (expiresAt - Date.now()) / 1000
    );

    if (remainingSeconds <= 0) {
      return json({
        error: "Der Aktivierungslink ist abgelaufen.",
      }, 400);
    }

    cookies.set(cookieName, token, {
      path: "/",
      httpOnly: true,
      secure: import.meta.env.PROD,
      sameSite: "lax",
      maxAge: Math.min(
        remainingSeconds,
        7 * 24 * 60 * 60
      ),
    });

    return json({
      success: true,
    }, 200);

  } catch {
    console.error(
      "Premium-Aktivierungsvorbereitung fehlgeschlagen."
    );

    return json({
      error: "Die Aktivierung ist momentan nicht möglich.",
    }, 500);
  }
}
