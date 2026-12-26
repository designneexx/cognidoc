export function callModel({ url, apiKey }, payload, signal) {
  return send(url, apiKey, payload, signal, 'text/event-stream');
}

export function callEmbeddings({ embeddingUrl, apiKey }, payload, signal) {
  return send(embeddingUrl, apiKey, payload, signal, 'application/json');
}

// Все запросы к моделям. Сохраните payload, signal и redirect. Верните Response.
function send(url, apiKey, payload, signal, accept) {
  return fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: accept,
      ...(apiKey ? { Authorization: 'Bearer ' + apiKey } : {}),
    },
    body: JSON.stringify(payload),
    signal,
    redirect: 'error',
  });
}
