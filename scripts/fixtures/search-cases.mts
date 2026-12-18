/** Relevance labels are reviewed source locations, independent of either search algorithm. */
export const searchCases = [
  {
    id: 'pause',
    question: 'Как временно заморозить исследование и затем продолжить с того же места?',
    relevant: ['packages/rag/src/chat/control.ts'],
  },
  {
    id: 'cancel',
    question: 'Почему после нажатия Остановить запрос к модели продолжает выполняться?',
    relevant: ['packages/rag/src/chat/control.ts', 'packages/rag/src/llm.ts'],
  },
  {
    id: 'reuse',
    question:
      'Как не отправлять повторно модели модуль, который уже был изучен в прошлом разговоре?',
    relevant: [
      'packages/rag/src/research/cache.ts',
      'packages/rag/src/index-store/research-store.ts',
    ],
  },
  {
    id: 'json',
    question:
      'Модель вернула объект с висячей запятой. Где его чинят и как отличают от оборванного ответа?',
    relevant: ['packages/core/src/system/io/json.ts'],
  },
  {
    id: 'config-root',
    question:
      'Запускаю из подпапки. Где ищется конфигурация и относительно чего считается каталог проекта?',
    relevant: [
      'packages/config/src/find.ts',
      'packages/config/src/validate.ts',
      'packages/config/src/index.ts',
    ],
  },
  {
    id: 'generate',
    question: 'Какой командой быстро построить документацию проекта?',
    relevant: ['package.json', 'packages/cli/src/cli.ts'],
  },
  {
    id: 'mcp-output',
    question: 'Почему диагностическая строка в стандартном выводе отключает клиента MCP?',
    relevant: ['packages/doc-mcp-plugin/src/logger.ts'],
  },
  {
    id: 'window',
    question:
      'Как помещается запрос в окно 32K, если есть длинная история, инструкции и резерв для ответа?',
    relevant: [
      'packages/contracts/src/context-window.ts',
      'packages/rag/src/chat/stages/budget.ts',
    ],
  },
  {
    id: 'sessions',
    question: 'Как сохранять разные разговоры и не смешивать историю при переключении чата?',
    relevant: [
      'packages/web-docs/src/ask/sessions.ts',
      'packages/web-docs/src/ask/sessionStorage.ts',
    ],
  },
  {
    id: 'publication',
    question:
      'Как сохранить предыдущую рабочую документацию, если создание нового поискового индекса завершилось ошибкой?',
    relevant: ['packages/rag/src/index-store/sync.ts', 'packages/rag/src/index-store/publish.ts'],
  },
  {
    id: 'patch',
    question: 'Что произойдёт, если заменяемый участок встречается в файле несколько раз?',
    relevant: ['packages/apply/src/patch.ts'],
  },
  {
    id: 'handoff',
    question:
      'В журнале видны прочитанные файлы, но финальная модель говорит, что нужных сведений нет. Где теряется материал?',
    relevant: ['packages/rag/src/research/material.ts', 'packages/rag/src/chat/stages/write.ts'],
  },
  {
    id: 'identifier',
    question: 'Где определена createResearchControl?',
    relevant: ['packages/rag/src/chat/control.ts'],
  },
  {
    id: 'path',
    question: 'packages/config/src/validate.ts',
    relevant: ['packages/config/src/validate.ts'],
  },
];
