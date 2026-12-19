---
name: core
description: Разработка и диагностика генератора Cognidoc — этапы анализа, выборочный разбор исходников, провайдеры LLM, бюджет контекста и проверка структурированных ответов. Используй для изменений packages/core и его программного API.
---

# Ядро Cognidoc

`@cognidoc/core` соединяет детерминированный разбор исходников с авторскими LLM-этапами и формирует документацию. Начинай с пути выполнения, затронутого задачей; полный прогон проекта нужен не для каждой проверки.

## Выбор точки входа

| Задача                                      | Где смотреть                                                                                                           |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Программный запуск, внешние порты           | [src/index.ts](src/index.ts), [контракты портов](../contracts/src/ports.ts)                                            |
| Порядок фаз, различия `fast` / `full`       | [conductor.ts](src/system/orchestration/conductor.ts), модули [run](src/system/orchestration/run)                      |
| Разбор нескольких выбранных файлов для Вики | [selected.ts](src/system/orchestration/selected.ts)                                                                    |
| Параметры и выбор моделей для ролей         | [config.ts](src/config.ts)                                                                                             |
| Транспорт, отмена и расход токенов          | [provider.ts](src/llm/provider.ts), [openaiProvider.ts](src/llm/openaiProvider.ts)                                     |
| Подготовка промпта и повторы автора         | [authors/types.ts](src/authors/types.ts), [inputBudget.ts](src/authors/inputBudget.ts)                                 |
| JSON / XTXT и проверка формы                | [json.ts](src/system/io/json.ts), [xtxt.ts](src/system/io/xtxt.ts)                                                     |
| Идентичность и публикация результата        | [generation.ts](src/system/orchestration/generation.ts), [publication.ts](src/system/orchestration/run/publication.ts) |

## Контракты запуска и анализа

- Для встраивания используй `generate`: он возвращает `ConductorResult` и пробрасывает ошибки. `run` — обёртка для CLI: она логирует сбой и устанавливает `process.exitCode = 1`.
- `fast` всё ещё выполняет инвентаризацию и общие авторские этапы. Он использует подготовленные представления вместо полного анализа слоёв; это не режим короткого ответа Вики.
- `analyseSelectedFiles` читает только `paths` и явно переданные `contextPaths`. Он не запускает общий `conduct`, глобальный синтез и публикацию проекта. Сохраняй эту границу при подключении нового анализа к RAG.
- Факты о структуре и связях формируют системные модули. Выводы авторов проходят отдельную проверку; отсутствие найденных связей не доказывает, что публичный экспорт не используется.
- Для дискового `generate` действует [блокировка генерации](src/system/orchestration/generationLock.ts). Пользовательский `FileSource` обрабатывается отдельной веткой; не добавляй к ней обязательную проверку локального каталога.

## Публикация

На фазе 14 [журнал](src/system/io/publicationProgress.ts) получает события
от порта записи. [Файловый порт](src/system/io/fsOutputSink.ts) сообщает байты
после записи, 100% файла — после замены. Ошибка публикации в базе может
оставить готовый JSON на диске. Проверяй её отдельно от завершения всей фазы
в [emitRepresentation](src/system/emit/representation.ts). Для проверки запусти
`npx vitest run packages/core/src/__tests__/fsOutputSink.test.ts packages/core/src/__tests__/publicationProgress.test.ts`.

## Узловая генерация

После инвентаризации явный `--node-graph` направляет запуск в [pipeline.ts](src/system/nodeGraph/pipeline.ts).
В обоих режимах [отбор](src/system/nodeGraph/selection.ts) назначает роли до вызова
Инженера. Самостоятельный запрос получают только `primary`. Проверяй
[тестовые сценарии](src/system/nodeGraph/testCorpus.ts) отдельно от рабочих
потребителей и сигналов протоколов. При разборе расходов сравнивай
`03-node-selection.json`, `04-node-research.json` и `14-node-metrics.json`
одного прогона. Различай отобранные узлы, вызовы, повторы и кэш. Сверяй правила
извлечения с [кэшем синтаксиса](src/system/nodeGraph/structureCache.ts), а версии
ролей и правил генерации с [проверкой актуальности](src/system/orchestration/generation.ts).
Проверяй [разрешение ссылок](src/system/nodeGraph/resolve.ts) отдельно от
[оценки гипотез](src/system/nodeGraph/evidence.ts). След проверки до фильтра
публикации сохраняется в `09-node-verification`. Критик проверяет найденные
связи до Инженера и отдельно оценивает предложения Разрешителя в общей квоте.
Для изменений контекста сверяй [цитаты употреблений](src/system/nodeGraph/usage.ts),
[сведения о модуле](src/system/nodeGraph/moduleContext.ts) и
[отбор соседей и второго шага](src/system/nodeGraph/scenario.ts). Проверяй
одновременно промпт, итоговую карточку, её `sources` и `usages` страницы.
Для интеграционной проверки
запусти `npx vitest run packages/core/src/__tests__/node- packages/rag/src/__tests__/node-graph.test.ts`.
Подробности есть в [отчёте](../../NODE_GRAPH.md).

