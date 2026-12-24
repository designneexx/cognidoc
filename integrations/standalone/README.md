# Cognidoc для локального шлюза

Это автономная установка с фронтом, MCP и командами `cognidoc-gen`, `cognidoc-rag`, `cognidoc-web` и `cognidoc-serve`. Скопируйте шаблоны `cognidoc.config.mts` и `.env.example` из комплекта в корень сервиса, сохраните настройки в `.env`. Запустите шлюз и PostgreSQL. В отдельной папке мира используйте конфиг с `world: true`.

```sh
npx --no-install cognidoc-gen generate --dir . --mode fast
npx --no-install cognidoc-serve
```

Команда `cognidoc-serve` читает порты из .env в текущей папке. Обязателен `COGNIDOC_RAG_PORT`, фронт поднимается только с `COGNIDOC_WEB_PORT`. В центре запускайте только сервер. Для обновления базы из ранее сгенерированного артефакта предназначена команда `npx --no-install cognidoc-rag index --dir .`.

Пакет экспортирует `defineConfig` и `createLocalLlm`. Задайте локальный HTTP-адрес, модель, `messages: true`, подключите оба транспорта и явно укажите имена моделей в `core.models` и `rag.models`. Задайте `rag.database.searchMode: 'lexical'` для обычного PostgreSQL без векторного расширения. Секреты внутреннего чата нужны только шлюзу.
