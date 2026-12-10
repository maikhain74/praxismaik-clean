import { createClient } from "@supabase/supabase-js";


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

type Versandtyp = "bestaetigung" | "benachrichtigung";

export async function sendWiderrufEmail(
  id: string,
  typ: Versandtyp
): Promise<void> {

  if (
    !import.meta.env.PROD ||
    import.meta.env.WIDERRUF_ENABLED !== "true" ||
    import.meta.env.SITE_URL !==
      "https://www.praxismaik.de" ||
    !/^https:\/\/[a-z0-9]+\.supabase\.co\/?$/i.test(
      import.meta.env.PUBLIC_SUPABASE_URL || ""
    )
  ) {
    throw new Error(
      "Produktiver Widerrufsversand nicht freigegeben."
    );
  }

  if (
    typ !== "bestaetigung" &&
    typ !== "benachrichtigung"
  ) {
    throw new Error("Ungueltiger Versandtyp.");
  }

  const isConfirmation = typ === "bestaetigung";

  const fields = isConfirmation
    ? {
        status: "bestaetigung_status",
        reserved: "bestaetigung_reserviert_am",
        sent: "bestaetigung_versendet_am",
        attempt: "versandversuch_id",
        resend: "resend_email_id",
        error: "versandfehler",
      }
    : {
        status: "benachrichtigung_status",
        reserved: "benachrichtigung_reserviert_am",
        sent: "benachrichtigung_versendet_am",
        attempt: "benachrichtigung_versandversuch_id",
        resend: "benachrichtigung_resend_id",
        error: "benachrichtigung_versandfehler",
      };

  const { data: claimed, error: claimError } =
    await supabase.rpc("claim_widerruf_delivery", {
      p_id: id,
      p_typ: typ,
    });

  if (claimError) {
    throw new Error(
      "Widerrufsversand konnte nicht reserviert werden."
    );
  }

  if (claimed !== true) {
    return;
  }

  let requestStarted = false;
  let attemptId: string | null = null;

  try {

    const { data: current, error: loadError } =
      await supabase
        .from("widerruf_anfragen")
        .select("*")
        .eq("id", id)
        .eq(fields.status, "processing")
        .single();

    if (loadError || !current) {
      throw new Error(
        "Widerrufsdaten konnten nicht geladen werden."
      );
    }

    attemptId = current[fields.attempt];

    if (!attemptId) {
      throw new Error("Versandversuchs-ID fehlt.");
    }

    const eingang = new Intl.DateTimeFormat("de-DE", {
      dateStyle: "long",
      timeStyle: "long",
      timeZone: "Europe/Berlin",
    }).format(new Date(current.eingegangen_am));

    const details = [
      "Vorgangsnummer: " + current.id,
      "Eingangsdatum und Uhrzeit: " + eingang,
      "Name: " + current.name,
      "E-Mail-Adresse: " + current.email,
      "",
      "Vertragsangaben:",
      current.vertragsangaben,
      "",
      "Widerrufserklärung:",
      current.erklaerung,
    ];

    const emailText = isConfirmation
      ? [
          "Eingangsbestätigung deines Widerrufs",
          "",
          "Hiermit bestätigen wir den Eingang deiner Widerrufserklärung bei PraxisMaik.",
          "",
          ...details,
          "",
          "Bitte bewahre diese Bestätigung auf.",
          "",
          "Wir prüfen deinen Widerruf und informieren dich über die weitere Abwicklung.",
          "",
          "Kontakt: kontakt@praxismaik.de",
          "",
          "PraxisMaik",
        ].join("\n")
      : [
          "Neue Widerrufserklärung bei PraxisMaik",
          "",
          ...details,
          "",
          "Bitte den Vorgang zeitnah bearbeiten.",
          "Es wurde keine automatische Rückzahlung ausgelöst.",
        ].join("\n");

    const resendKey = import.meta.env.RESEND_API_KEY;

    if (
      typeof resendKey !== "string" ||
      !resendKey.startsWith("re_")
    ) {
      throw new Error("Versanddienst nicht konfiguriert.");
    }

    requestStarted = true;

    const response = await fetch(
      "https://api.resend.com/emails",
      {
        method: "POST",
        signal: AbortSignal.timeout(8000),
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${resendKey}`,
          "Idempotency-Key": attemptId,
        },
        body: JSON.stringify({
          from: "PraxisMaik <kontakt@praxismaik.de>",
          to: [
            isConfirmation
              ? current.email
              : "kontakt@praxismaik.de",
          ],
          subject: isConfirmation
            ? "Eingangsbestätigung deines Widerrufs"
            : "Neue Widerrufserklärung bei PraxisMaik",
          text: emailText,
        }),
      }
    );

    if (!response.ok) {
      throw new Error(
        "Widerrufsversand fehlgeschlagen: " +
          response.status
      );
    }

    const result = await response.json();

    if (
      typeof result.id !== "string" ||
      !result.id
    ) {
      throw new Error("Versandbestaetigung fehlt.");
    }

    const { data: updated, error: updateError } =
      await supabase
        .from("widerruf_anfragen")
        .update({
          [fields.status]: "sent",
          [fields.sent]: new Date().toISOString(),
          [fields.resend]: result.id,
          [fields.error]: null,
        })
        .eq("id", id)
        .eq(fields.status, "processing")
        .eq(fields.attempt, attemptId)
        .select("id");

    if (updateError || updated?.length !== 1) {
      throw new Error(
        "Versandstatus konnte nicht gespeichert werden."
      );
    }

  } catch (error) {

    const message = requestStarted
      ? "Annahme durch Versanddienst nicht sicher bestätigt."
      : "Versand konnte nicht vorbereitet werden.";

    const update = requestStarted
      ? {
          [fields.error]:
            ("VERSAND_MANUELL_PRUEFEN: " +
              message).slice(0, 1000),
        }
      : {
          [fields.status]: "failed",
          [fields.reserved]: null,
          [fields.error]: message.slice(0, 1000),
        };

    let query = supabase
      .from("widerruf_anfragen")
      .update(update)
      .eq("id", id)
      .eq(fields.status, "processing");

    if (attemptId) {
      query = query.eq(fields.attempt, attemptId);
    }

    const { error: statusError } = await query;

    if (statusError) {
      console.error(
        "Widerrufsversandstatus konnte nicht gespeichert werden."
      );
    }

    throw error;
  }
}
