import type {
  Being,
  Classification,
  Component,
  DependencyGraph,
  EpistemicVerdict,
  FileNode,
  FileRepresentation,
  Topology,
} from '../../types';
import { isEstablished, type ClaimMetrics } from '../claims';
import { INDEX_FILE, MAIN_FILE, detailPageForFile, linkBetween } from './paths';
import * as fs from 'fs';
import * as path from 'path';
import { v4 as uuidv4 } from 'uuid';

/**
 * SystemModel. Справочник по проекту одним файлом.
 *
 * main.md — порядок изучения: он ведёт читателя и потому вынужден отбирать.
 * index.md — противоположность: ни одного файла не пропущено, включая те,
 * что в разбор не попали. Отбор здесь был бы дефектом, а не пользой.
 *
 * Собирается кодом из того, что авторы уже сказали, и ни одного нового
 * обращения к модели не делает. Причина не в экономии: справочник, написанный
 * моделью по сорока файлам сразу, не влезает в контекст, и часть файлов
 * выпала бы из него молча — а молчание в справочнике неотличимо от
 * утверждения, что файла нет.
 */

const KIND_LABELS: Record<string, string> = {
  foundation: 'основание',
  contract: 'контракт',
  mechanism: 'механизм',
  composition: 'сборка',
  periphery: 'периферия',
};

const KIND_MEANING: Record<string, string> = {
  foundation: 'задаёт условия для остального',
  contract: 'определяет форму для других',
  mechanism: 'реализует поведение',
  composition: 'соединяет механизмы',
  periphery: 'зависит от многого, не определяет ничего',
};

export type IndexInput = {
  being: Being;
  topology: Topology;
  graph: DependencyGraph;
  representations: Map<string, FileRepresentation>;
  verdicts: Map<string, EpistemicVerdict>;
  classification: Classification;
  metrics: ClaimMetrics;
  documented: FileNode[];
  componentByFile: Map<string, Component>;
  fileById: Map<string, FileNode>;
  /** Слой по id файла, не по id компоненты: файлы цикла лежат на одном слое. */
  layerOf: Map<string, number>;
  groupOfComponent: Map<string, string>;
  projectName: string;
  purpose: string;
};

export function renderIndex(input: IndexInput): string {
  const parts: string[] = [`# ${input.projectName}: справочник по файлам`, ''];

  if (input.purpose) parts.push(input.purpose, '');

  parts.push(
    `Здесь перечислен каждый файл проекта: его роль, механизм работы, ` +
      `место в порядке зависимостей и то, чему он служит. ` +
      `Порядок изучения — в [главном документе](${linkBetween(INDEX_FILE, MAIN_FILE)}).`,
    '',
  );

  parts.push(...renderSummary(input), '');
  parts.push(...renderContents(input), '');

  parts.push('---', '');
  for (const file of orderFiles(input)) {
    parts.push(...renderFileEntry(input, file));
  }

  parts.push(...renderOutside(input));

  return parts.join('\n');
}

// ────────────────────────────────────────────────────────────────── сводка ──

function renderSummary(input: IndexInput): string[] {
  const cycles = input.topology.components.filter((component) => component.fileIds.length > 1);
  const resolved = [...input.representations.values()].flatMap(
    (representation) => representation.resolved ?? [],
  );
  const outside = input.being.files.length - input.documented.length;

  return [
    '## Что в проекте',
    '',
    `- файлов найдено: ${input.being.files.length}, разобрано: ${input.documented.length}` +
      (outside > 0 ? `, вне разбора: ${outside}` : ''),
    `- слоёв зависимостей: ${input.topology.layers.length}, ` +
      `компонент: ${input.topology.components.length}` +
      (cycles.length > 0 ? `, из них циклов: ${cycles.length}` : ', циклов нет'),
    `- групп по смыслу: ${input.classification.groups.length}`,
    `- утверждений о коде: ${input.metrics.total}, из них подтверждено проверкой: ` +
      `${input.metrics.byStatus.supported}, опровергнуто: ${input.metrics.byStatus.refuted}, ` +
      `осталось непроверенными: ` +
      `${input.metrics.byStatus.unverified + input.metrics.byStatus.insufficient_evidence}`,
    `- доля переживших проверку: ${(input.metrics.survivalRate * 100).toFixed(1)}%`,
    `- вопросов разбора закрыто: ${resolved.filter((item) => item.answered).length} из ${resolved.length}` +
      (resolved.length > 0
        ? ` (остальные — границы разбора, см. в записях файлов)`
        : ''),
  ];
}

