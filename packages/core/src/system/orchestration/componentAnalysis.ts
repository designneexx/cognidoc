import { engineerMergeSpec, engineerSpec, type UsedDeclaration } from '../../authors/engineer';
import { methodologistSpec } from '../../authors/methodologist';
import { consult, consultOrFallback, type AuthorContext } from '../../authors/types';
import type { Being, Component, DependencyGraph, FileNode, FileRepresentation } from '../../types';
import { FileStore, type SyncFileReader } from '../being/fileStore';
import type { SymbolIndex } from '../being/symbolIndex';
import { step } from '../io/logger';
import { shouldEscalate } from './convergence';
import { runPool, successes } from './scheduler';
import { fitSourcePieces } from './sourceBudget';

/**
 * SystemModel. Разбор одной компоненты Инженером (фаза 3).
 *
 * Перенесено из дирижёра без изменения логики: дирижёр решает, когда
 * разбирать, а здесь — что именно показать Инженеру и когда звать Методолога.
 */

export type AnalysisDeps = {
  being: Being;
  store: SyncFileReader;
  graph: DependencyGraph;
  fileById: Map<string, FileNode>;
  componentByFile: Map<string, Component>;
  representations: Map<string, FileRepresentation>;
  index: SymbolIndex;
};

/** Сколько объявлений зависимостей показывать Инженеру: контекст, а не справочник. */
const USED_DECLARATIONS_LIMIT = 24;

/**
 * Что объявлено в файлах, которые разбираемый код импортирует.
 *
 * Добывается кодом: индекс уже знает имена и строки объявлений, граф — кто кого
 * импортирует. Отсюда Инженер получает сигнатуру вызываемого вместо догадки
 * о ней, и вопросов «что делает эта функция» становится меньше ещё до того,
 * как их придётся разрешать отдельной фазой.
 *
 * Отбор намеренный: сначала то, что объявлено в прямых зависимостях, затем —
 * остальное объявленное, что встретилось в коде. Порядок задан графом,
 * а не алфавитом.
 */
function declarationsUsedBy(
  nodes: FileNode[],
  deps: AnalysisDeps,
  limit: number,
): UsedDeclaration[] {
  const ownIds = new Set(nodes.map((node) => node.id));

  const directTargets = new Set<string>();
  for (const node of nodes) {
    for (const targetId of deps.graph.dependencies.get(node.id) ?? []) {
      if (!ownIds.has(targetId)) directTargets.add(targetId);
    }
  }

  const result: UsedDeclaration[] = [];
  const seen = new Set<string>();

  for (const targetId of directTargets) {
    const file = deps.fileById.get(targetId);
    if (!file || file.isBinary) continue;

    const loaded = deps.store.load(file);
    if (!loaded) continue;

    const lines = loaded.content.split('\n');

    for (const [name, declarations] of deps.index.declarations) {
      if (result.length >= limit) return result;

      const here = declarations.find((item) => item.relPath === file.relPath);
      if (!here || seen.has(`${file.relPath}:${here.line}:${name}`)) continue;

      seen.add(`${file.relPath}:${here.line}:${name}`);
      result.push({
        name,
        kind: kindOfDeclaration(here.text),
        relPath: here.relPath,
        fromLine: here.line,
        toLine: here.line,
        declaration: (lines[here.line - 1] ?? here.text).trim().slice(0, 160),
      });
    }
  }

  return result;
}

/** Вид объявления по строке: словарь нужен для чтения, не для логики. */
function kindOfDeclaration(text: string): string {
  const trimmed = text.trim();

  if (/^(export\s+)?(default\s+)?(abstract\s+)?(async\s+)?function\b/.test(trimmed))
    return 'функция';
  if (/^(export\s+)?(default\s+)?(abstract\s+)?class\b/.test(trimmed)) return 'класс';
  if (/^(export\s+)?(interface|type)\b/.test(trimmed)) return 'тип';
  if (/^(export\s+)?(const|let|var)\b/.test(trimmed)) return 'значение';
  if (/^\s*(def|func|fn)\b/.test(trimmed)) return 'функция';

  return 'объявление';
}

