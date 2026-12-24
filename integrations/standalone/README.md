# Cognidoc для локального шлюза

Сборка `local.5` содержит готовый Tree-sitter для Windows x64 и Node.js 20.10.0.
Компилятор и обновление Node.js для установки не нужны. В PowerShell запускайте
локальную команду `.\node_modules\.bin\cognidoc-gen.cmd --help`, чтобы исключить
старую глобальную установку.

Это автономная установка с фронтом, MCP и командами `cognidoc-gen`, `cognidoc-rag`, `cognidoc-web` и `cognidoc-serve`. Скопируйте шаблоны `cognidoc.config.mts` и `.env.example` из комплекта в корень сервиса, сохраните настройки в `.env`. Запустите шлюз и PostgreSQL. В отдельной папке мира используйте конфиг с `world: true`.

```sh
npx --no-install cognidoc-gen generate --dir . --mode fast
npx --no-install cognidoc-serve
```

Генератор закрывает свои подключения к PostgreSQL после записи. Статус публикации смотрите выше, в строках `[output]`. Для повторной публикации готового артефакта выполните `npx --no-install cognidoc-rag index --dir .`.

Команда `cognidoc-serve` читает порты из .env текущей папки. Обязателен `COGNIDOC_RAG_PORT`, фронт поднимается только с `COGNIDOC_WEB_PORT`. В центре запускайте только сервер. Когда порты открыты, команда печатает адреса и возвращает терминал. Повторная команда в той же папке покажет уже запущенный экземпляр. Автоматического перезапуска нет.

Журнал находится в `.cognidoc/services.log`. Для остановки в той же папке выполните `npx --no-install cognidoc-serve --stop`. После изменения настроек остановите и запустите экземпляр заново. Команды `cognidoc-rag serve` и `cognidoc-web` по-прежнему работают в терминале.

Пакет экспортирует `defineConfig` и `createLocalLlm`. Задайте локальный HTTP-адрес, модель, `messages: true`, подключите оба транспорта и явно укажите имена моделей в `core.models` и `rag.models`. Задайте `rag.database.searchMode: 'lexical'` для обычного PostgreSQL без векторного расширения. Секреты внутреннего чата нужны только шлюзу.