function renderContents(input: IndexInput): string[] {
  const parts: string[] = ['## Оглавление', ''];

  for (const group of input.classification.groups) {
    const files = input.documented.filter((file) => {
      const component = input.componentByFile.get(file.id);
      return component ? input.groupOfComponent.get(component.id) === group.name : false;
    });
    if (files.length === 0) continue;

    parts.push(`**${group.name}** — ${group.rationale}`, '');
    for (const file of sortByLayer(input, files)) {
      parts.push(`- [\`${file.relPath}\`](#${anchor(file.relPath)}) — слой ${input.layerOf.get(file.id) ?? 0}`);
    }
    parts.push('');
  }

  const ungrouped = input.documented.filter((file) => {
    const component = input.componentByFile.get(file.id);
    return !component || !input.groupOfComponent.has(component.id);
  });
  if (ungrouped.length > 0) {
    parts.push('**Вне групп**', '');
    for (const file of sortByLayer(input, ungrouped)) {
      parts.push(`- [\`${file.relPath}\`](#${anchor(file.relPath)})`);
    }
    parts.push('');
  }

  return parts;
}

// ─────────────────────────────────────────────────────────── запись о файле ──

function renderFileEntry(input: IndexInput, file: FileNode): string[] {
  const component = input.componentByFile.get(file.id)!;
  const representation = input.representations.get(component.id)!;
  const verdict = input.verdicts.get(component.id);
  const layer = input.layerOf.get(file.id) ?? 0;
  const group = input.groupOfComponent.get(component.id);

  const parts: string[] = [`## \`${file.relPath}\``, ''];

  const facts: string[] = [`слой ${layer}`];
  if (verdict) {
    facts.push(
      `${KIND_LABELS[verdict.kind] ?? verdict.kind} — ${KIND_MEANING[verdict.kind] ?? ''}`.trim(),
      `первичность ${verdict.primacy.toFixed(2)}`,
    );
  }
  if (group) facts.push(`группа «${group}»`);
  parts.push(facts.join(' · '), '');

  parts.push(
    `[подробная страница](${linkBetween(INDEX_FILE, detailPageForFile(file.relPath))})`,
    '',
  );

  if (component.isCycle && representation.relPaths.length > 1) {
    const partners = representation.relPaths.filter((relPath) => relPath !== file.relPath);
    parts.push(
      `> Цикл зависимостей с ${partners.map((relPath) => `\`${relPath}\``).join(', ')}: ` +
        `эти файлы разбирались вместе, порознь они не объяснимы.`,
      '',
    );
  }

  parts.push('**Зачем он есть.** ' + representation.purpose, '');

  if (representation.responsibilities.length > 0) {
    parts.push('**Что он делает.**', '');
    for (const item of representation.responsibilities) parts.push(`- ${item}`);
    parts.push('');
  }

  if (representation.entities.length > 0) {
    parts.push('**Из чего состоит.**', '');
    for (const item of representation.entities) parts.push(`- ${item}`);
    parts.push('');
  }

  if (verdict?.reason) {
    parts.push('**Место в порядке понимания.** ' + verdict.reason, '');
    if (verdict.presupposes.length > 0) {
      parts.push(
        `Предполагает понимание: ${verdict.presupposes.map((item) => `\`${item}\``).join(', ')}`,
        '',
      );
    }
  }

  const dependencies = neighbours(input, file, 'dependencies');
  const dependents = neighbours(input, file, 'dependents');

  if (dependencies.length > 0) {
    parts.push(
      `**Опирается на.** ${dependencies.map((relPath) => `\`${relPath}\``).join(', ')}`,
      '',
    );
  }

  if (dependents.length > 0) {
    parts.push(
      `**Чему служит.** ${dependents.map((relPath) => `\`${relPath}\``).join(', ')}`,
      '',
    );
  } else if (dependencies.length > 0 || representation.claims.length > 0) {
    // Отсутствие зависимых — содержательный факт: это вход в систему либо
    // мёртвый код, и читателю полезнее прочитать это, чем не увидеть строки.
    parts.push(
      '**Чему служит.** Ни один файл проекта его не импортирует: это либо точка ' +
        'входа, либо конфигурация, либо код, оставшийся без употребления.',
      '',
    );
  }

  const externals = input.graph.externals.get(file.id) ?? [];
  if (externals.length > 0) {
    parts.push(`**Внешние зависимости.** ${externals.map((item) => `\`${item}\``).join(', ')}`, '');
  }

  // Только подтверждённое: справочник — сводка установленного, и непроверенное
  // утверждение здесь выглядело бы ровно как проверенное. Полный список
  // с причинами лежит на странице файла в details.
  const verified = representation.claims.filter(isEstablished);
  if (verified.length > 0) {
    parts.push('**Проверено против кода.**', '');
    for (const claim of verified) {
      const where = claim.evidence
        .map((item) => `${item.relPath}:${item.fromLine}–${item.toLine}`)
        .join(', ');
      parts.push(`- ${claim.statement} <sub>${where}</sub>`);
    }
    parts.push('');
  }

  const resolved = representation.resolved ?? [];
  const answered = resolved.filter((item) => item.answered);
  const boundaries = resolved.filter((item) => !item.answered);

  if (answered.length > 0) {
    parts.push('**Разобранные вопросы.**', '');
    for (const item of answered) {
      parts.push(`- ${item.question.replace(/\?+$/, '')} — ${item.answer}`);
    }
    parts.push('');
  }

  if (boundaries.length > 0) {
    parts.push('**Границы разбора.**', '');
    for (const item of boundaries) parts.push(`- ${item.answer}`);
    parts.push('');
  }

  parts.push(
    `<sub>уверенность разбора ${representation.confidence.toFixed(2)}` +
      (representation.escalated ? ' · потребовался дополнительный разбор методологом' : '') +
      `</sub>`,
    '',
  );

  return parts;
}

// ──────────────────────────────────────────────────────────── вне разбора ──

/**
 * Файлы, о которых система ничего не сказала, и почему.
 *
 * Без этого раздела справочник врёт умолчанием: читатель считает, что
 * перечислено всё, а пропущенных файлов может быть половина проекта.
 */
function renderOutside(input: IndexInput): string[] {
  const documentedIds = new Set(input.documented.map((file) => file.id));
  const notDocumented = input.being.files.filter((file) => !documentedIds.has(file.id));

  if (notDocumented.length === 0 && input.being.skipped.length === 0) return [];

  const parts: string[] = ['---', '', '## Файлы вне разбора', ''];
  parts.push(
    'Эти файлы в проекте есть, но представления о них нет. Причина указана ' +
      'у каждого — молча пропущенный файл выглядел бы как отсутствующий.',
    '',
  );

  for (const file of notDocumented) {
    const reason = file.isBinary
      ? 'двоичный файл: в модель не отправляется никогда'
      : 'разбор не состоялся — смотрите предупреждения прогона';
    parts.push(`- \`${file.relPath}\` — ${reason}`);
  }

  for (const skipped of input.being.skipped) {
    parts.push(`- \`${skipped.relPath}\` — ${skipped.reason}`);
  }

  parts.push('');
  return parts;
}

