import { afterEach, describe, expect, it, vi } from 'vitest';
import app from '../src/index';
import type { Env } from '../src/types';

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    ENVIRONMENT: 'test',
    RATE_LIMIT: {} as KVNamespace,
    AI: {
      run: vi.fn().mockRejectedValue(new Error('Workers AI should not be called')),
    } as unknown as Ai,
    ...overrides,
  };
}

function parseSse(stream: string): Array<Record<string, unknown>> {
  return stream
    .split('\n\n')
    .filter((event) => event.startsWith('data: '))
    .map((event) => JSON.parse(event.slice('data: '.length)) as Record<string, unknown>);
}

function translateRequest(text: string, mode = 'normal'): RequestInit {
  return {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Device-Id': `test-${crypto.randomUUID()}`,
    },
    body: JSON.stringify({
      text,
      source_lang: 'auto',
      target_lang: 'zh',
      domain: 'general',
      mode,
      terms: [],
    }),
  };
}

describe('translation provider order', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('streams a Workers AI parsed JSON response as plain text', async () => {
    const ai = {
      run: vi.fn().mockResolvedValue({
        response: {
          source_text: '采访镜头 · 基础——用于讲解任何 TypeScript 代码。',
        },
        choices: [
          {
            message: {
              content: '{"source_text":"采访镜头 · 基础——用于讲解任何 TypeScript 代码。"}',
            },
          },
        ],
      }),
    } as unknown as Ai;

    const response = await app.request(
      '/api/v1/translate',
      translateRequest('Interview lens · Basic — used when explaining any TypeScript code.'),
      makeEnv({ AI: ai }),
    );
    const stream = await response.text();
    const events = parseSse(stream);

    expect(response.status).toBe(200);
    expect(events).toHaveLength(2);
    expect(events[0]).toEqual({
      type: 'text_delta',
      text: '采访镜头 · 基础——用于讲解任何 TypeScript 代码。',
    });
    expect(events[1]).toMatchObject({
      type: 'message_stop',
      modelUsed: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
    });
    expect(events.some((event) => event.type === 'text_reset')).toBe(false);
    expect(stream).not.toContain('translatedText.trim');
  });

  it('uses the configured OpenAI-compatible provider before Workers AI', async () => {
    const aiRun = vi.fn();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: 'OpenAI 主链翻译' } }] }), {
        status: 200,
      }),
    );

    const response = await app.request(
      '/api/v1/translate',
      translateRequest('A primary translation sentence.'),
      makeEnv({
        OPENAI_API_KEY: 'key',
        OPENAI_BASE_URL: 'https://example.com/v1',
        OPENAI_MODEL: 'primary-model',
        AI: { run: aiRun } as unknown as Ai,
      }),
    );
    const stream = await response.text();
    const events = parseSse(stream);

    expect(response.status).toBe(200);
    expect(events).toHaveLength(2);
    expect(events[0]).toEqual({ type: 'text_delta', text: 'OpenAI 主链翻译' });
    expect(events[1]).toMatchObject({
      type: 'message_stop',
      modelUsed: 'openai-compatible:primary-model',
    });
    expect(events.some((event) => event.type === 'text_reset')).toBe(false);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(aiRun).not.toHaveBeenCalled();
  });

  it('falls through to Workers AI when the OpenAI-compatible provider fails', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 503 }));
    const aiRun = vi.fn().mockResolvedValue({ response: 'Workers AI 最终备用翻译' });

    const response = await app.request(
      '/api/v1/translate',
      translateRequest('A final fallback translation sentence.'),
      makeEnv({
        OPENAI_API_KEY: 'key',
        OPENAI_BASE_URL: 'https://example.com/v1',
        OPENAI_MODEL: 'primary-model',
        AI: { run: aiRun } as unknown as Ai,
      }),
    );
    const stream = await response.text();
    const events = parseSse(stream);

    expect(response.status).toBe(200);
    expect(events).toHaveLength(2);
    expect(events[0]).toEqual({ type: 'text_delta', text: 'Workers AI 最终备用翻译' });
    expect(events[1]).toMatchObject({
      type: 'message_stop',
      modelUsed: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
    });
    expect(events.some((event) => event.type === 'text_reset')).toBe(false);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(aiRun).toHaveBeenCalledOnce();
    expect(fetchMock.mock.invocationCallOrder[0]).toBeLessThan(aiRun.mock.invocationCallOrder[0]);
  });

  it('uses the OpenAI-compatible provider for both refined-mode passes', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ choices: [{ message: { content: '翻译草稿' } }] }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ choices: [{ message: { content: '润色后的翻译' } }] }), {
          status: 200,
        }),
      );

    const response = await app.request(
      '/api/v1/translate',
      translateRequest('A sentence that needs a refined translation.', 'refined'),
      makeEnv({
        OPENAI_API_KEY: 'key',
        OPENAI_BASE_URL: 'https://example.com/v1',
        OPENAI_MODEL: 'primary-model',
      }),
    );
    const stream = await response.text();
    const events = parseSse(stream);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(events.map((event) => event.type)).toEqual([
      'text_delta',
      'refine_start',
      'text_reset',
      'text_delta',
      'message_stop',
    ]);
    expect(events[0]).toEqual({ type: 'text_delta', text: '翻译草稿' });
    expect(events[3]).toEqual({ type: 'text_delta', text: '润色后的翻译' });
    expect(events[4]).toMatchObject({
      type: 'message_stop',
      modelUsed: 'openai-compatible:primary-model',
    });
  });

  it('uses the OpenAI-compatible provider in the full endpoint', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: '完整主链翻译' } }] }), {
        status: 200,
      }),
    );

    const response = await app.request(
      '/api/v1/translate/full',
      translateRequest('A full translation sentence.'),
      makeEnv({
        OPENAI_API_KEY: 'key',
        OPENAI_BASE_URL: 'https://example.com/v1',
        OPENAI_MODEL: 'primary-model',
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      translatedText: '完整主链翻译',
      modelUsed: 'openai-compatible:primary-model',
    });
  });

  it('uses the OpenAI-compatible provider for follow-up explanations', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: '解释内容' } }] }), {
        status: 200,
      }),
    );

    const response = await app.request(
      '/api/v1/explain',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Device-Id': `test-${crypto.randomUUID()}`,
        },
        body: JSON.stringify({
          originalText: 'type annotation',
          translatedText: '类型注解',
          question: 'What does it mean?',
          targetLang: 'zh',
        }),
      },
      makeEnv({
        OPENAI_API_KEY: 'key',
        OPENAI_BASE_URL: 'https://example.com/v1',
        OPENAI_MODEL: 'primary-model',
      }),
    );
    const stream = await response.text();

    expect(stream).toContain('"type":"text_delta","text":"解释内容"');
    expect(stream).toContain('"type":"message_stop"');
  });
});