export async function analyseComponent(
  ctx: AuthorContext,
  component: Component,
  deps: AnalysisDeps,
  additionalContext?: string,
): Promise<FileRepresentation> {
  const nodes = component.fileIds
    .map((id) => deps.fileById.get(id))
    .filter((node): node is FileNode => node !== undefined && !node.isBinary);

  const relPaths = nodes.map((node) => node.relPath);

  // Контекст зависимостей: то, что уже разобрано, и только оно.
  // Порядок слоёв гарантирует, что нужное к этому моменту готово.
  const dependencySummaries: { relPath: string; purpose: string }[] = [];
  const seenComponents = new Set([component.id]);

  for (const node of nodes) {
    for (const dependencyId of deps.graph.dependencies.get(node.id) ?? []) {
      const dependencyComponent = deps.componentByFile.get(dependencyId);
      if (!dependencyComponent || seenComponents.has(dependencyComponent.id)) continue;
      seenComponents.add(dependencyComponent.id);

      const representation = deps.representations.get(dependencyComponent.id);
      if (!representation) continue;

      dependencySummaries.push({
        relPath: representation.relPaths.join(', '),
        purpose: representation.purpose,
      });
    }
  }

  const externals = [...new Set(nodes.flatMap((node) => deps.graph.externals.get(node.id) ?? []))];

  const usedDeclarations = declarationsUsedBy(nodes, deps, USED_DECLARATIONS_LIMIT);

  // Куски: один файл целиком — один кусок, что и происходит в большинстве случаев.
  let pieces: { label: string; text: string }[] = [];
  for (const node of nodes) {
    const loaded = deps.store.load(node);
    if (!loaded) continue;

    const chunks = deps.store.chunk(loaded);
    for (const chunk of chunks) {
      pieces.push({
        label:
          chunks.length > 1
            ? `${node.relPath} (часть ${chunk.index + 1} из ${chunk.total}, строки ${chunk.fromLine}-${chunk.toLine})`
            : node.relPath,
        text: `=== ${node.relPath} ===\n${FileStore.withLineNumbers(chunk.text, chunk.fromLine)}`,
      });
    }
  }

  pieces = fitSourcePieces(
    pieces,
    ctx.config.contextTokens,
    ctx.config.budget,
    ctx.config.models?.heavy ?? ctx.config.models?.fast,
  );
  if (pieces.length === 0) {
    throw new Error(`Компонента ${relPaths.join(', ')} не содержит читаемого текста`);
  }

  const base = {
    relPaths,
    isCycle: component.isCycle,
    dependencies: dependencySummaries,
    usedDeclarations,
    externals,
  };

  const runEngineer = async (
    guidingQuestions: string[],
  ): Promise<Omit<FileRepresentation, 'componentId' | 'relPaths'>> => {
    // Всё влезает разом — один заход. Так почти всегда.
    if (pieces.length === 1) {
      return consult(ctx, engineerSpec, {
        ...base,
        source: pieces[0]!.text,
        guidingQuestions,
        ...(additionalContext ? { additionalContext } : {}),
      });
    }

    // Не влезло: разбираем по кускам и сводим отдельным заходом.
    const partResults = await runPool(pieces, ctx.config.concurrency, (piece) =>
      consult(ctx, engineerSpec, {
        ...base,
        source: piece.text,
        chunkNote: `Это часть большого файла: ${piece.label}. Суди только о ней.`,
        guidingQuestions,
        ...(additionalContext ? { additionalContext } : {}),
      }),
    );

    const parts = successes(partResults);
    if (parts.length === 0) throw new Error(`Ни одна часть ${relPaths.join(', ')} не разобрана`);
    if (parts.length === 1) return parts[0]!;

    return mergeParts(ctx, relPaths.join(', '), parts);
  };

  let result = await runEngineer([]);
  let escalated = false;

  // Эскалация к Методологу: только если инженер сам признал, что не понял.
  const primary = nodes[0];
  if (primary) {
    const decision = shouldEscalate(ctx.config, primary, result, false);

    if (decision.escalate) {
      const loaded = deps.store.load(primary);
      const head = loaded
        ? FileStore.withLineNumbers(loaded.content.split('\n').slice(0, 80).join('\n'))
        : '';

      step(`Методолог вызван для ${primary.relPath}: ${decision.reason}`);

      const guidance = await consultOrFallback(
        ctx,
        methodologistSpec,
        {
          relPath: primary.relPath,
          ext: primary.ext,
          head,
          lineCount: loaded?.lineCount ?? 0,
          externals,
          reason: decision.reason,
          previousQuestions: result.openQuestions.map((item) => item.question),
        },
        { questions: [], startWith: '', reason: '' },
      );

      if (guidance.questions.length > 0) {
        const second = await runEngineer(guidance.questions);
        // Второй заход принимаем, только если он и правда лучше первого.
        if (second.confidence >= result.confidence) result = second;
        escalated = true;
      }
    }
  }

  return {
    componentId: component.id,
    relPaths,
    ...result,
    escalated,
  };
}

/** Попарное сведение не отправляет все отчёты большого файла одним запросом. */
async function mergeParts(
  ctx: AuthorContext,
  relPath: string,
  parts: Omit<FileRepresentation, 'componentId' | 'relPaths'>[],
): Promise<Omit<FileRepresentation, 'componentId' | 'relPaths'>> {
  let current = parts;
  while (current.length > 1) {
    const next: typeof current = [];
    for (let index = 0; index < current.length; index += 2) {
      const pair = current.slice(index, index + 2);
      next.push(
        pair.length === 1
          ? pair[0]!
          : await consult(ctx, engineerMergeSpec, { relPath, parts: pair }),
      );
    }
    current = next;
  }
  return current[0]!;
}