## Исследование выбранного узла

[prepareNodeFocus](src/system/nodeGraph/focus.ts) отбирает пути по опубликованным
связям, проверяет содержимое и возвращает отпечаток. Вызывай `materialize()`
только при промахе кэша. Функция заново разрешает объявления, потребителей и
тесты по выбранным исходникам. Перед записью статьи проверь `current()`.
При изменении отбора запусти [тесты адресного контекста](src/__tests__/node-focus.test.ts).

Для «Визуализации» [researchNode](src/system/orchestration/researchNode.ts)
получает один `AtomicNode` и подготовленный материал с пронумерованными строками
вида `12| код`. Общий обход и публикация здесь не запускаются.
Проверяй [шесть авторов](src/authors/nodeResearch.ts) в связке. Критик сверяет
смысл, ядро ищет дословную цитату в исходниках. Отклонённые тезисы не передаются
Методологу и Писателю. Незавершённый ответ должен прервать исследование.
При изменении правил статьи обнови `NODE_RESEARCH_VERSION` для инвалидации в RAG.
Проверка — `npx vitest run packages/core/src/__tests__/node-research.test.ts`.

## Провайдер и контекст

В [src/index.ts](src/index.ts) `settings.llm` и `settings.customLlm` объединяются с портами, заменяя соответствующие поля. Явный аргумент `provider` исключает эти настройки. В `createProvider` порядок выбора: внутренний `config.provider`, внешний `llm`, `customLlm`, встроенный OpenAI. В `dryRun` используется заглушка независимо от транспорта.

При пользовательском транспорте entrypoint выставляет `useCache: false`: ключи стандартного файлового кэша не умеют надёжно различать функции провайдеров. Явный `ports.cache` подключается отдельно в [run/context.ts](src/system/orchestration/run/context.ts); проверяй его политику отдельно. Не возвращай переиспользование ответов без решения вопроса идентичности.

Для небольшой модели задавай `core.contextTokens` по реальному окну. Проверяй весь запрос через [contextWindow.ts](src/llm/contextWindow.ts): системные инструкции и резерв ответа тоже занимают место. `chunkChars` и `maxFileChars` ограничивают материал, `tokenBudget` — суммарный расход прогона; это разные ограничения. Уменьшение параллельности не уменьшает отдельный запрос.

При изменении промпта или роли проверь подготовку входа в `authors/inputBudget.ts`, а не только размер исходника. Для регрессии 32K используй ограниченное окно и отличимые сведения в разных частях материала, чтобы тест обнаруживал потерю содержания.

## Разбор ответа и актуальность документации

- `extractJson` сначала пробует обычный разбор, затем восстановление синтаксиса. Различай пустой ответ, прозу без JSON, незакрытую структуру и невосстановимое повреждение.
- Успешное восстановление не заменяет проверку `Shape`. Повторы и окончательный неуспех обрабатываются в `authors/types.ts`; `maxRetries` включает первую попытку.
- `responseFormat: 'xtxt'` выбирается настройкой, а не включается автоматически после ошибки JSON. Проверяй транспорт и валидатор вместе.
- Метаданные `complete`, `dryRun`, `customProvider` и отпечатки участвуют в решении о повторном использовании документации. Сбой автора не должен превращаться в готовый полный снимок.
- При изменении семантики конвейера или его промптов оцени необходимость обновления `GENERATION_RULES_VERSION` в `generation.ts`: сохранённые результаты должны отличаться от результатов новых правил.

## Проверка изменений

Все команды ниже выполняются из корня репозитория. Выбери проверки по изменённому контракту:

| Область                                     | Тесты в `packages/core/src/__tests__`                                                                                                                                                                              |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Режимы и оркестрация                        | [generation-modes.test.ts](src/__tests__/generation-modes.test.ts), [conductor.test.ts](src/__tests__/conductor.test.ts)                                                                                           |
| Выбранные файлы, ограничения путей и отмена | [selected-analysis.test.ts](src/__tests__/selected-analysis.test.ts)                                                                                                                                               |
| Окно модели                                 | [small-context.test.ts](src/__tests__/small-context.test.ts), [contextWindow.test.ts](src/__tests__/contextWindow.test.ts)                                                                                         |
| Формат ответа                               | [jsonRepair.test.ts](src/__tests__/jsonRepair.test.ts), [jsonClassifierRecovery.test.ts](src/__tests__/jsonClassifierRecovery.test.ts), [authorResponseFormat.test.ts](src/__tests__/authorResponseFormat.test.ts) |

Пример для изменения бюджета:

```sh
npx vitest run packages/core/src/__tests__/small-context.test.ts packages/core/src/__tests__/contextWindow.test.ts
npm run tsc --workspace @cognidoc/core -- --noEmit
npm run build --workspace @cognidoc/core
```

Живой быстрый прогон запускается корневым `npm run generate:jsdoc`. У него есть хуки сборки, индексации и запуска сервисов — учитывай их при выборе проверки. Актуальные команды заданы в [корневом package.json](../../package.json); пакетные `start` и `dry` не используй как универсальные команды запуска без проверки их путей.
