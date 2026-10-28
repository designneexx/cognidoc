import { mkdirSync, writeFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';

import type {
  Being,
  Claim,
  Classification,
  Component,
  DependencyGraph,
  EpistemicVerdict,
  FileNode,
  FileRepresentation,
  Topology,
} from '../../types';
import {
  STATUS_LABELS,
  isEstablished,
  isRefuted,
  statusOf,
  type ClaimMetrics,
} from '../claims';
import {
  DETAILS_DIR,
  INDEX_FILE,
  MAIN_FILE,
  REPRESENTATION_DIR,
  collectDirectories,
  detailPageForDirectory,
  detailPageForFile,
  linkBetween,
} from './paths';
import { renderIndex, createJsonFile } from './indexPage';

/**
 * SystemModel. Запись представления на диск.
 *
 * Страницы отдельных файлов собираются кодом из того, что уже сказали авторы:
 * назначение и сущности — от Инженера, первичность и категория — от Эпистемолога,
 * связи — из графа импортов, отметка о проверке — от Критика. Ни одного нового
 * обращения к модели, а значит ни одного нового шанса выдумать то, чего нет.
 *
 * Перезапись существующих файлов намеренная: повторный прогон обновляет
 * страницы на месте. Устаревшие страницы удалённых файлов не стираются молча —
 * они перечисляются в отчёте, а решение принимает человек.
 */

const KIND_LABELS: Record<string, string> = {
  foundation: 'основание — задаёт условия для остального',
  contract: 'контракт — определяет форму для других',
  mechanism: 'механизм — реализует поведение',
  composition: 'сборка — соединяет механизмы',
  periphery: 'периферия — зависит от многого, не определяет ничего',
};

export type EmitInput = {
  being: Being;
  topology: Topology;
  graph: DependencyGraph;
  representations: Map<string, FileRepresentation>;
  verdicts: Map<string, EpistemicVerdict>;
  classification: Classification;
  /**
   * Сводка по состояниям утверждений — только для сводки в справочнике.
   * Статус каждого утверждения лежит в самом утверждении и отдельно не передаётся:
   * два списка текстов рассинхронизировались бы с фактами при первой же правке.
   */
  metrics: ClaimMetrics;
  mainDocument: string;
  projectName: string;
  purpose: string;
};

export type EmitResult = {
  rootDir: string;
  mainPath: string;
  indexPath: string;
  filePages: number;
  directoryPages: number;
  created: number;
  updated: number;
  /** Страницы, которым больше не соответствует ни один файл проекта. */
  stale: string[];
};

export function emitRepresentation(input: EmitInput): EmitResult {
  const outputRoot = join(input.being.rootDir, REPRESENTATION_DIR);
  const written = new Set<string>();
  let created = 0;
  let updated = 0;

  const write = (relativePage: string, content: string): void => {
    const absPath = join(outputRoot, relativePage);
    mkdirSync(dirname(absPath), { recursive: true });
    if (existsSync(absPath)) updated++;
    else created++;
    writeFileSync(absPath, content, 'utf-8');
    written.add(relativePage.split('/').join('/'));
  };

  // ── индексы ────────────────────────────────────────────────────────────
  const fileById = new Map(input.being.files.map((file) => [file.id, file]));
  const fileByPath = new Map(input.being.files.map((file) => [file.relPath, file]));

  const componentByFile = new Map<string, Component>();
  for (const component of input.topology.components) {
    for (const fileId of component.fileIds) componentByFile.set(fileId, component);
  }

  const layerOf = new Map<string, number>();
  const layerOfFile = new Map<string, number>();
  input.topology.layers.forEach((layer, index) => {
    for (const component of layer) {
      layerOf.set(component.id, index);
      for (const fileId of component.fileIds) layerOfFile.set(fileId, index);
    }
  });

  const groupOfComponent = new Map<string, string>();
  for (const group of input.classification.groups) {
    for (const componentId of group.componentIds) groupOfComponent.set(componentId, group.name);
  }

  // Только те файлы, о которых авторы что-то сказали. Запрещённые и двоичные
  // сюда не попадают: их не читали, и придумывать за них нечего.
  const documented = input.being.files.filter((file) => {
    const component = componentByFile.get(file.id);
    return component !== undefined && input.representations.has(component.id);
  });

  // ── главный документ ───────────────────────────────────────────────────
  write(MAIN_FILE, renderMain(input, documented));

  // ── справочник по всем файлам ──────────────────────────────────────────
  write(
    INDEX_FILE,
    renderIndex({
      being: input.being,
      topology: input.topology,
      graph: input.graph,
      representations: input.representations,
      verdicts: input.verdicts,
      classification: input.classification,
      metrics: input.metrics,
      documented,
      componentByFile,
      fileById,
      layerOf: layerOfFile,
      groupOfComponent,
      projectName: input.projectName,
      purpose: input.purpose,
    }),
  );

  // ── страницы файлов ────────────────────────────────────────────────────
  for (const file of documented) {
    const component = componentByFile.get(file.id)!;
    const representation = input.representations.get(component.id)!;
    const page = detailPageForFile(file.relPath);

    write(
      page,
      renderFilePage({
        file,
        component,
        representation,
        verdict: input.verdicts.get(component.id),
        layer: layerOf.get(component.id) ?? 0,
        groupName: groupOfComponent.get(component.id),
        page,
        graph: input.graph,
        fileById,
        componentByFile,
        representations: input.representations,
      }),
    );

    createJsonFile({
        file,
        component,
        representation,
        verdict: input.verdicts.get(component.id),
        layer: layerOf.get(component.id) ?? 0,
        groupName: groupOfComponent.get(component.id),
        page,
        graph: input.graph,
        fileById,
        componentByFile,
        representations: input.representations,
      });
  }

  // ── страницы каталогов ─────────────────────────────────────────────────
  const directories = collectDirectories(documented.map((file) => file.relPath));

  for (const directory of directories) {
    const page = detailPageForDirectory(directory);
    write(
      page,
      renderDirectoryPage({
        directory,
        page,
        documented,
        directories,
        componentByFile,
        representations: input.representations,
        verdicts: input.verdicts,
        groupOfComponent,
        fileByPath,
      }),
    );
  }

  return {
    rootDir: outputRoot,
    mainPath: join(outputRoot, MAIN_FILE),
    indexPath: join(outputRoot, INDEX_FILE),
    filePages: documented.length,
    directoryPages: directories.length,
    created,
    updated,
    stale: findStalePages(outputRoot, written),
  };
}

/** Страницы, оставшиеся от прошлых прогонов. Не удаляем — сообщаем. */
function findStalePages(outputRoot: string, written: Set<string>): string[] {
  const stale: string[] = [];

  const walk = (absDir: string, relDir: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(absDir);
    } catch {
      return;
    }

    for (const name of entries) {
      const absPath = join(absDir, name);
      const relPath = relDir ? `${relDir}/${name}` : name;

      let stats;
      try {
        stats = statSync(absPath);
      } catch {
        continue;
      }

      if (stats.isDirectory()) walk(absPath, relPath);
      else if (name.endsWith('.md') && !written.has(relPath)) stale.push(relPath);
    }
  };

  walk(outputRoot, '');
  return stale.sort();
}

