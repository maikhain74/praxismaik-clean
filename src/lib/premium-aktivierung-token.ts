import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

function encryptionKey(): Buffer {
  const value = import.meta.env.PREMIUM_ENCRYPTION_KEY;

  if (!value || !/^[a-f0-9]{64}$/i.test(value)) {
    throw new Error(
      "PREMIUM_ENCRYPTION_KEY fehlt oder ist ungültig."
    );
  }

  return Buffer.from(value, "hex");
}

export function createActivationToken(): string {
  return randomBytes(32).toString("hex");
}

export function hashActivationToken(
  token: string
): string {
  return createHash("sha256")
    .update(token, "utf8")
    .digest("hex");
}

export function encryptActivationToken(
  token: string
): string {
  if (!/^[a-f0-9]{64}$/.test(token)) {
    throw new Error("Ungültiger Aktivierungstoken.");
  }

  const iv = randomBytes(12);

  const cipher = createCipheriv(
    "aes-256-gcm",
    encryptionKey(),
    iv
  );

  const encrypted = Buffer.concat([
    cipher.update(token, "utf8"),
    cipher.final(),
  ]);

  return [
    iv.toString("hex"),
    cipher.getAuthTag().toString("hex"),
    encrypted.toString("hex"),
  ].join(":");
}

export function decryptActivationToken(
  value: string
): string {
  const parts = value.split(":");

  if (
    parts.length !== 3 ||
    !/^[a-f0-9]{24}$/i.test(parts[0]) ||
    !/^[a-f0-9]{32}$/i.test(parts[1]) ||
    !/^[a-f0-9]{128}$/i.test(parts[2])
  ) {
    throw new Error(
      "Gespeicherter Aktivierungstoken ist ungültig."
    );
  }

  const [iv, tag, encrypted] = parts;

  const decipher = createDecipheriv(
    "aes-256-gcm",
    encryptionKey(),
    Buffer.from(iv, "hex")
  );

  decipher.setAuthTag(Buffer.from(tag, "hex"));

  const token = Buffer.concat([
    decipher.update(Buffer.from(encrypted, "hex")),
    decipher.final(),
  ]).toString("utf8");

  if (!/^[a-f0-9]{64}$/.test(token)) {
    throw new Error("Entschlüsselter Token ist ungültig.");
  }

  return token;
}

export function verifyActivationToken(
  token: string,
  expectedHash: string
): boolean {
  if (
    !/^[a-f0-9]{64}$/.test(token) ||
    !/^[a-f0-9]{64}$/i.test(expectedHash)
  ) {
    return false;
  }

  const actual = Buffer.from(
    hashActivationToken(token),
    "hex"
  );

  const expected = Buffer.from(
    expectedHash,
    "hex"
  );

  return timingSafeEqual(actual, expected);
}

export function createActivationExpiry(): string {
  return new Date(
    Date.now() + 7 * 24 * 60 * 60 * 1000
  ).toISOString();
}
