import { describe, expect, test } from "bun:test";
import { isAuthorized } from "../src/mcp/auth";

describe("MCP Bearer authentication", () => {
  const token = "a".repeat(40);

  test("accepts the configured Bearer token", () => {
    expect(isAuthorized(`Bearer ${token}`, token)).toBe(true);
  });

  test("rejects a missing authorization header", () => {
    expect(isAuthorized(null, token)).toBe(false);
  });

  test("rejects a different token", () => {
    expect(isAuthorized(`Bearer ${"b".repeat(40)}`, token)).toBe(false);
  });

  test("rejects a non-Bearer authorization scheme", () => {
    expect(isAuthorized(`Basic ${token}`, token)).toBe(false);
  });
});