// ───────────────────────────────────────────────────────── главный документ ──

function renderMain(input: EmitInput, documented: FileNode[]): string {
  const parts: string[] = [input.mainDocument.trim(), ''];

  parts.push('---', '');
  parts.push('## Карта представления', '');
  parts.push(
    `Полный справочник по всем файлам сразу — [\`${INDEX_FILE}\`](${linkBetween(MAIN_FILE, INDEX_FILE)}): ` +
      `роль, механизм, чему служит, по каждому файлу, включая не попавшие в разбор.`,
    '',
    `Подробное описание отдельного файла — в \`${DETAILS_DIR}/\`. ` +
      `Структура повторяет структуру проекта: у каждого файла своя страница, ` +
      `у каждого каталога — своя, рядом с ним.`,
    '',
  );

  // Порядок — по слоям зависимостей: сначала то, что ни от чего не зависит.
  const layerOf = new Map<string, number>();
  input.topology.layers.forEach((layer, index) => {
    for (const component of layer) {
      for (const fileId of component.fileIds) layerOf.set(fileId, index);
    }
  });

  const byGroup = new Map<string, FileNode[]>();
  const groupOfFile = new Map<string, string>();

  for (const group of input.classification.groups) {
    for (const componentId of group.componentIds) {
      const representation = input.representations.get(componentId);
      if (!representation) continue;
      for (const relPath of representation.relPaths) groupOfFile.set(relPath, group.name);
    }
  }

  for (const file of documented) {
    const groupName = groupOfFile.get(file.relPath) ?? 'Прочее';
    const bucket = byGroup.get(groupName);
    if (bucket) bucket.push(file);
    else byGroup.set(groupName, [file]);
  }

  for (const [groupName, files] of byGroup) {
    parts.push(`### ${groupName}`, '');
    const sorted = [...files].sort(
      (a, b) => (layerOf.get(a.id) ?? 0) - (layerOf.get(b.id) ?? 0),
    );
    for (const file of sorted) {
      const link = linkBetween(MAIN_FILE, detailPageForFile(file.relPath));
      parts.push(`- [\`${file.relPath}\`](${link}) — слой ${layerOf.get(file.id) ?? 0}`);
    }
    parts.push('');
  }

  return parts.join('\n');
}

