const OPENAI_TIMEOUT_MS = 25_000;
const IPV4_HOST = /^(?:\d{1,3}\.){3}\d{1,3}$/;

export interface OpenAICompatibleConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  reasoningEffort?: string;
}

export interface TextGenerationResult {
  text: string;
  model: string;
  usage: { inputTokens: number; outputTokens: number };
}

interface OpenAICompatibleEnv {
  OPENAI_API_KEY?: string;
  OPENAI_BASE_URL?: string;
  OPENAI_MODEL?: string;
  OPENAI_REASONING_EFFORT?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function firstText(depth: number, ...values: unknown[]): string | undefined {
  for (const value of values) {
    const text = extractText(value, depth + 1);
    if (text !== undefined && text.trim().length > 0) return text;
  }
  return undefined;
}

function extractText(value: unknown, depth: number): string | undefined {
  if (depth > 6) return undefined;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);

  if (Array.isArray(value)) {
    const parts = value
      .map((part) => extractText(part, depth + 1))
      .filter((part): part is string => typeof part === 'string');
    return parts.length > 0 ? parts.join('') : undefined;
  }

  if (!isRecord(value)) return undefined;

  const responseText = extractText(value.response, depth + 1);
  if (responseText !== undefined && responseText.trim().length > 0) return responseText;

  if (Array.isArray(value.choices)) {
    for (const choice of value.choices) {
      if (!isRecord(choice)) continue;
      const message = isRecord(choice.message) ? choice.message : undefined;
      const choiceText = firstText(depth, message?.content, choice.text);
      if (choiceText !== undefined) return choiceText;
    }
  }

  const directText = firstText(
    depth,
    value.output_text,
    value.translation,
    value.translatedText,
    value.translated_text,
    value.content,
    value.text,
    value.source_text,
  );
  if (directText !== undefined) return directText;

  if (Array.isArray(value.output)) {
    const outputText = extractText(value.output, depth + 1);
    if (outputText !== undefined && outputText.trim().length > 0) return outputText;
  }

  return undefined;
}

/**
 * Normalize provider-specific text responses at the runtime boundary.
 *
 * Cloudflare Workers AI can return a legacy `{ response: string }`, a direct
 * string, a Chat Completions object, or a parsed JSON object when a model emits
 * valid JSON. OpenAI-compatible providers normally return Chat Completions.
 */
export function extractGeneratedText(value: unknown): string {
  const text = extractText(value, 0);
  if (text === undefined) {
    throw new Error('Model returned an invalid text response');
  }
  return text;
}

function extractUsage(value: unknown): { inputTokens: number; outputTokens: number } {
  if (!isRecord(value) || !isRecord(value.usage)) {
    return { inputTokens: 0, outputTokens: 0 };
  }

  const input = value.usage.prompt_tokens ?? value.usage.input_tokens;
  const output = value.usage.completion_tokens ?? value.usage.output_tokens;

  return {
    inputTokens: typeof input === 'number' ? input : 0,
    outputTokens: typeof output === 'number' ? output : 0,
  };
}

export function getOpenAICompatibleConfig(env: OpenAICompatibleEnv): OpenAICompatibleConfig | null {
  const apiKey = env.OPENAI_API_KEY?.trim();
  const baseUrl = env.OPENAI_BASE_URL?.trim();
  const model = env.OPENAI_MODEL?.trim();

  if (!apiKey || !baseUrl || !model) return null;

  return {
    apiKey,
    baseUrl,
    model,
    reasoningEffort: env.OPENAI_REASONING_EFFORT?.trim() || undefined,
  };
}

function chatCompletionsUrl(baseUrl: string): string {
  const url = new URL(baseUrl);

  // Cloudflare edge subrequests reject raw IP hosts with error 1003. sslip.io
  // preserves the destination IP while providing the DNS hostname fetch requires.
  if (IPV4_HOST.test(url.hostname)) {
    url.hostname = `${url.hostname}.sslip.io`;
  }

  const normalized = url.toString().replace(/\/+$/, '');
  return normalized.endsWith('/chat/completions') ? normalized : `${normalized}/chat/completions`;
}

export async function generateWithOpenAICompatible(
  config: OpenAICompatibleConfig,
  systemPrompt: string,
  userPrompt: string,
): Promise<TextGenerationResult> {
  const body: Record<string, unknown> = {
    model: config.model,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    max_tokens: 4096,
    stream: false,
  };

  if (config.reasoningEffort) {
    body.reasoning_effort = config.reasoningEffort;
  }

  const response = await fetch(chatCompletionsUrl(config.baseUrl), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(OPENAI_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`OpenAI-compatible model failed (${response.status})`);
  }

  const payload: unknown = await response.json();
  const text = extractGeneratedText(payload);
  if (!text.trim()) {
    throw new Error('OpenAI-compatible model returned an empty response');
  }

  return {
    text,
    model: `openai-compatible:${config.model}`,
    usage: extractUsage(payload),
  };
}

export async function generateWithWorkersAI(
  ai: Ai,
  systemPrompt: string,
  userPrompt: string,
): Promise<TextGenerationResult> {
  const model = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
  const response = await ai.run(model, {
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    max_tokens: 4096,
  });

  const text = extractGeneratedText(response);
  if (!text.trim()) {
    throw new Error('Workers AI returned an empty response');
  }

  return { text, model, usage: extractUsage(response) };
}
