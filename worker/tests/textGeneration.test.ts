import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  extractGeneratedText,
  generateWithOpenAICompatible,
  generateWithWorkersAI,
  getOpenAICompatibleConfig,
} from '../src/providers/textGeneration';

describe('extractGeneratedText', () => {
  it('accepts direct and legacy string responses', () => {
    expect(extractGeneratedText('直接文本')).toBe('直接文本');
    expect(extractGeneratedText({ response: '旧版响应' })).toBe('旧版响应');
  });

  it('unwraps the parsed source_text shape returned by Workers AI', () => {
    const response = {
      response: {
        source_text: '采访镜头 · 基础——用于讲解任何 TypeScript 代码。',
      },
    };

    expect(extractGeneratedText(response)).toBe('采访镜头 · 基础——用于讲解任何 TypeScript 代码。');
  });

  it('prefers an explicit translation when source and translation fields coexist', () => {
    expect(
      extractGeneratedText({
        source_text: 'Original text',
        translatedText: '译文',
      }),
    ).toBe('译文');
  });

  it('accepts numeric generated text without stringifying objects', () => {
    expect(extractGeneratedText({ response: 42 })).toBe('42');
    expect(() => extractGeneratedText({ response: { unexpected: true } })).toThrow(
      'Model returned an invalid text response',
    );
  });

  it('extracts OpenAI Chat Completions text and content parts', () => {
    expect(
      extractGeneratedText({
        choices: [{ message: { content: '标准响应' } }],
      }),
    ).toBe('标准响应');

    expect(
      extractGeneratedText({
        choices: [
          {
            message: {
              content: [
                { type: 'text', text: '分段' },
                { type: 'text', text: '响应' },
              ],
            },
          },
        ],
      }),
    ).toBe('分段响应');
  });

  it('falls back to choices when a provider response field is unsupported', () => {
    expect(
      extractGeneratedText({
        response: { unexpected: true },
        choices: [{ message: { content: 'choices 文本' } }],
      }),
    ).toBe('choices 文本');
  });

  it('extracts Responses API output parts', () => {
    expect(
      extractGeneratedText({
        output: [{ content: [{ type: 'output_text', text: 'Responses API 文本' }] }],
      }),
    ).toBe('Responses API 文本');
  });
});

describe('getOpenAICompatibleConfig', () => {
  it('requires key, base URL, and model', () => {
    expect(getOpenAICompatibleConfig({ OPENAI_API_KEY: 'key' })).toBeNull();
    expect(
      getOpenAICompatibleConfig({
        OPENAI_API_KEY: ' key ',
        OPENAI_BASE_URL: ' https://example.com/v1/ ',
        OPENAI_MODEL: ' model ',
        OPENAI_REASONING_EFFORT: ' high ',
      }),
    ).toEqual({
      apiKey: 'key',
      baseUrl: 'https://example.com/v1/',
      model: 'model',
      reasoningEffort: 'high',
    });
  });
});

describe('provider adapters', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('calls an OpenAI-compatible chat completions endpoint', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: '备用翻译' } }],
          usage: { prompt_tokens: 12, completion_tokens: 4 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const result = await generateWithOpenAICompatible(
      {
        apiKey: 'secret-key',
        baseUrl: 'https://example.com/v1/',
        model: 'fallback-model',
        reasoningEffort: 'high',
      },
      'system',
      'user',
    );

    expect(result).toEqual({
      text: '备用翻译',
      model: 'openai-compatible:fallback-model',
      usage: { inputTokens: 12, outputTokens: 4 },
    });
    expect(fetchMock).toHaveBeenCalledOnce();

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://example.com/v1/chat/completions');
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer secret-key');
    expect(JSON.parse(String(init?.body))).toMatchObject({
      model: 'fallback-model',
      reasoning_effort: 'high',
      stream: false,
    });
  });

  it('does not duplicate a complete chat completions URL', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
        status: 200,
      }),
    );

    await generateWithOpenAICompatible(
      {
        apiKey: 'key',
        baseUrl: 'https://example.com/v1/chat/completions',
        model: 'model',
      },
      'system',
      'user',
    );

    expect(fetchMock.mock.calls[0][0]).toBe('https://example.com/v1/chat/completions');
  });

  it('uses a DNS alias for raw IP base URLs on Cloudflare', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
        status: 200,
      }),
    );

    await generateWithOpenAICompatible(
      { apiKey: 'key', baseUrl: 'http://192.0.2.1/v1', model: 'model' },
      'system',
      'user',
    );

    expect(fetchMock.mock.calls[0][0]).toBe('http://192.0.2.1.sslip.io/v1/chat/completions');
  });

  it('turns provider HTTP failures into a stable error', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ error: { message: 'private provider details' } }), {
        status: 429,
      }),
    );

    await expect(
      generateWithOpenAICompatible(
        { apiKey: 'key', baseUrl: 'https://example.com/v1', model: 'model' },
        'system',
        'user',
      ),
    ).rejects.toThrow('OpenAI-compatible model failed (429)');
  });

  it('rejects empty OpenAI-compatible responses', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify('   '), { status: 200 }),
    );

    await expect(
      generateWithOpenAICompatible(
        { apiKey: 'key', baseUrl: 'https://example.com/v1', model: 'model' },
        'system',
        'user',
      ),
    ).rejects.toThrow('OpenAI-compatible model returned an empty response');
  });

  it('normalizes parsed Workers AI JSON responses', async () => {
    const ai = {
      run: vi.fn().mockResolvedValue({
        response: { source_text: 'Worker 备用翻译' },
        usage: { prompt_tokens: 9, completion_tokens: 3 },
      }),
    } as unknown as Ai;

    await expect(generateWithWorkersAI(ai, 'system', 'user')).resolves.toEqual({
      text: 'Worker 备用翻译',
      model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
      usage: { inputTokens: 9, outputTokens: 3 },
    });
  });

  it('rejects empty Workers AI responses', async () => {
    const ai = {
      run: vi.fn().mockResolvedValue('   '),
    } as unknown as Ai;

    await expect(generateWithWorkersAI(ai, 'system', 'user')).rejects.toThrow(
      'Workers AI returned an empty response',
    );
  });
});