// ────────────────────────────────────────────────────────── страница файла ──

type FilePageInput = {
  file: FileNode;
  component: Component;
  representation: FileRepresentation;
  verdict: EpistemicVerdict | undefined;
  layer: number;
  groupName: string | undefined;
  page: string;
  graph: DependencyGraph;
  fileById: Map<string, FileNode>;
  componentByFile: Map<string, Component>;
  representations: Map<string, FileRepresentation>;
};

function renderFilePage(input: FilePageInput): string {
  const { file, representation, verdict } = input;
  const parts: string[] = [`# \`${file.relPath}\``, ''];

  // ── шапка: место файла в системе ──
  const facts: string[] = [`слой зависимостей ${input.layer}`];
  if (verdict) {
    facts.push(
      `${KIND_LABELS[verdict.kind] ?? verdict.kind}`,
      `первичность ${verdict.primacy.toFixed(2)}`,
    );
  }
  if (input.groupName) facts.push(`группа «${input.groupName}»`);
  parts.push(facts.map((fact) => `**${fact}**`).join(' · '), '');

  if (input.component.isCycle && representation.relPaths.length > 1) {
    const partners = representation.relPaths.filter((relPath) => relPath !== file.relPath);
    parts.push(
      `> Этот файл образует цикл зависимостей с ${partners
        .map((relPath) => `\`${relPath}\``)
        .join(', ')} и разбирался вместе с ним: порознь такие файлы не объяснимы.`,
      '',
    );
  }

  parts.push('## Назначение', '', representation.purpose, '');

  if (representation.responsibilities.length > 0) {
    parts.push('## Ответственности', '');
    for (const item of representation.responsibilities) parts.push(`- ${item}`);
    parts.push('');
  }

  if (representation.entities.length > 0) {
    parts.push('## Сущности', '');
    for (const item of representation.entities) parts.push(`- ${item}`);
    parts.push('');
  }

  // ── связи: факт из графа импортов ──
  const dependencies = collectRelated(input, 'dependencies');
  const dependents = collectRelated(input, 'dependents');

  if (dependencies.length > 0) {
    parts.push('## Зависит от', '');
    for (const related of dependencies) {
      const link = linkBetween(input.page, detailPageForFile(related.relPath));
      parts.push(`- [\`${related.relPath}\`](${link})${related.purpose ? ` — ${related.purpose}` : ''}`);
    }
    parts.push('');
  }

  if (dependents.length > 0) {
    parts.push('## От него зависят', '');
    for (const related of dependents) {
      const link = linkBetween(input.page, detailPageForFile(related.relPath));
      parts.push(`- [\`${related.relPath}\`](${link})`);
    }
    parts.push('');
  }

  const externals = input.graph.externals.get(file.id) ?? [];
  if (externals.length > 0) {
    parts.push('## Внешние зависимости', '', externals.map((item) => `\`${item}\``).join(', '), '');
  }

  if (verdict?.reason) {
    parts.push('## Место в порядке понимания', '', verdict.reason, '');
    if (verdict.presupposes.length > 0) {
      parts.push(
        `Предполагает понимание: ${verdict.presupposes.map((item) => `\`${item}\``).join(', ')}`,
        '',
      );
    }
  }

  // Отвергнутые Критиком утверждения на страницу не идут вовсе: причина отказа
  // записана в артефакте прогона, а в документации им места нет.
  //
  // Остальные разведены по двум разделам, и разведены структурой, а не
  // пометкой: подтверждённое и непроверенное в одном списке читаются как одно
  // и то же, сколько бы подписей ни стояло рядом.
  const established = representation.claims.filter(isEstablished);
  const unproven = representation.claims.filter(
    (claim) => !isEstablished(claim) && !isRefuted(claim),
  );
  const rejectedHere = representation.claims.filter(isRefuted).length;

  const evidenceRef = (claim: Claim): string =>
    claim.evidence
      .map((item) => `${item.relPath.split('/').pop()}:${item.fromLine}–${item.toLine}`)
      .join(', ');

  if (established.length > 0) {
    parts.push('## Утверждения о коде', '');
    parts.push('Каждое сверено с процитированными строками и подтверждено.', '');
    for (const claim of established) {
      parts.push(`- ${claim.statement} <sub>${evidenceRef(claim)}</sub>`);
    }
    parts.push('');
  }

  if (unproven.length > 0) {
    parts.push('## Непроверенные утверждения', '');
    parts.push(
      'Знанием это не является. Проверка их либо не касалась, либо не состоялась, ' +
        'поэтому опираться на них нельзя — они оставлены как след разбора.',
      '',
    );
    for (const claim of unproven) {
      const why = claim.verdict?.reason ?? 'проверка не состоялась';
      const label = STATUS_LABELS[statusOf(claim)];
      parts.push(`- ${claim.statement} <sub>${evidenceRef(claim)} · ${label}: ${why}</sub>`);
    }
    parts.push('');
  }

  // ── что было непонятно и чем это кончилось ──
  const resolved = representation.resolved ?? [];
  const answered = resolved.filter((item) => item.answered);
  const boundaries = resolved.filter((item) => !item.answered);

  if (answered.length > 0) {
    parts.push('## Как это устроено в связке', '');
    parts.push(
      'Вопросы, на которые из самого файла ответа не видно: ответ найден в других ' +
        'файлах проекта и подтверждён ссылкой на строки.',
      '',
    );
    for (const item of answered) {
      parts.push(`**${item.question.replace(/\?+$/, '')}**`, '', item.answer, '');
      if (item.evidence.length > 0) {
        const where = item.evidence
          .map((evidence) => {
            const link = linkBetween(input.page, detailPageForFile(evidence.relPath));
            return `[\`${evidence.relPath}\`](${link}):${evidence.fromLine}–${evidence.toLine}`;
          })
          .join(', ');
        parts.push(`<sub>по ${where}</sub>`, '');
      }
    }
  }

  if (boundaries.length > 0) {
    parts.push('## Границы разбора', '');
    parts.push(
      'То, что из кода проекта не выводится вовсе. Это не пробел разбора, ' +
        'а край области, о которой вообще есть что знать.',
      '',
    );
    for (const item of boundaries) parts.push(`- ${item.answer}`);
    parts.push('');
  }

  const trailer: string[] = [`уверенность разбора ${representation.confidence.toFixed(2)}`];
  if (representation.escalated) trailer.push('потребовался дополнительный разбор методологом');
  if (rejectedHere > 0) {
    trailer.push(`утверждений отвергнуто при проверке: ${rejectedHere}`);
  }
  parts.push('---', '', `<sub>${trailer.join(' · ')}</sub>`, '');

  parts.push(
    `[к главному документу](${linkBetween(input.page, MAIN_FILE)}) · ` +
      `[к справочнику](${linkBetween(input.page, INDEX_FILE)})`,
    '',
  );

  return parts.join('\n');
}

