// Единственное обращение к модели. Здесь можно заменить заголовки и формат запроса.
// Сохраните payload (включая messages), signal и redirect. Верните Response с SSE.
export function callModel({ url, apiKey }, payload, signal) {
  return fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      ...(apiKey ? { Authorization: 'Bearer ' + apiKey } : {}),
    },
    body: JSON.stringify(payload),
    signal,
    redirect: 'error',
  });
}
