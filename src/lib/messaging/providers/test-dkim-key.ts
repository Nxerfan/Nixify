/**
 * Shared test-only DKIM private key (strict recheck item 23).
 *
 * DKIM configuration is now KEY-PARSE-VALIDATED at config-load time (a key
 * that cannot parse would otherwise be discovered only at first send), so
 * tests that enable DKIM must supply a REAL parseable PEM. This helper
 * generates (once per process, memoized) a small RSA key and exports it as
 * PKCS#1 PEM — exactly the shape DKIM_PRIVATE_KEY expects.
 *
 * Test-only by construction: no production code imports this file.
 */
import { generateKeyPairSync } from "crypto";

let cachedPem: string | null = null;

export function testDkimPrivateKeyPem(): string {
  if (cachedPem === null) {
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
    });
    cachedPem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
  }
  return cachedPem;
}
