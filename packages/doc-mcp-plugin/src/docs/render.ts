import type { DocIndex, NodeEntry } from './load';
import type { DocNode, DocPage } from './types';

/**
 * Проекции индекса под конкретную задачу.
 *
 * Один и тот же корпус отдаётся разным потребителям по-разному: модели в
 * диалоге нужен смысл и связи, отладчику — адреса строк. Держать это в одном
 * форматировщике значит рано или поздно показать всем сразу всё и потерять
 * выгоду — поэтому проекция выбирается вызывающим, а не угадывается здесь.
 */

const lineRef = (node: DocNode): string => `${node.relPath}:${node.fromLine}-${node.toLine}`;

/** Ссылка на узел для человека и для модели: имя плюс точный адрес в коде. */
export function nodeRef(name: string, relPath: string, fromLine: number, toLine: number): string {
  return `\`${name}\` (${relPath}:${fromLine}-${toLine})`;
}

/** Строка списка сущностей — без описаний: для обзора страницы хватает адресов. */
export function renderNodeLine(entry: NodeEntry): string {
  const node = entry.node;
  const foreign = node.relPath !== entry.pagePath ? ` [объявлена в ${node.relPath}]` : '';

  return `- ${node.name} — ${node.kind}, ${lineRef(node)}${foreign}`;
}

/**
 * Компактная страница: структура без прозы.
 *
 * Медиана такой записи по корпусу — около 330 токенов против 5–8 тысяч у чтения
 * исходника. Отсюда и берётся экономия: синтез уже сделан генератором, плагину
 * остаётся отдать его адресно.
 */
export function renderPageCompact(page: DocPage): string {
  const parts: string[] = [`# ${page.relPath}`, '', `Назначение: ${page.purpose}`];

  if (page.groups?.length) parts.push(`Категории: ${page.groups.join(', ')}`);
  if (page.kind) parts.push(`Роль: ${page.kind}, слой ${page.layer}`);

  if (page.dependsOn?.length) {
    parts.push(
      '',
      'Опирается на:',
      ...page.dependsOn.map((item) => `- ${item.relPath} — ${item.purpose}`),
    );
  }
  if (page.usedBy?.length) {
    parts.push(
      '',
      'Используется в:',
      ...page.usedBy.map((item) => `- ${item.relPath} — ${item.purpose}`),
    );
  }

  const nodes = page.nodes ?? [];
  if (nodes.length > 0) {
    parts.push('', `Сущности (${nodes.length}):`);
    for (const node of nodes) {
      const foreign = node.relPath !== page.relPath ? ` [из ${node.relPath}]` : '';
      parts.push(`- ${node.name} — ${node.kind}, ${lineRef(node)}${foreign}`);
    }
  }

  if (page.externals?.length) parts.push('', `Внешние зависимости: ${page.externals.join(', ')}`);

  return parts.join('\n');
}

/** Сущность целиком: описание, сигнатура, обе стороны графа. */
export function renderNodeDetail(entry: NodeEntry): string {
  const node = entry.node;
  const parts: string[] = [`# ${node.name} (${node.kind})`, `Объявлена: ${lineRef(node)}`];

  if (node.relPath !== entry.pagePath) {
    parts.push(`Разобрана на странице: ${entry.pagePath}`);
  }
  if (typeof node.selfDescriptveness === 'number') {
    parts.push(`Самодостаточность описания: ${node.selfDescriptveness.toFixed(2)}`);
  }

  parts.push('', node.detail || node.description);
  if (node.declaration) parts.push('', 'Сигнатура:', '```ts', node.declaration, '```');

  const deps = node.dependencies ?? [];
  if (deps.length > 0) {
    parts.push('', `Опирается на (${deps.length}):`);
    for (const rel of deps) {
      parts.push(
        `- ${nodeRef(rel.name, rel.relPath, rel.fromLine, rel.toLine)}${describe(rel.description)}`,
      );
    }
  }

  const dependents = node.dependents ?? [];
  if (dependents.length > 0) {
    parts.push('', `От неё зависят (${dependents.length}):`);
    for (const rel of dependents) {
      parts.push(
        `- ${nodeRef(rel.name, rel.relPath, rel.fromLine, rel.toLine)}${describe(rel.description)}`,
      );
    }
  }

  return parts.join('\n');
}

function describe(text: string | undefined): string {
  return text ? ` — ${text}` : '';
}

/**
 * Обзор проекта: что это, из чего состоит, где что искать.
 *
 * Сжат намеренно. Полный `overview` с перечнями файлов по каждой категории
 * весил около шести тысяч токенов — столько же, сколько чтение нескольких
 * исходников, ради которых инструмент и заводился. Навигации хватает имени
 * категории, её сути и числа файлов; конкретные файлы достаёт `docs_find`,
 * когда уже понятно, что искать.
 */
export function renderOverview(index: DocIndex): string {
  const doc = index.doc;
  const parts: string[] = [`# ${doc.project}`, '', doc.purpose];

  if (doc.summary) {
    const s = doc.summary;
    parts.push(
      '',
      `Состав: ${s.files} файлов, ${s.groups} категорий, ${s.layers} слоёв, ${s.verifiedClaims} проверенных утверждений.`,
    );
  }

  parts.push('', brief(doc.overview, 900));

  const categories = doc.categories ?? [];
  if (categories.length > 0) {
    parts.push('', `## Категории (${categories.length})`);
    for (const category of categories) {
      const covered = category.coveredParts ?? category.parts ?? [];
      parts.push('', `### ${category.name} — файлов: ${covered.length}`);
      if (category.summary) parts.push(brief(category.summary, 260));
    }
  }

  parts.push('', 'Подробности — через docs_find по назначению, docs_page по пути файла.');

  return parts.join('\n');
}

/** Обрезка по границе слова: рваная фраза читается моделью хуже, чем многоточие. */
function brief(text: string, limit: number): string {
  if (text.length <= limit) return text;

  const cut = text.slice(0, limit);
  const space = cut.lastIndexOf(' ');

  return `${space > limit / 2 ? cut.slice(0, space) : cut}…`;
}
