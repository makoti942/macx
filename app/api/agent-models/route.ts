import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_BODY_BYTES = 4_000;
const MAX_MODELS = 500;
/** Verified Groq chat model: fast, JSON-mode capable, available on developer plans. */
const RECOMMENDED_GROQ_MODEL = 'openai/gpt-oss-20b';

function errorJson(message: string, status: number) {
  return NextResponse.json({ error: message }, { status, headers: { 'Cache-Control': 'no-store' } });
}

function sameOrigin(request: Request) {
  const origin = request.headers.get('origin');
  const host = request.headers.get('x-forwarded-host')?.split(',')[0].trim() || request.headers.get('host') || new URL(request.url).host;
  try { return Boolean(origin && new URL(origin).host === host); } catch { return false; }
}

function safeName(value: unknown, fallback: string) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 160) : fallback;
}

export async function POST(request: Request) {
  if (!sameOrigin(request)) return errorJson('This endpoint accepts same-origin browser requests only.', 403);
  const length = Number(request.headers.get('content-length') || 0);
  if (length > MAX_BODY_BYTES) return errorJson('Request is too large.', 413);

  let input: Record<string, unknown>;
  try {
    const raw = await request.text();
    if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) return errorJson('Request is too large.', 413);
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return errorJson('Invalid request.', 400);
    input = parsed as Record<string, unknown>;
  } catch { return errorJson('Invalid JSON request.', 400); }

  const provider = input.provider;
  const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
  if (!['Groq', 'OpenRouter', 'Google Gemini'].includes(String(provider))) return errorJson('Choose a supported provider.', 400);
  if (!apiKey || apiKey.length > 512) return errorJson('A valid provider API key is required.', 400);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);
  try {
    let response: Response;
    if (provider === 'Groq') {
      response = await fetch('https://api.groq.com/openai/v1/models', {
        headers: { Authorization: `Bearer ${apiKey}` }, signal: controller.signal, cache: 'no-store',
      });
    } else if (provider === 'OpenRouter') {
      response = await fetch('https://openrouter.ai/api/v1/models?limit=500', {
        headers: { Authorization: `Bearer ${apiKey}` }, signal: controller.signal, cache: 'no-store',
      });
    } else {
      response = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=100', {
        headers: { 'x-goog-api-key': apiKey }, signal: controller.signal, cache: 'no-store',
      });
    }

    const payload = await response.json().catch(() => null) as Record<string, unknown> | null;
    if (!response.ok) {
      const nested = payload?.error as { message?: unknown } | undefined;
      const detail = typeof nested?.message === 'string' ? nested.message.split(apiKey).join('[redacted]').slice(0, 250) : '';
      return errorJson(detail || `Provider catalog request failed (${response.status}).`, response.status === 429 ? 429 : 502);
    }

    let models: { id: string; name: string; free?: boolean; recommended?: boolean }[] = [];
    if (provider === 'Groq') {
      const items = Array.isArray(payload?.data) ? payload.data as Array<Record<string, unknown>> : [];
      models = items.filter(item => {
        const id = typeof item.id === 'string' ? item.id.toLowerCase() : '';
        return /(^|\/)(llama|qwen|deepseek|gpt-oss|kimi|moonshot)/.test(id);
      }).map(item => ({ id: String(item.id), name: safeName(item.id, 'Groq model') }));
    } else if (provider === 'OpenRouter') {
      const items = Array.isArray(payload?.data) ? payload.data as Array<Record<string, unknown>> : [];
      models = items.filter(item => {
        const pricing = item.pricing as { prompt?: unknown; completion?: unknown } | undefined;
        const architecture = item.architecture as { input_modalities?: unknown; output_modalities?: unknown } | undefined;
        const modalities = [...(Array.isArray(architecture?.input_modalities) ? architecture.input_modalities : []), ...(Array.isArray(architecture?.output_modalities) ? architecture.output_modalities : [])];
        const isText = modalities.length === 0 || modalities.includes('text');
        const zeroPrice = (value: unknown) => (typeof value === 'string' || typeof value === 'number') && Number.isFinite(Number(value)) && Number(value) === 0;
        return zeroPrice(pricing?.prompt) && zeroPrice(pricing?.completion) && isText;
      }).map(item => ({ id: String(item.id), name: safeName(item.name, String(item.id)), free: true }));
    } else {
      const items = Array.isArray(payload?.models) ? payload.models as Array<Record<string, unknown>> : [];
      models = items.filter(item => Array.isArray(item.supportedGenerationMethods) && item.supportedGenerationMethods.includes('generateContent'))
        .map(item => {
          const raw = String(item.name || '');
          return { id: raw.replace(/^models\//, ''), name: safeName(item.displayName, raw.replace(/^models\//, '')) };
        }).filter(item => item.id);
    }

    const recommended = provider === 'Groq' && models.some(model => model.id === RECOMMENDED_GROQ_MODEL)
      ? RECOMMENDED_GROQ_MODEL
      : '';
    models = models.slice(0, MAX_MODELS).sort((a, b) => {
      if (a.id === recommended) return -1;
      if (b.id === recommended) return 1;
      return a.name.localeCompare(b.name);
    });
    if (recommended) {
      const preferred = models.find(model => model.id === recommended);
      if (preferred) preferred.recommended = true;
    }
    return NextResponse.json({ models, recommendedId: recommended }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') return errorJson('The provider catalog request timed out after 12 seconds.', 504);
    return errorJson('Could not reach the selected provider catalog.', 502);
  } finally { clearTimeout(timeout); }
}
