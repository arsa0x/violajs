import { timingSafeEqual } from "node:crypto";

/**
 * Validate an HTTP Bearer token without leaking a byte-by-byte comparison.
 */
export function isAuthorized(
  authorization: string | null,
  expectedToken: string,
): boolean {
  if (!authorization) return false;

  const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
  if (!match?.[1]) return false;

  const provided = Buffer.from(match[1], "utf8");
  const expected = Buffer.from(expectedToken, "utf8");

  return (
    provided.length === expected.length &&
    timingSafeEqual(provided, expected)
  );
}
