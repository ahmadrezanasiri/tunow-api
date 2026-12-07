import {
  assertHttpsUrl,
  isRecord,
  jsonResponse,
  MAX_BASE64_LENGTH,
  optionsResponse,
  sanitizeErrorMessage,
  stripDataUriPrefix,
  UPSTREAM_TIMEOUT_MS,
  verifyClientSecret,
  verifyContentLength,
} from '@/lib/security';

export const runtime = 'nodejs';

const AUDD_ENDPOINT = 'https://api.audd.io/';

export async function OPTIONS() {
  return optionsResponse();
}

export async function POST(request: Request) {
  const authError = verifyClientSecret(request);
  if (authError) return authError;

  const lengthError = verifyContentLength(request);
  if (lengthError) return lengthError;

  let bodyUnknown: unknown;
  try {
    bodyUnknown = await request.json();
  } catch {
    return jsonResponse({ error: 'Invalid JSON request body.' }, 400);
  }

  if (!isRecord(bodyUnknown)) {
    return jsonResponse({ error: 'Request body must be a JSON object.' }, 400);
  }

  if (typeof bodyUnknown.audioBase64 !== 'string') {
    return jsonResponse(
      { error: 'Missing required string field "audioBase64".' },
      400
    );
  }

  const cleanedAudio = stripDataUriPrefix(bodyUnknown.audioBase64);
  if (!cleanedAudio) {
    return jsonResponse({ error: '"audioBase64" cannot be empty.' }, 400);
  }

  if (Buffer.byteLength(cleanedAudio, 'utf8') > MAX_BASE64_LENGTH) {
    return jsonResponse(
      { error: 'Audio payload exceeds the 6MB maximum limit.' },
      413
    );
  }

  const apiToken = process.env.AUDD_API_TOKEN?.trim() || 'test';
  const formBody = new URLSearchParams();
  formBody.append('api_token', apiToken);
  formBody.append('audio', cleanedAudio);
  formBody.append('return', 'apple_music,spotify');

  const endpointUrl = assertHttpsUrl(AUDD_ENDPOINT);
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);

  let upstreamResponse: Response;
  try {
    upstreamResponse = await fetch(endpointUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: formBody.toString(),
      signal: controller.signal,
    });
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      return jsonResponse(
        { error: 'Upstream recognition request timed out after 20s.' },
        504
      );
    }
    return jsonResponse(
      { error: 'Unable to reach upstream recognition service.' },
      502
    );
  } finally {
    clearTimeout(timeoutId);
  }

  let upstreamJson: unknown;
  try {
    upstreamJson = await upstreamResponse.json();
  } catch {
    return jsonResponse(
      {
        error: `Upstream recognition service returned an unreadable response (HTTP ${upstreamResponse.status}).`,
      },
      502
    );
  }

  if (!isRecord(upstreamJson)) {
    return jsonResponse(
      { error: 'Upstream recognition service returned an unexpected format.' },
      502
    );
  }

  // Redact any secret echo if AudD returned an error payload
  if (isRecord(upstreamJson.error)) {
    const safeError: Record<string, unknown> = { ...upstreamJson.error };
    if (typeof safeError.error_message === 'string') {
      safeError.error_message = sanitizeErrorMessage(safeError.error_message, [
        apiToken,
      ]);
    }
    const sanitizedPayload = {
      ...upstreamJson,
      error: safeError,
    };
    const statusCode = upstreamResponse.ok
      ? 200
      : upstreamResponse.status >= 400 && upstreamResponse.status < 500
        ? upstreamResponse.status
        : 502;
    return jsonResponse(sanitizedPayload, statusCode);
  }

  if (!upstreamResponse.ok) {
    return jsonResponse(
      {
        error: `Upstream recognition service failed (HTTP ${upstreamResponse.status}).`,
      },
      502
    );
  }

  return jsonResponse(upstreamJson, 200);
}
