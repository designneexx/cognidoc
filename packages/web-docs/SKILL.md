---
name: web-docs
description: Разрабатывай и проверяй веб-интерфейс Cognidoc — отдельные чаты, потоковые ответы Вики, управление исследованием, планы правок и граф прочитанных файлов.
---

# Веб-интерфейс Cognidoc

`@cognidoc/web-docs` — React/Vite-приложение. Выбирай маршрут по изменяемому поведению; не начинай с чтения всех компонентов.

## Где менять

| Задача                                                     | Начальные файлы                                                                                                                                                              |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Переключение, закрепление, удаление и восстановление чатов | [App.tsx](src/App.tsx), [Sidebar.tsx](src/components/Sidebar.tsx), [sessions.ts](src/ask/sessions.ts), [sessionStorage.ts](src/ask/sessionStorage.ts)                        |
| Отправка вопроса, пауза, продолжение, остановка            | [AskWiki.tsx](src/components/AskWiki.tsx), [chat.ts](src/ask/chat.ts), [lifecycle.ts](src/ask/lifecycle.ts)                                                                  |
| Приходящий текст, окончательный ответ, сводка и разделы    | [answerStream.ts](src/ask/answerStream.ts), [AskParts.tsx](src/components/AskParts.tsx), [AnswerSections.tsx](src/components/AnswerSections.tsx)                             |
| Фокус исследования и оценка ответа                         | [ResearchQuestions.tsx](src/components/ResearchQuestions.tsx), [AnswerActions.tsx](src/components/AnswerActions.tsx), [questions.ts](src/ask/questions.ts)                   |
| Граф ответа и подписи узлов                                | [researchGraph.ts](src/ask/researchGraph.ts), [AnswerGraph3D.tsx](src/components/AnswerGraph3D.tsx), [answerGraphPresentation.ts](src/components/answerGraphPresentation.ts) |
| План правок и сравнение файлов                             | [api.ts](src/ask/api.ts), [planConversation.ts](src/ask/planConversation.ts), [DiffView.tsx](src/components/DiffView.tsx)                                                    |
| Обновление документации и ссылки на исходники              | [doc.ts](src/docs/doc.ts), [SourceLink.tsx](src/components/SourceLink.tsx)                                                                                                   |

При изменении сетевого события сверяй клиентский тип из `ask/chat.ts` с [событиями RAG](../rag/src/chat/events.ts) и соответствующим серверным обработчиком. Вопрос отправляется POST-запросом с SSE-ответом; обычный `EventSource` не заменяет этот транспорт.

## Контракты интерфейса

- Режим принадлежит чату и задаётся при создании: [modes.ts](src/ask/modes.ts). История и черновик адресуются `chat.id`. Переключение активного чата сохраняет контроллеры остальных разговоров смонтированными; удаление вызывает disposer, чтобы остановить работу удалённого чата. Запоздалое событие не должно создавать его заново.
- Пауза и продолжение — команды серверу, сохраняющие соединение. При обычной кнопке остановки `controlRun` прерывает локальный поток после серверного состояния `cancelled`; ответ `completed` нужно дочитать. Терминальное состояние не откатывается поздним ответом управления.
- `answer-done` заменяет предварительно накопленный текст: после дочитывания сервер может переписать ответ. `answer-summary` хранится отдельно. Поток, закрывшийся без `done`, не считается успешно завершённым.
- Восстановленная из браузера незавершённая реплика сохраняет полученный текст, но помечается прерванной. Не изображай восстановленное SSE-соединение активным; продолжение выполняется новым вопросом. Ошибка сохранения истории не должна молча стирать текущий разговор.
- Граф строится по фактическим событиям чтения текущего ответа. Номер узла — порядок первого чтения; раунд исследования — другое поле. Повторное чтение обновляет описание без второго узла. [ProjectGraph3D.tsx](src/components/ProjectGraph3D.tsx) сейчас отображает граф ответа, а не сканирует весь проект. Текстовый список должен оставаться доступным при отказе WebGL.
- Документация загружается через `/api/documentation`, не импортируется в JS-бандл. Ссылки на исходники используют корень, сообщённый сервером; не подставляй путь рабочей машины в клиентский код.

## Визуализация

Маршрут `/visualization` живёт рядом с чатами. Контроллеры разговоров остаются
смонтированными. [Навигатор](src/components/Visualization.tsx) и лениво загружаемый
[3D-граф](src/components/AllProjectGraph.tsx) используют [общую модель](src/components/projectGraphModel.ts)
из `nodeGraph` опубликованного документа. Нажатия на пакеты и файлы меняют уровень.
При выборе сущности передавай её точный `AtomicNode.id` вместе с `generatedAt`.

[Панель исследования](src/components/NodeResearchPanel.tsx) подписывается на
`POST /api/node-research`. Сверяй [клиент](src/ask/nodeResearch.ts) с
[обработчиком](../rag/src/research/nodeRoutes.ts). При обрыве повторяется тот же
запрос. Подписка старого узла закрывается при переключении. Полным документом
считается только Markdown из события `done` с совпадающим идентификатором.
Проверь [визуализацию](src/__tests__/visualization.test.tsx) и
[переходы между режимами](src/__tests__/wiki-routes.test.tsx).

## Запуск и проверка

Команды ниже выполняются из корня монорепозитория. [vite.config.ts](vite.config.ts) задаёт dev-прокси `/api`; для живого диалога нужны отдельно работающий RAG API и настроенная модель.

```sh
npm run dev --workspace @cognidoc/web-docs
npm run docs:api
npm run build --workspace @cognidoc/web-docs
```

Выбирай существующие проверки по изменению:

- Чаты и управление: [chat-sessions.test.ts](src/__tests__/chat-sessions.test.ts), [chat-lifecycle.test.ts](src/__tests__/chat-lifecycle.test.ts), [wiki-routes.test.tsx](src/__tests__/wiki-routes.test.tsx).
- Поток и представление: [answer-stream.test.ts](src/__tests__/answer-stream.test.ts), [answer-sections.test.tsx](src/__tests__/answer-sections.test.tsx), [research-questions.test.tsx](src/__tests__/research-questions.test.tsx).
- Граф и обновление данных: [research-graph.test.ts](src/__tests__/research-graph.test.ts), [answer-graph-ui.test.tsx](src/__tests__/answer-graph-ui.test.tsx), [documentation-refresh.test.ts](src/__tests__/documentation-refresh.test.ts).

```sh
npx vitest run packages/web-docs/src/__tests__ --maxWorkers=2
npm run lint:check --workspace @cognidoc/web-docs
```

Для визуального изменения проверь затронутый сценарий в браузере: текст при поступлении событий, переключение чатов и узкую ширину, если они относятся к правке. Модульные тесты не проверяют фактическое размещение элементов или доступность WebGL.