/** Соседи по графу с их назначением. Только существующие файлы — граф это гарантирует. */
function collectRelated(
  input: FilePageInput,
  direction: 'dependencies' | 'dependents',
): { relPath: string; purpose: string }[] {
  const related: { relPath: string; purpose: string }[] = [];
  const seen = new Set<string>();

  for (const otherId of input.graph[direction].get(input.file.id) ?? []) {
    const other = input.fileById.get(otherId);
    if (!other || seen.has(other.relPath)) continue;
    seen.add(other.relPath);

    const component = input.componentByFile.get(otherId);
    const representation = component ? input.representations.get(component.id) : undefined;

    related.push({ relPath: other.relPath, purpose: representation?.purpose ?? '' });
  }

  return related.sort((a, b) => a.relPath.localeCompare(b.relPath));
}

// ─────────────────────────────────────────────────────── страница каталога ──

type DirectoryPageInput = {
  directory: string;
  page: string;
  documented: FileNode[];
  directories: string[];
  componentByFile: Map<string, Component>;
  representations: Map<string, FileRepresentation>;
  verdicts: Map<string, EpistemicVerdict>;
  groupOfComponent: Map<string, string>;
  fileByPath: Map<string, FileNode>;
};

function renderDirectoryPage(input: DirectoryPageInput): string {
  const prefix = `${input.directory}/`;

  const inside = input.documented.filter((file) => file.relPath.startsWith(prefix));
  const direct = inside.filter(
    (file) => !file.relPath.slice(prefix.length).includes('/'),
  );
  const subdirectories = input.directories.filter(
    (candidate) =>
      candidate.startsWith(prefix) && !candidate.slice(prefix.length).includes('/'),
  );

  const parts: string[] = [`# \`${input.directory}/\``, ''];
  parts.push(
    `Файлов внутри: ${inside.length}` +
      (direct.length !== inside.length ? ` (непосредственно в каталоге: ${direct.length})` : ''),
    '',
  );

  // Из чего каталог состоит по существу — по категориям Эпистемолога.
  const kinds = new Map<string, number>();
  const groups = new Set<string>();
  for (const file of inside) {
    const component = input.componentByFile.get(file.id);
    if (!component) continue;
    const verdict = input.verdicts.get(component.id);
    if (verdict) kinds.set(verdict.kind, (kinds.get(verdict.kind) ?? 0) + 1);
    const groupName = input.groupOfComponent.get(component.id);
    if (groupName) groups.add(groupName);
  }

  if (kinds.size > 0) {
    const summary = [...kinds.entries()]
      .sort(([, a], [, b]) => b - a)
      .map(([kind, count]) => `${kind} — ${count}`)
      .join(', ');
    parts.push(`Состав по роли: ${summary}.`, '');
  }
  if (groups.size > 0) {
    parts.push(`Затрагивает группы: ${[...groups].map((name) => `«${name}»`).join(', ')}.`, '');
  }

  if (subdirectories.length > 0) {
    parts.push('## Подкаталоги', '');
    for (const subdirectory of subdirectories) {
      const link = linkBetween(input.page, detailPageForDirectory(subdirectory));
      const count = input.documented.filter((file) =>
        file.relPath.startsWith(`${subdirectory}/`),
      ).length;
      parts.push(`- [\`${subdirectory.split('/').pop()}/\`](${link}) — файлов: ${count}`);
    }
    parts.push('');
  }

  if (direct.length > 0) {
    parts.push('## Файлы', '');
    const ranked = [...direct].sort((a, b) => {
      const primacy = (file: FileNode): number => {
        const component = input.componentByFile.get(file.id);
        return component ? (input.verdicts.get(component.id)?.primacy ?? 0) : 0;
      };
      return primacy(b) - primacy(a);
    });

    for (const file of ranked) {
      const component = input.componentByFile.get(file.id);
      const representation = component ? input.representations.get(component.id) : undefined;
      const link = linkBetween(input.page, detailPageForFile(file.relPath));
      parts.push(`- [\`${file.name}\`](${link})${representation ? ` — ${representation.purpose}` : ''}`);
    }
    parts.push('');
  }

  parts.push(
    '---',
    '',
    `[к главному документу](${linkBetween(input.page, MAIN_FILE)}) · ` +
      `[к справочнику](${linkBetween(input.page, INDEX_FILE)})`,
    '',
  );

  return parts.join('\n');
}
