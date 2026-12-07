import { createHash, timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';

export const MAX_BASE64_LENGTH = 6 * 1024 * 1024; // 6 MB
export const MAX_RAW_REQUEST_BYTES = 7 * 1024 * 1024; // 7 MB (allows JSON overhead)
export const UPSTREAM_TIMEOUT_MS = 20_000; // 20 seconds

export const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, x-tunow-client',
};

export function jsonResponse(
  body: unknown,
  status = 200
): NextResponse {
  return NextResponse.json(body, {
    status,
    headers: {
      ...CORS_HEADERS,
      'Cache-Control': 'no-store',
    },
  });
}

export function optionsResponse(): NextResponse {
  return new NextResponse(null, {
    status: 204,
    headers: CORS_HEADERS,
  });
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function assertHttpsUrl(url: string): string {
  const trimmed = url.trim();
  if (!/^https:\/\/[^\s]+$/i.test(trimmed)) {
    throw new Error('Blocked non-HTTPS upstream request.');
  }
  return trimmed;
}

export function sanitizeErrorMessage(
  rawMessage: string,
  secretsToRedact: Array<string | null | undefined> = []
): string {
  let safe = rawMessage;

  for (const secret of secretsToRedact) {
    const trimmed = secret?.trim();
    if (trimmed && trimmed.length >= 6) {
      safe = safe.split(trimmed).join('[REDACTED]');
      safe = safe.split(encodeURIComponent(trimmed)).join('[REDACTED]');
    }
  }

  safe = safe.replace(
    /([?&](?:key|api_key|api_token|token|access_token)=)[^&\s]+/gi,
    '$1[REDACTED]'
  );
  safe = safe.replace(/\bAIza[0-9A-Za-z\-_]{20,}\b/g, '[REDACTED]');
  safe = safe.replace(/\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]');
  safe = safe.replace(/https?:\/\/[^\s"'<>]+/gi, '[URL]');

  return safe.trim();
}

function constantTimeEquals(a: string, b: string): boolean {
  const hashA = createHash('sha256').update(a).digest();
  const hashB = createHash('sha256').update(b).digest();
  return timingSafeEqual(hashA, hashB);
}

/**
 * Verifies the shared `x-tunow-client` header whenever `TUNOW_CLIENT_SECRET`
 * is configured on the server. Returns a 401 response on failure, or `null` if valid.
 */
export function verifyClientSecret(request: Request): NextResponse | null {
  const expectedSecret = process.env.TUNOW_CLIENT_SECRET?.trim();
  if (!expectedSecret) {
    return null;
  }

  const providedSecret = request.headers.get('x-tunow-client')?.trim() ?? '';
  if (!providedSecret || !constantTimeEquals(providedSecret, expectedSecret)) {
    return jsonResponse({ error: 'Unauthorized client.' }, 401);
  }

  return null;
}

/**
 * Checks the Content-Length header early to reject blatantly oversized payloads
 * before buffering JSON in memory.
 */
export function verifyContentLength(request: Request): NextResponse | null {
  const rawLength = request.headers.get('content-length');
  if (!rawLength) return null;

  const contentLength = Number(rawLength);
  if (Number.isFinite(contentLength) && contentLength > MAX_RAW_REQUEST_BYTES) {
    return jsonResponse(
      { error: 'Payload too large. Maximum allowed size is 6MB.' },
      413
    );
  }

  return null;
}

export function stripDataUriPrefix(raw: string): string {
  return raw.replace(/^data:[^;]+;base64,/i, '').trim();
}
