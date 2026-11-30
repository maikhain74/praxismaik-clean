import type { APIRoute } from "astro";
import { createClient } from "@supabase/supabase-js";
import { createSupabaseServerClient } from "../../lib/supabase-server";

export const prerender = false;

const BUCKET = "premium-lernkarten";

const responseHeaders = {
  "Cache-Control": "private, no-store",
  "Vary": "Cookie",
  "X-Content-Type-Options": "nosniff",
  "Cross-Origin-Resource-Policy": "same-origin",
  "X-Robots-Tag": "noindex, nofollow",
};

function errorResponse(message: string, status: number) {
  return new Response(message, {
    status,
    headers: {
      ...responseHeaders,
      "Content-Type": "text/plain; charset=utf-8",
    },
  });
}

export const GET: APIRoute = async ({ url, cookies }) => {
  const filename = url.searchParams.get("datei");

  if (
    !filename ||
    filename.length > 150 ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*[.]webp$/.test(filename)
  ) {
    return errorResponse("Ungueltiger Dateiname.", 400);
  }

  try {
    const supabase = createSupabaseServerClient(cookies);

    const {
      data: { user },
      error: userError,
    } = await supabase.auth.getUser();

    if (userError || !user) {
      return errorResponse("Anmeldung erforderlich.", 401);
    }

    const {
      data: profile,
      error: profileError,
    } = await supabase
      .from("profiles")
      .select("premium, premium_azubi")
      .eq("id", user.id)
      .maybeSingle();

    if (profileError) {
      return errorResponse(
        "Berechtigung derzeit nicht pruefbar.",
        503
      );
    }

    if (
      !profile ||
      (
        profile.premium !== true &&
        profile.premium_azubi !== true
      )
    ) {
      return errorResponse(
        "Azubi-Premiumzugang erforderlich.",
        403
      );
    }

    const supabaseUrl = import.meta.env.PUBLIC_SUPABASE_URL;
    const serviceKey = import.meta.env.SUPABASE_SERVICE_ROLE_KEY;

    if (!supabaseUrl || !serviceKey) {
      return errorResponse(
        "Bildspeicher derzeit nicht verfuegbar.",
        503
      );
    }

    const storageClient = createClient(
      supabaseUrl,
      serviceKey,
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
        },
      }
    );

    const { data: image, error: storageError } =
      await storageClient.storage
        .from(BUCKET)
        .download(filename);

    if (storageError || !image) {
      return errorResponse(
        "Lernkarte derzeit nicht verfuegbar.",
        503
      );
    }

    return new Response(image, {
      status: 200,
      headers: {
        ...responseHeaders,
        "Content-Type": "image/webp",
        "Content-Disposition":
          `inline; filename="${filename}"`,
      },
    });

  } catch {
    return errorResponse(
      "Lernkarte derzeit nicht verfuegbar.",
      503
    );
  }
};
