const encoder = new TextEncoder();

function key(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

/** Signs a purpose and an id, so a webhook token cannot be used as an input link or the other way round. */
export async function sign(secret: string, purpose: "webhook" | "input", id: string): Promise<string> {
  const mac = await crypto.subtle.sign("HMAC", await key(secret), encoder.encode(`${purpose}:${id}`));
  return Buffer.from(mac).toString("base64url");
}

export async function verify(secret: string, purpose: "webhook" | "input", id: string, token: string | undefined): Promise<boolean> {
  if (!token) return false;
  return crypto.subtle.verify("HMAC", await key(secret), Buffer.from(token, "base64url"), encoder.encode(`${purpose}:${id}`));
}
