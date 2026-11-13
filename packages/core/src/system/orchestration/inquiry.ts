import type { Component, DependencyGraph, FileNode, FileRepresentation } from '../../types';
import { FileStore, type SyncFileReader } from '../being/fileStore';
import { identifiersIn, type SymbolIndex } from '../being/symbolIndex';

/**
 * SystemModel. Материалы под вопрос.
 *
 * Ни одного суждения: собирает то, что нужно прочесть, чтобы ответить.
 * Разделение здесь принципиальное — какие строки относятся к вопросу, решает
 * код по индексу и графу, а что они значат, решает Разрешитель. Если бы
 * материалы выбирала модель, она выбирала бы их из того, что уже знает,
 * то есть из ничего.
 */

export type SourceExcerpt = {
  relPath: string;
  fromLine: number;
  toLine: number;
  /** Зачем этот кусок показан: «объявление estimateTokens». */
  why: string;
  text: string;
};

export type UsageSite = {
  name: string;
  relPath: string;
  line: number;
  text: string;
};

export type InquiryMaterials = {
  /** Выдержки с объявлениями того, о чём спрашивают. */
  excerpts: SourceExcerpt[];
  /** Где это используется — ответ на «где вообще вызывается». */
  usages: UsageSite[];
  /** Назначение и сущности зависимостей: контекст ниже по графу. */
  dependencies: { relPath: string; purpose: string; entities: string[] }[];
  /** Кто зависит от разбираемого файла: контекст выше по графу. */
  dependents: { relPath: string; purpose: string }[];
  /** Внешние пакеты файла: то, что за границей проекта по определению. */
  externals: string[];
  /** Идентификаторы из вопросов, которых в проекте нет вовсе. */
  unknownNames: string[];
  /** Найденное поиском вне кода проекта — контекст, не доказательство. */
  context: { source: string; text: string }[];
};

export type InquiryInput = {
  component: Component;
  representation: FileRepresentation;
  questions: string[];
  /**
   * Адреса, названные тем, кто ставил вопросы: путь к файлу или имя сущности.
   *
   * Отдельно от текста вопроса, потому что природа другая: текст разбирается
   * по словам, а это готовый ответ «куда смотреть». Материалы по ним
   * собираются в первую очередь — они точнее любого совпадения по имени.
   */
  suggested?: string[];
  graph: DependencyGraph;
  fileById: Map<string, FileNode>;
  fileByPath: Map<string, FileNode>;
  componentByFile: Map<string, Component>;
  representations: Map<string, FileRepresentation>;
  index: SymbolIndex;
  store: SyncFileReader;
  excerptLines: number;
  usageLimit: number;
};

/** Сколько объявлений одного имени показывать: одноимённых полей бывает много. */
const MAX_DECLARATIONS_PER_NAME = 2;
/** Потолок на выдержки: контекст модели не резиновый. */
const MAX_EXCERPTS = 12;

