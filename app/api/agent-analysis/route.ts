import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_BODY_BYTES = 12_000;
const MAX_ANALYSIS_CHARS = 1_800;

function errorJson(message: string, status: number) {
  return NextResponse.json({ error: message }, { status, headers: { 'Cache-Control': 'no-store' } });
}

export async function POST(request: Request) {
  const origin = request.headers.get('origin');
  const forwardedHost = request.headers.get('x-forwarded-host')?.split(',')[0].trim();
  const requestHost = forwardedHost || request.headers.get('host') || new URL(request.url).host;
  let originHost = '';
  try { originHost = origin ? new URL(origin).host : ''; } catch { /* Reject malformed Origin below. */ }
  if (!originHost || originHost !== requestHost) {
    return errorJson('This endpoint accepts same-origin browser requests only.', 403);
  }

  const declaredLength = Number(request.headers.get('content-length') || 0);
  if (declaredLength > MAX_BODY_BYTES) return errorJson('Request is too large.', 413);

  let body: unknown;
  try {
    const rawBody = await request.text();
    if (new TextEncoder().encode(rawBody).byteLength > MAX_BODY_BYTES) return errorJson('Request is too large.', 413);
    body = JSON.parse(rawBody);
  } catch {
    return errorJson('Invalid JSON request.', 400);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return errorJson('Invalid request.', 400);

  const input = body as Record<string, unknown>;
  const provider = input.provider;
  const model = typeof input.model === 'string' ? input.model.trim() : '';
  const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
  const task = typeof input.task === 'string' ? input.task.trim() : '';
  const context = typeof input.context === 'string' ? input.context : '';
  const wantsJson = input.json === true;
  if (provider !== 'Groq' && provider !== 'Google Gemini' && provider !== 'OpenRouter') {
    return errorJson('Choose Groq, Google Gemini, or OpenRouter.', 400);
  }
  if (!model || model.length > 128 || !/^[A-Za-z0-9._:/-]+$/.test(model)) return errorJson('Enter a valid provider model ID.', 400);
  if (!apiKey || apiKey.length > 512) return errorJson('A valid provider API key is required.', 400);
  if (!task || task.length > 2_000 || context.length > 7_000) return errorJson('Analysis input is invalid or too large.', 400);

  const prompt = [
    'You are a market-data analysis specialist in a Deriv Accumulator workstation.',
    'Analyze only the observations and calculations provided. Do not invent missing live data.',
    'State uncertainty and data limitations. Do not claim any entry is safe or predict a guaranteed outcome.',
    'This response is analysis only. It must never request, trigger, or authorize a broker order.',
    wantsJson
      ? 'Your response is consumed by a validator: return ONLY the JSON object specified below, with no markdown, no code fences, and no prose outside it.'
      : 'Keep the response concise: 2 to 4 sentences.',
    '',
    `Specialist task: ${task}`,
    '',
    `Current observed data: ${context}`,
  ].join('\n');

  const systemMessage = wantsJson
    ? 'You are a cautious market-data analyst. Return only valid JSON matching the requested schema. Never promise outcomes or direct trades.'
    : 'You are a cautious descriptive market-data analyst. Never promise outcomes or direct trades.';
  const maxTokens = wantsJson ? 320 : 220;
  const isGroq = provider === 'Groq';
  // Groq recommends putting GPT-OSS instructions in the user message and
  // disabling reasoning output so the JSON verdict is the only response text.
  const isGroqGptOss = isGroq && /^openai\/gpt-oss/.test(model);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    let upstream: Response;
    if (provider === 'Groq' || provider === 'OpenRouter') {
      const endpoint = provider === 'Groq'
        ? 'https://api.groq.com/openai/v1/chat/completions'
        : 'https://openrouter.ai/api/v1/chat/completions';
      upstream = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model,
          messages: isGroqGptOss
            ? [{ role: 'user', content: `${systemMessage}\n\n${prompt}` }]
            : [{ role: 'system', content: systemMessage }, { role: 'user', content: prompt }],
          temperature: 0.2,
          max_completion_tokens: maxTokens,
          ...(isGroq && wantsJson && /(llama|qwen|gpt-oss)/i.test(model) ? { response_format: { type: 'json_object' } } : {}),
          ...(isGroqGptOss ? { reasoning_effort: 'low', include_reasoning: false } : {}),
        }),
        signal: controller.signal,
        cache: 'no-store',
      });
    } else {
      upstream = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
        method: 'POST',
        headers: {
          'x-goog-api-key': apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          systemInstruction: {
            parts: [{ text: systemMessage }],
          },
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.2, maxOutputTokens: maxTokens },
        }),
        signal: controller.signal,
        cache: 'no-store',
      });
    }

    const data = await upstream.json().catch(() => null) as Record<string, unknown> | null;
    if (!upstream.ok) {
      const providerMessage = (data?.error as { message?: unknown } | undefined)?.message;
      const message = typeof providerMessage === 'string' ? providerMessage.split(apiKey).join('[redacted]').slice(0, 400) : `Provider request failed (${upstream.status}).`;
      return errorJson(message, upstream.status === 429 ? 429 : 502);
    }

    let text = '';
    if (provider === 'Groq' || provider === 'OpenRouter') {
      const choices = data?.choices as Array<{ message?: { content?: unknown; reasoning?: unknown } }> | undefined;
      const content = choices?.[0]?.message?.content;
      const reasoning = choices?.[0]?.message?.reasoning;
      if (typeof content === 'string') text = content;
      else if (typeof reasoning === 'string') text = reasoning.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
    } else {
      const candidates = data?.candidates as Array<{ content?: { parts?: Array<{ text?: unknown }> } }> | undefined;
      text = candidates?.[0]?.content?.parts?.map(part => typeof part.text === 'string' ? part.text : '').join('') ?? '';
    }
    if (!text.trim()) return errorJson('The model returned no text. Check the model ID and provider response.', 502);
    return NextResponse.json({ text: text.trim().slice(0, MAX_ANALYSIS_CHARS), provider, model }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') return errorJson('The model request timed out after 15 seconds.', 504);
    return errorJson('Could not reach the selected model provider.', 502);
  } finally {
    clearTimeout(timeout);
  }
}
