import type { APIRoute } from "astro";
import { timingSafeEqual } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { sendWiderrufEmail } from "../../lib/widerruf-versand";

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
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "private, no-store",
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex, nofollow",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function isAuthorized(request: Request): boolean {

  const expected =
    import.meta.env.WIDERRUF_ADMIN_SECRET;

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

export const POST: APIRoute = async ({ request }) => {

  if (
    !import.meta.env.PROD ||
    import.meta.env.WIDERRUF_ENABLED !== "true" ||
    import.meta.env.SITE_URL !==
      "https://www.praxismaik.de" ||
    !/^https:\/\/[a-z0-9]+\.supabase\.co\/?$/i.test(
      import.meta.env.PUBLIC_SUPABASE_URL || ""
    )
  ) {
    return json({
      error: "Widerrufsfunktion derzeit nicht verfügbar.",
    }, 503);
  }

  if (!isAuthorized(request)) {
    return json({
      error: "Nicht autorisiert.",
    }, 401);
  }

  const contentType =
    request.headers.get("content-type") || "";

  if (
    contentType.split(";")[0].trim().toLowerCase()
      !== "application/json"
  ) {
    return json({
      error: "Ungültiges Anfrageformat.",
    }, 415);
  }

  try {

    const reader = request.body?.getReader();

    if (!reader) {
      return json({
        error: "Keine Anfragedaten vorhanden.",
      }, 400);
    }

    const decoder = new TextDecoder();

    let raw = "";
    let size = 0;

    while (true) {

      const { done, value } = await reader.read();

      if (done) break;

      size += value.byteLength;

      if (size > 2048) {

        await reader.cancel();

        return json({
          error: "Anfrage zu groß.",
        }, 413);
      }

      raw += decoder.decode(value, {
        stream: true,
      });
    }

    raw += decoder.decode();

    let body;

    try {
      body = JSON.parse(raw);
    } catch {
      return json({
        error: "Ungültige Anfrage.",
      }, 400);
    }

    const id = body?.widerruf_id;
    const typ = body?.typ;
    const action = body?.action;

    if (
      typeof id !== "string" ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id) ||
      (
        typ !== "bestaetigung" &&
        typ !== "benachrichtigung"
      ) ||
      action !== "retry"
    ) {
      return json({
        error: "Ungültige Vorgangs-ID, Versandart oder Aktion.",
      }, 400);
    }

    const statusField =
      typ === "bestaetigung"
        ? "bestaetigung_status"
        : "benachrichtigung_status";

    const sentField =
      typ === "bestaetigung"
        ? "bestaetigung_versendet_am"
        : "benachrichtigung_versendet_am";

    const selectFields =
      "id, bestaetigung_status, bestaetigung_versendet_am, benachrichtigung_status, benachrichtigung_versendet_am";

    const {
      data: current,
      error: lookupError,
    } = await supabase
      .from("widerruf_anfragen")
      .select(selectFields)
      .eq("id", id)
      .maybeSingle();

    if (lookupError) {
      throw new Error(
        "Widerruf konnte nicht geladen werden."
      );
    }

    if (!current) {
      return json({
        error: "Widerruf nicht gefunden.",
      }, 404);
    }

    if (current[statusField] === "processing") {
      return json({
        error: "Laufender oder ungeklärter Versand muss zuerst manuell geprüft werden.",
      }, 409);
    }

    if (
      current[statusField] === "sent" ||
      current[sentField]
    ) {
      return json({
        error: "Diese E-Mail wurde bereits als versendet erfasst.",
      }, 409);
    }

    if (
      !["pending", "failed"].includes(
        current[statusField]
      )
    ) {
      return json({
        error: "Versand kann nicht wiederholt werden.",
      }, 409);
    }

    await sendWiderrufEmail(id, typ);

    const {
      data: result,
      error: resultError,
    } = await supabase
      .from("widerruf_anfragen")
      .select(selectFields)
      .eq("id", id)
      .single();

    if (
      resultError ||
      !result ||
      result[statusField] !== "sent" ||
      !result[sentField]
    ) {
      return json({
        error: "Versand konnte nicht bestätigt werden. Bitte prüfe den gespeicherten Versandstatus.",
      }, 409);
    }

    return json({
      success: true,
      widerruf_id: id,
      typ,
      action,
      delivery_status: "sent",
      message: "E-Mail wurde vom Versanddienst angenommen.",
    }, 200);

  } catch {

    console.error(
      "Administrativer Widerrufsversand fehlgeschlagen."
    );

    return json({
      error: "Versand konnte nicht abgeschlossen werden. Bitte prüfe den Versandstatus vor einem weiteren Versuch.",
    }, 500);
  }
};