export function gatherMaterials(input: InquiryInput): InquiryMaterials {
  const ownPaths = new Set(input.representation.relPaths);

  const excerpts: SourceExcerpt[] = [];
  const usages: UsageSite[] = [];
  const unknownNames: string[] = [];
  const seenExcerpt = new Set<string>();

  const names = new Set(input.questions.flatMap((question) => identifiersIn(question)));

  /**
   * Прямые адреса от того, кто ставил вопросы.
   *
   * Обрабатываются первыми и не считаются «неизвестными»: это не догадка
   * по словам, а указание, где ответ. Если путь назван, но файла нет —
   * он просто не даст выдержки, а не попадёт в список выдуманных имён.
   */
  for (const suggested of input.suggested ?? []) {
    if (excerpts.length >= MAX_EXCERPTS) break;

    const file = input.fileByPath.get(suggested);
    if (!file || ownPaths.has(suggested)) continue;

    const loaded = input.store.load(file);
    if (!loaded) continue;

    const excerpt = readAround(input, suggested, 1, 'указано в вопросе');
    if (!excerpt) continue;

    const key = `${excerpt.relPath}:${excerpt.fromLine}`;
    if (seenExcerpt.has(key)) continue;
    seenExcerpt.add(key);

    excerpts.push(excerpt);
  }

  for (const name of names) {
    const declarations = input.index.declarations.get(name);

    if (!declarations || declarations.length === 0) {
      unknownNames.push(name);
      continue;
    }

    // Объявления вне разбираемого файла: то, чего Инженер не видел.
    // Своё же объявление показывать незачем — файл он уже прочёл целиком.
    const outside = declarations.filter((declaration) => !ownPaths.has(declaration.relPath));

    for (const declaration of outside.slice(0, MAX_DECLARATIONS_PER_NAME)) {
      if (excerpts.length >= MAX_EXCERPTS) break;

      const key = `${declaration.relPath}:${declaration.line}`;
      if (seenExcerpt.has(key)) continue;
      seenExcerpt.add(key);

      const excerpt = readAround(
        input,
        declaration.relPath,
        declaration.line,
        `объявление ${name}`,
      );
      if (excerpt) excerpts.push(excerpt);
    }

    // Использования: только вне самого файла, иначе это пересказ прочитанного.
    for (const usage of input.index.usages.get(name) ?? []) {
      if (ownPaths.has(usage.relPath)) continue;
      if (usages.length >= input.usageLimit * 3) break;
      usages.push({ name, relPath: usage.relPath, line: usage.line, text: usage.text });
    }
  }

  return {
    excerpts,
    usages,
    dependencies: collectDependencies(input),
    dependents: collectDependents(input),
    externals: collectExternals(input),
    unknownNames,
    context: [],
  };
}

/** Кусок файла вокруг строки, с номерами строк — чтобы на него можно было ссылаться. */
function readAround(
  input: InquiryInput,
  relPath: string,
  line: number,
  why: string,
): SourceExcerpt | null {
  const node = input.fileByPath.get(relPath);
  if (!node) return null;

  const loaded = input.store.load(node);
  if (!loaded) return null;

  const lines = loaded.content.split('\n');
  // Объявление интересно вместе с телом, поэтому окно сдвинуто вперёд:
  // назад нужен только контекст, вперёд — сам ответ на вопрос.
  const from = Math.max(1, line - 3);
  const to = Math.min(lines.length, from + input.excerptLines - 1);

  return {
    relPath,
    fromLine: from,
    toLine: to,
    why,
    text: FileStore.withLineNumbers(lines.slice(from - 1, to).join('\n'), from),
  };
}

function collectDependencies(
  input: InquiryInput,
): { relPath: string; purpose: string; entities: string[] }[] {
  const result: { relPath: string; purpose: string; entities: string[] }[] = [];
  const seen = new Set<string>([input.component.id]);

  for (const fileId of input.component.fileIds) {
    for (const dependencyId of input.graph.dependencies.get(fileId) ?? []) {
      const component = input.componentByFile.get(dependencyId);
      if (!component || seen.has(component.id)) continue;
      seen.add(component.id);

      const representation = input.representations.get(component.id);
      if (!representation) continue;

      result.push({
        relPath: representation.relPaths.join(', '),
        purpose: representation.purpose,
        entities: representation.entities.slice(0, 12),
      });
    }
  }

  return result;
}

function collectDependents(input: InquiryInput): { relPath: string; purpose: string }[] {
  const result: { relPath: string; purpose: string }[] = [];
  const seen = new Set<string>([input.component.id]);

  for (const fileId of input.component.fileIds) {
    for (const dependentId of input.graph.dependents.get(fileId) ?? []) {
      const component = input.componentByFile.get(dependentId);
      if (!component || seen.has(component.id)) continue;
      seen.add(component.id);

      const representation = input.representations.get(component.id);
      const node = input.fileById.get(dependentId);
      if (!node) continue;

      result.push({ relPath: node.relPath, purpose: representation?.purpose ?? '' });
    }
  }

  return result;
}

function collectExternals(input: InquiryInput): string[] {
  return [
    ...new Set(
      input.component.fileIds.flatMap((fileId) => input.graph.externals.get(fileId) ?? []),
    ),
  ];
}
