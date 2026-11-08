import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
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
import { DOCUMENTATION_FILE, renderDocumentation } from './documentation';
import { REPRESENTATION_DIR } from './paths';

/**
 * SystemModel. Запись представления на диск.
 *
 * Результат прогона — один файл данных, а не дерево markdown-страниц.
 * Причина не в экономии места: пока страницы были файлами, у документации
 * было две структуры — каталоги на диске и смысловые категории внутри текста,
 * и они расходились. Навигация шла по первой, а понимание требовало второй.
 * Теперь структура одна, и задаёт её Классификатор, а не раскладка исходников.
 *
 * Из этого следует и то, чего здесь больше нет: разрешения относительных
 * ссылок между страницами, санации имён под Windows, определения устаревших
 * страниц от прошлых прогонов. Всё это обслуживало файлы, а не читателя.
 */

export type EmitInput = {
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
};

export type EmitResult = {
  rootDir: string;
  documentPath: string;
  pages: number;
  groups: number;
  /** Файл уже существовал и перезаписан. */
  updated: boolean;
};

export function emitRepresentation(input: EmitInput): EmitResult {
  const outputRoot = join(input.being.rootDir, REPRESENTATION_DIR);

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

  // Пустая документация — не документация. Если ни об одном файле ничего не
  // сказано, значит провалился разбор, а не проект оказался пустым: записать
  // такой результат означало бы выдать отказ за успех, и дальше по цепочке
  // поднялось бы приложение без единой страницы и без объяснения причины.
  if (documented.length === 0) {
    throw new Error(
      'Ни один файл не разобран: записывать нечего. Смотрите предупреждения выше — ' +
        'обычно это отказ провайдера на каждом вызове (неверная модель для эндпоинта или ключ).',
    );
  }

  const payload = renderDocumentation({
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
  });

  const documentPath = join(outputRoot, DOCUMENTATION_FILE);
  const updated = existsSync(documentPath);

  mkdirSync(dirname(documentPath), { recursive: true });
  writeFileSync(documentPath, payload, 'utf-8');

  return {
    rootDir: outputRoot,
    documentPath,
    pages: documented.length,
    groups: input.capabilities.length,
    updated,
  };
}