// ──────────────────────────────────────────────────────────────── мелочи ──

/** Порядок: по группам как в оглавлении, внутри — по слоям снизу вверх. */
function orderFiles(input: IndexInput): FileNode[] {
  const groupOrder = new Map<string, number>();
  input.classification.groups.forEach((group, index) => groupOrder.set(group.name, index));

  const rank = (file: FileNode): number => {
    const component = input.componentByFile.get(file.id);
    const group = component ? input.groupOfComponent.get(component.id) : undefined;
    return group ? (groupOrder.get(group) ?? 999) : 999;
  };

  return [...input.documented].sort(
    (a, b) =>
      rank(a) - rank(b) ||
      (input.layerOf.get(a.id) ?? 0) - (input.layerOf.get(b.id) ?? 0) ||
      a.relPath.localeCompare(b.relPath),
  );
}

function sortByLayer(input: IndexInput, files: FileNode[]): FileNode[] {
  return [...files].sort(
    (a, b) =>
      (input.layerOf.get(a.id) ?? 0) - (input.layerOf.get(b.id) ?? 0) ||
      a.relPath.localeCompare(b.relPath),
  );
}

function neighbours(
  input: IndexInput,
  file: FileNode,
  direction: 'dependencies' | 'dependents',
): string[] {
  const paths = new Set<string>();

  for (const otherId of input.graph[direction].get(file.id) ?? []) {
    const other = input.fileById.get(otherId);
    if (other && other.relPath !== file.relPath) paths.add(other.relPath);
  }

  return [...paths].sort();
}

/** Якорь заголовка в том виде, в каком его делает markdown. */
function anchor(relPath: string): string {
  return relPath.toLowerCase().replace(/[^\w/.-]+/g, '').replace(/[/.]/g, '');
}


/**
 * Асинхронная версия функции создания JSON-файла с уникальным именем
 */
/**
 * Создает JSON-файл с уникальным именем (UUID) в папке jsons в корне проекта
 * @param content - содержимое JSON-файла (объект или массив)
 * @returns {string} - имя созданного файла (UUID)
 * @throws {Error} - если не удалось создать файл или папку
 */
export function createJsonFile(content: any): string {
    // Генерируем уникальное имя файла
    const fileName = `${uuidv4()}.json`;
    
    // Определяем путь к папке jsons в корне проекта
    const jsonsDir = path.join(process.cwd(), 'jsons');
    
    // Полный путь к файлу
    const filePath = path.join(jsonsDir, fileName);
    
    try {
        // Проверяем, существует ли папка jsons
        if (!fs.existsSync(jsonsDir)) {
            // Если папки нет, создаем ее
            fs.mkdirSync(jsonsDir, { recursive: true });
            console.log(`Папка "${jsonsDir}" создана`);
        }
        
        // Преобразуем содержимое в JSON-строку с отступами для читаемости
        const jsonContent = JSON.stringify(content, null, 2);
        
        // Записываем файл
        fs.writeFileSync(filePath, jsonContent, 'utf8');
        
        console.log(`Файл создан: ${filePath}`);
        return fileName;
        
    } catch (error) {
        throw new Error(`Ошибка при создании JSON-файла: ${error instanceof Error ? error.message : 'Неизвестная ошибка'}`);
    }
}