import type { APIRoute } from "astro";
import { createClient } from "@supabase/supabase-js";
import { sendWiderrufEmail } from "../../lib/widerruf-versand";
import { checkWiderrufRateLimit } from "../../lib/widerruf-rate-limit";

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

const ERKLAERUNG =
  "Hiermit widerrufe ich den von mir abgeschlossenen Vertrag.";

function json(
  body: Record<string, unknown>,
  status: number
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export const POST: APIRoute = async (context) => {

  const { request } = context;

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

  if (
    request.headers.get("origin") !==
      "https://www.praxismaik.de"
  ) {
    return json({
      error: "Unzulaessige Anfrage.",
    }, 403);
  }

  const contentType =
    request.headers.get("content-type") || "";

  if (
    contentType.split(";")[0].trim().toLowerCase()
      !== "application/json"
  ) {
    return json({
      error: "Ungueltiges Anfrageformat.",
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

      if (size > 16000) {
        await reader.cancel();

        return json({
          error: "Die Anfrage ist zu gross.",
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
        error: "Ungueltige Anfragedaten.",
      }, 400);
    }

    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body)
    ) {
      return json({
        error: "Ungueltige Anfragedaten.",
      }, 400);
    }

    const name =
      typeof body.name === "string"
        ? body.name.trim()
        : "";

    const email =
      typeof body.email === "string"
        ? body.email.trim()
        : "";

    const vertragsangaben =
      typeof body.vertragsangaben === "string"
        ? body.vertragsangaben.trim()
        : "";

    const bestaetigt =
      body.bestaetigt === true;

    const uebermittlungId =
      typeof body.uebermittlung_id === "string"
        ? body.uebermittlung_id.trim().toLowerCase()
        : "";

    const uuidPattern =
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

    if (!uuidPattern.test(uebermittlungId)) {
      return json({
        error: "Ungültige Übermittlungskennung.",
      }, 400);
    }

    if (
      !name ||
      name.length > 200 ||
      !email ||
      email.length > 254 ||
      !vertragsangaben ||
      vertragsangaben.length > 2000 ||
      !bestaetigt
    ) {
      return json({
        error:
          "Bitte pruefe deine Angaben und bestaetige den Widerruf.",
      }, 400);
    }

    const emailPattern =
      /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

    if (!emailPattern.test(email)) {
      return json({
        error: "Bitte gib eine gültige E-Mail-Adresse ein.",
      }, 400);
    }

    const selectFields =
      "id, eingegangen_am, name, email, vertragsangaben, erklaerung";

    const {
      data: existing,
      error: lookupError,
    } = await supabase
      .from("widerruf_anfragen")
      .select(selectFields)
      .eq("uebermittlung_id", uebermittlungId)
      .maybeSingle();

    if (lookupError) {
      console.error(
        "Widerruf Datenbankfehler:",
        lookupError.code
      );

      return json({
        error:
          "Die Übermittlung konnte nicht überprüft werden. Bitte versuche es erneut oder nutze kontakt@praxismaik.de.",
      }, 503);
    }

    let saved = existing;
    let wiederholung = Boolean(existing);

    if (!saved) {

      let erlaubt = false;

      try {

        erlaubt = await checkWiderrufRateLimit(
          context.clientAddress
        );

      } catch {

        console.error(
          "Widerruf: Anfragebegrenzung nicht verfügbar."
        );

        return json({
          error:
            "Das Widerrufsformular ist vorübergehend technisch nicht verfügbar. Du kannst deinen Widerruf auch direkt per E-Mail an kontakt@praxismaik.de erklären.",
        }, 503);
      }

      if (!erlaubt) {

        const {
          data: concurrent,
          error: concurrentError,
        } = await supabase
          .from("widerruf_anfragen")
          .select(selectFields)
          .eq("uebermittlung_id", uebermittlungId)
          .maybeSingle();

        if (concurrentError) {
          return json({
            error:
              "Der Eingang konnte nicht überprüft werden. Bitte nutze bei Bedarf kontakt@praxismaik.de.",
          }, 503);
        }

        if (concurrent) {

          saved = concurrent;
          wiederholung = true;

        } else {

          return json({
            error:
              "Es wurden zu viele Anfragen übermittelt. Bitte versuche es später erneut. Du kannst deinen Widerruf jederzeit auch per E-Mail an kontakt@praxismaik.de erklären.",
          }, 429);
        }
      }

      if (!saved) {

        const {
          data: inserted,
          error: saveError,
        } = await supabase
          .from("widerruf_anfragen")
          .insert({
            uebermittlung_id: uebermittlungId,
            name,
            email,
            vertragsangaben,
            erklaerung: ERKLAERUNG,
          })
          .select(selectFields)
          .single();

        if (saveError?.code === "23505") {

          const {
            data: concurrent,
            error: concurrentError,
          } = await supabase
            .from("widerruf_anfragen")
            .select(selectFields)
            .eq("uebermittlung_id", uebermittlungId)
            .maybeSingle();

          if (concurrentError || !concurrent) {
            return json({
              error:
                "Die Übermittlung konnte nicht überprüft werden. Bitte versuche es erneut.",
            }, 503);
          }

          saved = concurrent;
          wiederholung = true;

        } else if (saveError || !inserted) {

          console.error(
            "Widerruf konnte nicht gespeichert werden."
          );

          return json({
            error:
              "Dein Widerruf konnte nicht gespeichert werden. Bitte versuche es erneut oder nutze kontakt@praxismaik.de.",
          }, 500);

        } else {

          saved = inserted;
        }
      }
    }

    if (!saved) {
      return json({
        error:
          "Der Eingang konnte nicht überprüft werden.",
      }, 500);
    }

    if (
      saved.name !== name ||
      saved.email !== email ||
      saved.vertragsangaben !== vertragsangaben ||
      saved.erklaerung !== ERKLAERUNG
    ) {
      return json({
        error:
          "Die Übermittlungskennung kann nicht erneut verwendet werden.",
      }, 409);
    }

    const results = await Promise.allSettled([
      sendWiderrufEmail(
        saved.id,
        "bestaetigung"
      ),
      sendWiderrufEmail(
        saved.id,
        "benachrichtigung"
      ),
    ]);

    if (results[0].status === "rejected") {
      console.error(
        "Widerruf: Kundenbestaetigung erfordert Pruefung.",
        saved.id
      );
    }

    if (results[1].status === "rejected") {
      console.error(
        "Widerruf: Interne Benachrichtigung erfordert Pruefung.",
        saved.id
      );
    }

    const {
      data: delivery,
      error: deliveryError,
    } = await supabase
      .from("widerruf_anfragen")
      .select(
        "bestaetigung_status, bestaetigung_versendet_am"
      )
      .eq("id", saved.id)
      .single();

    if (deliveryError) {
      console.error(
        "Widerruf: Versandstatus konnte nicht gelesen werden.",
        saved.id
      );
    }

    const bestaetigungVersendet =
      !deliveryError &&
      delivery?.bestaetigung_status === "sent" &&
      Boolean(delivery?.bestaetigung_versendet_am);

    return json({
      success: true,
      vorgangsnummer: saved.id,
      eingegangen_am: saved.eingegangen_am,
      erklaerung: saved.erklaerung,
      bestaetigung_versendet: bestaetigungVersendet,
      wiederholung,
    }, wiederholung ? 200 : 201);

  } catch {

    console.error(
      "Unerwarteter Fehler in der Widerrufs-API."
    );

    return json({
      error:
        "Die Anfrage konnte nicht verarbeitet werden. Bitte kontaktiere kontakt@praxismaik.de.",
    }, 500);
  }
};
