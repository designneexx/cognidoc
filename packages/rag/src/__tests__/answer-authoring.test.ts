import { describe, expect, it, vi } from 'vitest';
import { writeSingle } from '../chat/stages/write';
import { createState } from '../chat/state';
import { loadRagConfig } from '../config';
import type { CorpusPage } from '../corpus/types';
import type { CompleteParams, Llm } from '../llm';

const packages = [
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
const paths = packages.map((name) => `packages/${name}`);
const pages: CorpusPage[] = packages.map((name) => ({
  path: `packages/${name}/package.json`,
  title: name,
  summary: `Пакет ${name}`,
  text: `Манифест пакета ${name}`,
  brief: name,
  raw: JSON.stringify({ name: `@cognidoc/${name}` }),
  rawState: 'ok',
  nodes: [],
  capabilities: [],
  kind: 'page',
}));

async function request(question: string, mode: 'chat' | 'short'): Promise<CompleteParams> {
  let captured: CompleteParams | undefined;
  const llm: Llm = {
    complete: vi.fn(),
    completeFull: vi.fn(),
    stream: vi.fn(async (params) => {
      captured = params;
      return { text: 'Ответ', stop: 'stop' as const };
    }),
  };
  await writeSingle({
    state: createState({ question, ask: question, normalised: false, maxSectionPages: 10 }),
    pages,
    source: { pages, lines: () => [], slice: () => '' },
    inventory: paths.join('\n'),
    history: [],
    llm,
    config: loadRagConfig({ contextTokens: 32_768 }),
    mode,
    allSelected: true,
    emit: () => {},
  });
  if (!captured) throw new Error('Ответчик не вызван');
  return captured;
}

describe('инструкции ответчика для подготовки документов', () => {
  it.each(['chat', 'short'] as const)(
    '%s: передаёт запрос всех девяти навыков без запрета на подготовку текста',
    async (mode) => {
      const question = `Напиши SKILLS для каждого из существующих пакетов: ${paths.join(' ')}`;
      const params = await request(question, mode);
      const system = params.messages.find((message) => message.role === 'system')?.content ?? '';
      expect(params.messages.at(-1)?.content).toContain(question);
      paths.forEach((path) => expect(params.messages.at(-1)?.content).toContain(path));
      expect(system).toContain('верни готовый текст прямо в ответе');
      expect(system).toContain('подготовь материал для каждого');
      expect(system).toContain('полнот');
      expect(system).not.toContain('не составляй план и не описывай');
    },
  );

  it.each(['chat', 'short'] as const)(
    '%s: сохраняет границу записи файлов при явном запросе применения',
    async (mode) => {
      const question = 'Создай и сохрани packages/apply/SKILL.md в репозитории.';
      const params = await request(question, mode);
      const system = params.messages.find((message) => message.role === 'system')?.content ?? '';
      expect(params.messages.at(-1)?.content).toContain(question);
      expect(system).toContain('Направляй в Планировщик правок, только если');
      expect(system).toContain('создать, сохранить или удалить файлы в репозитории');
      expect(system).toContain('Не утверждай, что файлы записаны или изменения применены');
    },
  );
});
