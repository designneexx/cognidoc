import { dirname } from 'node:path';
import type {
  NodeGraph,
  OutputSink,
  PublicationProgress,
  PublishedDocumentation,
} from '@cognidoc/contracts';
import type {
  Being,
  Capability,
  Component,
  DependencyGraph,
  EpistemicVerdict,
  FileRepresentation,
  SynthesisNode,
  Topology,
} from '../../types';
import type { ClaimMetrics } from '../claims';
import type { GenerationMetadata } from '../orchestration/generation';
import type { TracedBoundary } from '../orchestration/run/boundary';
import { renderDocumentation } from './documentation';

/**
 * SystemModel. Сборка представления и его публикация.
 *
 * Результат прогона — один файл данных, а не дерево markdown-страниц.
 * Причина не в экономии места: пока страницы были файлами, у документации
 * было две структуры — каталоги на диске и смысловые категории внутри текста,
 * и они расходились. Навигация шла по первой, а понимание требовало второй.
 * Теперь структура одна, и задаёт её Классификатор, а не раскладка исходников.
 *
 * Сборка (`renderRepresentation`) и запись (`emitRepresentation`) разделены:
 * первая — чистая функция над знанием прогона, вторая отдаёт готовый текст
 * порту. Ядру больше не нужно знать, лежит ли результат на диске или уходит
 * в базу: куда писать, решает тот, кто передал `OutputSink`.
 */

export type EmitInput = {
  nodeGraph?: NodeGraph;
  generation?: GenerationMetadata;
  being: Being;
  topology: Topology;
  graph: DependencyGraph;
  representations: Map<string, FileRepresentation>;
  verdicts: Map<string, EpistemicVerdict>;
  /** Словарь возможностей: он задаёт категории публикации. */
  capabilities: Capability[];
  metrics: ClaimMetrics;
  /** Свёртки групп: из них берутся описания категорий. */
  synthesis: SynthesisNode[];
  /** Обзор от Писателя: единственная проза, попадающая в публикацию целиком. */
  mainDocument: string;
  projectName: string;
  purpose: string;
  /** Переходы между пакетами и сервисами: вкладываются в связи сущностей. */
  boundaries: TracedBoundary[];
};

export type RenderedRepresentation = {
  document: PublishedDocumentation;
  /** Сколько файлов описано. */
  pages: number;
  /** Сколько категорий (возможностей) в публикации. */
  groups: number;
};

export type EmitResult = {
  /** Именно эти байты переданы порту, включая время генерации. */
  content: string;
  rootDir: string;
  documentPath: string;
  pages: number;
  groups: number;
  /** Файл уже существовал и перезаписан. */
  updated: boolean;
};

/**
 * Собирает публикацию из знания прогона. Ничего не пишет и ничего не ждёт.
 *
 * Пустая документация здесь не создаётся: если ни об одном файле ничего не
 * сказано, значит провалился разбор, а не проект оказался пустым. Записать
 * такой результат означало бы выдать отказ за успех, и дальше по цепочке
 * поднялось бы приложение без единой страницы и без объяснения причины.
 */
export function renderRepresentation(input: EmitInput): RenderedRepresentation {
  const componentByFile = new Map<string, Component>();
  for (const component of input.topology.components) {
    for (const fileId of component.fileIds) componentByFile.set(fileId, component);
  }

  const layerOfFile = new Map<string, number>();
  input.topology.layers.forEach((layer, index) => {
    for (const component of layer) {
      for (const fileId of component.fileIds) layerOfFile.set(fileId, index);
    }
  });

  // Только те файлы, о которых авторы что-то сказали. Запрещённые и двоичные
  // сюда не попадают: их не читали, и придумывать за них нечего.
  const documented = input.being.files.filter((file) => {
    const component = componentByFile.get(file.id);
    return component !== undefined && input.representations.has(component.id);
  });

  if (documented.length === 0) {
    throw new Error(
      'Ни один файл не разобран: записывать нечего. Смотрите предупреждения выше — ' +
        'обычно это отказ провайдера на каждом вызове (неверная модель для эндпоинта или ключ).',
    );
  }

  const content = renderDocumentation({
    nodeGraph: input.nodeGraph,
    generation: input.generation,
    documented,
    graph: input.graph,
    capabilities: input.capabilities,
    metrics: input.metrics,
    representations: input.representations,
    verdicts: input.verdicts,
    componentByFile,
    fileById: new Map(input.being.files.map((file) => [file.id, file])),
    layerOfFile,
    synthesis: input.synthesis,
    layerCount: input.topology.layers.length,
    overview: input.mainDocument,
    projectName: input.projectName,
    purpose: input.purpose,
    rootDir: input.being.rootDir,
    boundaries: input.boundaries,
  });

  return {
    document: {
      content,
      projectName: input.projectName,
      pages: documented.length,
      groups: input.capabilities.length,
    },
    pages: documented.length,
    groups: input.capabilities.length,
  };
}

/**
 * Отдаёт готовую документацию порту и сообщает, где она теперь и была ли
 * там раньше. Сбой записи — сбой прогона: документация и есть его результат.
 */
export async function emitRepresentation(
  output: OutputSink,
  input: EmitInput,
  progress?: PublicationProgress,
): Promise<EmitResult> {
  progress?.({ stage: 'render', done: 0, total: 0, message: 'Собираю страницы и связи проекта.' });
  const rendered = renderRepresentation(input);
  let failed = false;
  const receipt = await output.writeDocumentation(
    rendered.document,
    progress &&
      ((event) => {
        if (event.stage === 'failed') failed = true;
        progress(event);
      }),
  );
  if (!failed)
    progress?.({
      stage: 'done',
      done: 0,
      total: 0,
      message: `Сохранено страниц — ${rendered.pages}.`,
    });

  return {
    content: rendered.document.content,
    rootDir: dirname(receipt.location),
    documentPath: receipt.location,
    pages: rendered.pages,
    groups: rendered.groups,
    updated: receipt.updated ?? false,
  };
}
