import { createHmac } from "node:crypto";
import { isIP } from "node:net";
import { createClient } from "@supabase/supabase-js";

const MAX_ANFRAGEN = 10;
const FENSTER_SEKUNDEN = 3600;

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

export async function checkWiderrufRateLimit(
  clientAddress: string
): Promise<boolean> {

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
      "Widerrufsfunktion derzeit nicht verfügbar."
    );
  }

  const secret =
    import.meta.env.WIDERRUF_RATE_LIMIT_SECRET;

  if (
    typeof secret !== "string" ||
    !/^[0-9a-f]{64}$/i.test(secret)
  ) {
    throw new Error(
      "Rate-Limit-Sicherheitsschluessel fehlt oder ist ungueltig."
    );
  }

  const address =
    clientAddress.trim().toLowerCase();

  if (!isIP(address)) {
    throw new Error(
      "Client-Adresse konnte nicht bestimmt werden."
    );
  }

  const schluessel = createHmac(
    "sha256",
    Buffer.from(secret, "hex")
  )
    .update("widerruf:ip:v1:" + address)
    .digest("hex");

  const { data, error } = await supabase.rpc(
    "check_widerruf_rate_limit",
    {
      p_schluessel: schluessel,
      p_max_anfragen: MAX_ANFRAGEN,
      p_fenster_sekunden: FENSTER_SEKUNDEN,
    }
  );

  if (error || typeof data !== "boolean") {
    throw new Error(
      "Anfragebegrenzung konnte nicht geprueft werden."
    );
  }

  return data;
}
