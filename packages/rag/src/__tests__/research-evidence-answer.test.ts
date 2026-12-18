import { contextInputTokens, estimateContextMessagesTokens } from '@cognidoc/contracts';
import { describe, expect, it, vi } from 'vitest';
import { writeSingle } from '../chat/stages/write';
import { createState } from '../chat/state';
import { loadRagConfig } from '../config';
import type { CorpusPage, CorpusSource, ResearchEvidence } from '../corpus/types';
import type { CompleteParams, Llm } from '../llm';

const PACKAGES = [
  'apply',
  'cli',
  'config',
  'contracts',
  'core',
  'doc-mcp-plugin',
  'rag',
  'vscode-apply',
  'web-docs',
];
const CHOSEN_LINE = "export const ENABLED_MODE = 'isolated';";

function pageOf(name: string): CorpusPage {
  const path = `packages/${name}/src/index.ts`;
  const lines = Array.from({ length: 1800 }, () => '// Вспомогательная реализация модуля');
  if (name === 'core') lines[900] = CHOSEN_LINE;
  return {
    path,
    title: name,
    summary: `Реализация ${name}`,
    text: 'Исходник прочитан; подробный авторский разбор не выполнялся.',
    brief: `Реализация ${name}`,
    raw: lines.join('\n'),
    rawState: 'ok',
    nodes: [],
    capabilities: [],
    kind: 'page',
  };
}

function evidenceOf(pages: CorpusPage[]): ResearchEvidence {
  return {
    findings: pages.map((page) => ({
      text: `НАЙДЕНО_${page.title}: описание публичного сценария пакета.`,
      sources: [page.path],
    })),
    fileDescriptions: pages.map((page) => ({
      path: page.path,
      description:
        `ЗАМЕТКА_${page.title}: ` + 'Назначение и ограничения текущего сценария. '.repeat(30),
    })),
    excerpts: [
      { path: 'packages/core/src/index.ts', fromLine: 901, toLine: 901, text: CHOSEN_LINE },
    ],
  };
}

describe('передача исследования в окончательный ответ', () => {
  it('сохраняет заметки всех девяти пакетов и выбранную строку в пределах окна 32K', async () => {
    const pages = PACKAGES.map(pageOf);
    const source: CorpusSource = {
      pages,
      research: evidenceOf(pages),
      lines: vi.fn(() => []),
      slice: vi.fn(() => ''),
    };
    const requests: CompleteParams[] = [];
    const llm: Llm = {
      complete: vi.fn(),
      completeFull: vi.fn(),
      stream: vi.fn(async (request, emit) => {
        requests.push(request);
        emit('Инструкции по пакетам готовы.');
        return { text: 'Инструкции по пакетам готовы.', stop: 'stop' as const };
      }),
    };
    const question = `Напиши SKILLS для пакетов: ${PACKAGES.map((name) => `packages/${name}`).join(' ')}`;
    const result = await writeSingle({
      state: createState({ question, ask: question, normalised: false, maxSectionPages: 9 }),
      pages,
      source,
      inventory: pages.map((page) => page.path).join('\n'),
      history: [],
      llm,
      config: loadRagConfig({
        contextTokens: 32768,
        contextCharBudget: 60000,
        fastContextChars: 28000,
      }),
      allSelected: true,
      mode: 'chat',
      emit: () => {},
    });

    expect(requests).toHaveLength(1);
    const messages = requests[0]!.messages;
    const material = messages.at(-1)!.content;
    for (const page of pages) {
      expect(material).toContain(`Вывод исследователя (${page.path}):\nНАЙДЕНО_${page.title}`);
      expect(material).toContain(`Заметка исследователя о ${page.path}:\nЗАМЕТКА_${page.title}`);
    }
    expect(material).toContain(
      'Заметки — выводы модели по указанным источникам, а не независимая проверка.',
    );
    expect(material).toContain(
      `Выбранный исходник packages/core/src/index.ts:901-901:\n901: ${CHOSEN_LINE}`,
    );
    // В обычной нарезке нет лексического совпадения с вопросом: строку сохраняет именно inspect.
    expect(material.split('ПОДРОБНОСТИ ОТОБРАННЫХ ЕДИНИЦ:')[1]).not.toContain(CHOSEN_LINE);
    expect(
      messages.reduce((total, message) => total + message.content.length, 0),
    ).toBeLessThanOrEqual(60000);
    expect(estimateContextMessagesTokens(messages)).toBeLessThanOrEqual(contextInputTokens(32768));
    expect(result.text).toBe('Инструкции по пакетам готовы.');
    expect(llm.complete).not.toHaveBeenCalled();
    expect(llm.completeFull).not.toHaveBeenCalled();
    expect(source.lines).not.toHaveBeenCalled();
    expect(source.slice).not.toHaveBeenCalled();
  });
});
