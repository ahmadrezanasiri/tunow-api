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

const GEMINI_MODEL_URL =
  'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent';

const ALLOWED_IMAGE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
]);

const VIBE_PROMPT = `Analyze this image's visual mood, lighting, color palette, setting, and emotional atmosphere.
Curate a cohesive soundtrack of EXACTLY 5 real, well-known songs that match this scene's vibe.

Return ONLY valid JSON matching this exact schema (no markdown, no extra commentary):
{
  "vibeTitle": "A short, evocative 2-4 word playlist title for this scene",
  "moodTags": ["3 to 5 concise lowercase mood/genre tags"],
  "description": "1-2 vivid sentences capturing the scene's atmosphere and musical mood",
  "recommendations": [
    {
      "title": "Exact Song Title",
      "artist": "Primary Artist Name",
      "reason": "One crisp sentence explaining why this song fits the photo's vibe"
    }
  ]
}

Requirements:
- recommendations MUST contain exactly 5 distinct real songs.
- Choose real, recognizable tracks likely available on Apple Music / iTunes.`;

function stripMarkdownFences(rawText: string): string {
  let cleaned = rawText.trim();

  const fenceMatch = cleaned.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  } else {
    cleaned = cleaned
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
  }

  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    cleaned = cleaned.slice(firstBrace, lastBrace + 1);
  }

  return cleaned;
}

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

  if (typeof bodyUnknown.base64Image !== 'string') {
    return jsonResponse(
      { error: 'Missing required string field "base64Image".' },
      400
    );
  }

  const cleanedBase64 = stripDataUriPrefix(bodyUnknown.base64Image);
  if (!cleanedBase64) {
    return jsonResponse({ error: '"base64Image" cannot be empty.' }, 400);
  }

  if (Buffer.byteLength(cleanedBase64, 'utf8') > MAX_BASE64_LENGTH) {
    return jsonResponse(
      { error: 'Image payload exceeds the 6MB maximum limit.' },
      413
    );
  }

  const requestedMime =
    typeof bodyUnknown.mimeType === 'string'
      ? bodyUnknown.mimeType.trim().toLowerCase()
      : 'image/jpeg';
  const normalizedMimeType = ALLOWED_IMAGE_MIME_TYPES.has(requestedMime)
    ? requestedMime === 'image/jpg'
      ? 'image/jpeg'
      : requestedMime
    : 'image/jpeg';

  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    return jsonResponse(
      { error: 'Server configuration error: GEMINI_API_KEY is not configured.' },
      500
    );
  }

  const endpointUrl = assertHttpsUrl(GEMINI_MODEL_URL);
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);

  let upstreamResponse: Response;
  try {
    upstreamResponse = await fetch(endpointUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      signal: controller.signal,
      body: JSON.stringify({
        contents: [
          {
            parts: [
              { text: VIBE_PROMPT },
              {
                inline_data: {
                  mime_type: normalizedMimeType,
                  data: cleanedBase64,
                },
              },
            ],
          },
        ],
        generationConfig: {
          responseMimeType: 'application/json',
          temperature: 0.7,
        },
      }),
    });
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      return jsonResponse(
        { error: 'Upstream AI request timed out after 20s.' },
        504
      );
    }
    return jsonResponse(
      { error: 'Unable to reach upstream AI service.' },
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
        error: `Upstream AI returned an unreadable response (HTTP ${upstreamResponse.status}).`,
      },
      502
    );
  }

  if (!isRecord(upstreamJson)) {
    return jsonResponse(
      { error: 'Upstream AI returned an unexpected payload format.' },
      502
    );
  }

  const errorObj = isRecord(upstreamJson.error) ? upstreamJson.error : null;
  if (!upstreamResponse.ok || errorObj) {
    const rawMsg =
      typeof errorObj?.message === 'string' && errorObj.message.trim()
        ? errorObj.message
        : `Upstream AI request failed (HTTP ${upstreamResponse.status}).`;
    const statusCode =
      upstreamResponse.status >= 400 && upstreamResponse.status < 500
        ? upstreamResponse.status
        : 502;
    return jsonResponse(
      { error: sanitizeErrorMessage(rawMsg, [apiKey]) },
      statusCode
    );
  }

  const candidates = Array.isArray(upstreamJson.candidates)
    ? upstreamJson.candidates
    : [];
  const firstCandidate = isRecord(candidates[0]) ? candidates[0] : null;
  const contentObj =
    firstCandidate && isRecord(firstCandidate.content)
      ? firstCandidate.content
      : null;
  const parts =
    contentObj && Array.isArray(contentObj.parts) ? contentObj.parts : [];

  const rawText = parts
    .map((part) =>
      isRecord(part) && typeof part.text === 'string' ? part.text : ''
    )
    .join('')
    .trim();

  if (!rawText) {
    const finishReason =
      firstCandidate && typeof firstCandidate.finishReason === 'string'
        ? firstCandidate.finishReason
        : null;
    return jsonResponse(
      {
        error:
          finishReason && finishReason !== 'STOP'
            ? `Image could not be analyzed (${finishReason}).`
            : 'Upstream AI returned an empty response.',
      },
      502
    );
  }

  let parsedVibe: unknown;
  try {
    parsedVibe = JSON.parse(stripMarkdownFences(rawText));
  } catch {
    return jsonResponse(
      { error: 'Failed to parse AI vibe recommendations JSON.' },
      502
    );
  }

  if (!isRecord(parsedVibe)) {
    return jsonResponse(
      { error: 'AI vibe response had an invalid structure.' },
      502
    );
  }

  const vibeTitle =
    typeof parsedVibe.vibeTitle === 'string' && parsedVibe.vibeTitle.trim()
      ? parsedVibe.vibeTitle.trim()
      : 'Curated Vibe';

  const moodTags = Array.isArray(parsedVibe.moodTags)
    ? parsedVibe.moodTags
        .filter((tag): tag is string => typeof tag === 'string')
        .map((tag) => tag.trim())
        .filter(Boolean)
        .slice(0, 6)
    : [];

  const description =
    typeof parsedVibe.description === 'string' && parsedVibe.description.trim()
      ? parsedVibe.description.trim()
      : 'A custom soundtrack matched to the lighting and atmosphere of your photo.';

  const rawRecommendations = Array.isArray(parsedVibe.recommendations)
    ? parsedVibe.recommendations
    : [];

  const recommendations = rawRecommendations
    .filter(
      (item): item is Record<string, unknown> =>
        isRecord(item) &&
        typeof item.title === 'string' &&
        item.title.trim().length > 0 &&
        typeof item.artist === 'string' &&
        item.artist.trim().length > 0
    )
    .slice(0, 5)
    .map((item) => ({
      title: (item.title as string).trim(),
      artist: (item.artist as string).trim(),
      reason:
        typeof item.reason === 'string' && item.reason.trim()
          ? item.reason.trim()
          : 'Fits the mood and atmosphere of this scene.',
    }));

  if (recommendations.length === 0) {
    return jsonResponse(
      { error: 'No song recommendations were generated for this image.' },
      502
    );
  }

  return jsonResponse({
    vibeTitle,
    moodTags,
    description,
    recommendations,
  });
}
