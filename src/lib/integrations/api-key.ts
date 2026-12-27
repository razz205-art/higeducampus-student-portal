import { createHash, timingSafeEqual } from "crypto";
import type { NextRequest } from "next/server";

/**
 * Server-to-server authentication for the integrations API
 * (src/app/api/integrations/*). Callers send
 * `Authorization: Bearer <LMS_INTEGRATION_KEY>`.
 *
 * The key lives only in the LMS_INTEGRATION_KEY environment variable on
 * Vercel — never in code. If it is unset, or shorter than 32 characters,
 * the API stays closed (503) rather than accepting anything.
 *
 * Both sides are hashed before comparing, so the comparison is
 * constant-time regardless of the submitted key's length.
 */
export type IntegrationAuthResult = { ok: true } | { ok: false; status: 401 | 503; error: string };

const MIN_KEY_LENGTH = 32;

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

export function verifyIntegrationKey(req: NextRequest): IntegrationAuthResult {
  const expected = process.env.LMS_INTEGRATION_KEY;
  if (!expected || expected.length < MIN_KEY_LENGTH) {
    return { ok: false, status: 503, error: "Integration API is not configured." };
  }

  const header = req.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) {
    return { ok: false, status: 401, error: "Unauthorized." };
  }

  const provided = match[1]!.trim();
  if (!timingSafeEqual(sha256(provided), sha256(expected))) {
    return { ok: false, status: 401, error: "Unauthorized." };
  }
  return { ok: true };
}
