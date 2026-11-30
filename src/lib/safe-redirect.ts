const INTERNAL_ORIGIN = "https://www.praxismaik.de";

export function getSafeRedirect(
  value: string | null | undefined
): string {

  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 2048
  ) {
    return "/";
  }

  if (
    !value.startsWith("/") ||
    value.startsWith("//") ||
    /[\\\u0000-\u0020\u007f]/.test(value)
  ) {
    return "/";
  }

  try {
    const decoded = decodeURIComponent(value);

    if (
      decoded.startsWith("//") ||
      /[\\\u0000-\u001f\u007f]/.test(decoded)
    ) {
      return "/";
    }

    const target = new URL(
      value,
      INTERNAL_ORIGIN
    );

    if (
      target.origin !== INTERNAL_ORIGIN ||
      target.username ||
      target.password ||
      target.pathname.startsWith("//")
    ) {
      return "/";
    }

    return (
      target.pathname +
      target.search +
      target.hash
    );

  } catch {
    return "/";
  }
}
