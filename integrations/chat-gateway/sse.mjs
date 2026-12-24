import { once } from 'node:events';
import { randomUUID } from 'node:crypto';

const limit = 4 * 1024 * 1024;

// UTF-8, строки и события произвольно делятся между HTTP-чанками.
async function* events(body) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let line = '';
  let data = '';
  let cr = false;
  for await (const chunk of body) {
    const text = decoder.decode(chunk, { stream: true });
    for (let i = 0; i < text.length; i++) {
      const char = text[i];
      const afterCR = cr;
      cr = char === '\r';
      if (afterCR && char === '\n') continue;
      if (!cr && char !== '\n') {
        line += char;
        if (line.length > limit) throw new Error();
        continue;
      }
      if (!line && data) {
        yield data.trim();
        data = '';
      } else if (line.startsWith('data:')) {
        data += line.slice(5) + '\n';
        if (data.length > limit) throw new Error();
      }
      line = '';
    }
  }
  decoder.decode();
  if (line.startsWith('data:')) data += line.slice(5);
  if (data) yield data.trim();
}

export async function relay(body, model, stream, res, signal) {
  const meta = {
    id: 'chatcmpl-' + randomUUID(),
    created: Math.floor(Date.now() / 1000),
    model,
  };
  let content = '';
  let finish = null;
  let usage;
  let seen = false;
  let done = false;

  for await (const data of events(body)) {
    signal.throwIfAborted();
    if (data === '[DONE]') {
      done = true;
      break;
    }
    const frame = JSON.parse(data);
    if (frame.error || !Array.isArray(frame.choices)) throw new Error();
    if (typeof frame.id === 'string') meta.id = frame.id;
    if (Number.isFinite(frame.created)) meta.created = frame.created;
    if (typeof frame.model === 'string') meta.model = frame.model;

    const choices = [];
    const choice = frame.choices.find((c) => (c.index ?? 0) === 0);
    if (choice) {
      const delta = choice.delta;
      if (!delta || delta.refusal || (delta.content != null && typeof delta.content !== 'string'))
        throw new Error();
      seen = true;
      if (typeof choice.finish_reason === 'string') finish = choice.finish_reason;
      if (!stream) {
        content += delta.content ?? '';
        if (content.length > limit) throw new Error();
      }
      choices.push({
        index: 0,
        delta: {
          ...(delta.role === 'assistant' ? { role: 'assistant' } : {}),
          content: delta.content ?? '',
        },
        finish_reason: finish,
      });
    }

    const frameUsage = frame.usage;
    if (
      Number.isInteger(frameUsage?.prompt_tokens) &&
      Number.isInteger(frameUsage?.completion_tokens)
    ) {
      const { prompt_tokens, completion_tokens } = frameUsage;
      usage = { prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens };
    }
    if (stream) {
      if (!res.headersSent) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'X-Accel-Buffering': 'no',
        });
      }
      const message = { ...meta, object: 'chat.completion.chunk', choices, usage };
      if (!res.write('data: ' + JSON.stringify(message) + '\n\n'))
        await once(res, 'drain', { signal });
    }
  }

  signal.throwIfAborted();
  // Ряд серверов закрывает поток штатно сразу после finish_reason.
  if (!seen || (!done && !finish)) throw new Error();
  if (stream) return res.end('data: [DONE]\n\n');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(
    JSON.stringify({
      ...meta,
      object: 'chat.completion',
      choices: [
        { index: 0, message: { role: 'assistant', content }, finish_reason: finish ?? 'stop' },
      ],
      usage,
    }),
  );
}
