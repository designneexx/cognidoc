import type { ChatStopReason, LlmResponse } from '@cognidoc/contracts';
import { createParser } from 'eventsource-parser';
import { z } from 'zod';

const choiceSchema = z.object({
  index: z.number().optional(),
  message: z
    .object({ content: z.string().nullable(), refusal: z.string().nullable().optional() })
    .optional(),
  delta: z.object({ content: z.string().nullable().optional() }).optional(),
  finish_reason: z.string().nullable().optional(),
});
const responseSchema = z.object({
  model: z.string().optional(),
  choices: z.array(choiceSchema),
  usage: z.object({ prompt_tokens: z.number(), completion_tokens: z.number() }).nullish(),
});
const errorSchema = z.object({ error: z.union([z.string(), z.object({ message: z.string() })]) });
const embeddingSchema = z.object({
  model: z.string(),
  data: z.array(
    z.object({ index: z.number().int(), embedding: z.custom<number[]>(Array.isArray) }),
  ),
});

/** Шлюз уже упорядочил пакет. До записи в индекс проверяем соответствие каждому тексту. */
export function embeddingResponse(
  value: unknown,
  model: string,
  dimensions: number,
  count: number,
): number[][] {
  const result = embeddingSchema.safeParse(value);
  if (!result.success || result.data.model !== model || result.data.data.length !== count)
    throw new Error('Шлюз вернул неверную модель или количество эмбеддингов.');
  return result.data.data.map(({ index, embedding }, position) => {
    if (index !== position || embedding.length !== dimensions || !embedding.every(Number.isFinite))
      throw new Error(`Некорректный вектор эмбеддинга под номером ${position}.`);
    return embedding;
  });
}

function parsedResponse(value: unknown) {
  const error = errorSchema.safeParse(value);
  if (error.success) {
    const details = error.data.error;
    throw new Error(`Локальная модель: ${typeof details === 'string' ? details : details.message}`);
  }
  return responseSchema.parse(value);
}

/** Пустое content допустимо для повторов core; отсутствие message — ошибка протокола. */
export function completeResponse(value: unknown, model: string): LlmResponse {
  const response = parsedResponse(value);
  const choice = response.choices.find((item) => item.index === 0) ?? response.choices[0];
  if (choice?.message?.refusal) throw new Error(`Локальная модель: ${choice.message.refusal}`);
  if (typeof choice?.message?.content !== 'string')
    throw new Error('Локальная модель не вернула choices[0].message.content');
  return {
    text: choice.message.content,
    finishReason: choice.finish_reason ?? 'stop',
    model: response.model ?? model,
    ...(response.usage
      ? {
          usage: {
            promptTokens: response.usage.prompt_tokens,
            completionTokens: response.usage.completion_tokens,
          },
        }
      : {}),
  };
}

/** Неизвестную причину окончания не выдаём за успешно дописанный ответ. */
export function stopOf(reason?: string | null): ChatStopReason {
  if (!reason || reason === 'stop') return 'stop';
  return reason === 'length' ? 'length' : 'unknown';
}

/** SSE разбирается библиотекой: границы HTTP-чанков не совпадают с событиями или UTF-8. */
export async function streamResponse(
  response: Response,
  onDelta: (text: string) => void,
  signal: AbortSignal,
) {
  if (!response.body) throw new Error('Локальный сервер не вернул тело SSE-потока');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let done = false;
  let text = '';
  let stop: ChatStopReason = 'stop';
  const parser = createParser({
    onEvent(event) {
      if (done) return;
      signal.throwIfAborted();
      if (event.data.trim() === '[DONE]') {
        done = true;
        return;
      }
      const data = parsedResponse(JSON.parse(event.data));
      const choice = data.choices.find((item) => item.index === 0) ?? data.choices[0];
      const delta = choice?.delta?.content ?? '';
      if (choice?.finish_reason) stop = stopOf(choice.finish_reason);
      if (delta) {
        text += delta;
        onDelta(delta);
      }
    },
  });
  try {
    while (!done) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      parser.feed(decoder.decode(chunk.value, { stream: !chunk.done }));
      if (chunk.done) break;
    }
    signal.throwIfAborted();
    if (!done) throw new Error('Локальный SSE-поток оборвался до [DONE]');
    return { text, stop };
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
