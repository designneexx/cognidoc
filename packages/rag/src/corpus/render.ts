import type { EntityRelation, RawCategory, RawNode, RawPage, Usage } from './types';

/**
 * Рендер корпуса в текст.
 *
 * Текст здесь — не украшение, а вход модели, поэтому у каждого блока одна
 * причина существования. Убрать строку значит лишить ответчика сведения,
 * по которому он отличает установленное от правдоподобного.
 */

function renderUsage(usage: Usage): string {
  return `${usage.relPath}:${usage.line} — ${usage.text.trim()}`;
}

function renderRelation(relation: EntityRelation): string {
  const declaration = relation.declaration ? ` — ${relation.declaration}` : '';
  const usages = (relation.usages ?? []).map(renderUsage);
  const usageDetails = usages.length > 0 ? `; примеры: ${usages.join('; ')}` : '';
  const boundary = renderBoundary(relation);

  return `${relation.name} (${relation.relPath}:${relation.fromLine}–${relation.toLine})${declaration}${usageDetails}${boundary}`;
}

/**
 * Переход через границу в тексте страницы.
 *
 * Без него связь лежала бы в данных, но не в том, что читает модель: поиск
 * идёт по тексту, и связь между клиентом и сервером — как раз то, чего
 * в тексте не было и о чём модель отвечала наугад.
 *
 * Статус печатается всегда. Связь, подтверждённую по одной строке пути,
 * читатель обязан увидеть как слабую: иначе в ответе она ничем не отличится
 * от установленной, и доверие достанется обеим сразу.
 */
function renderBoundary(relation: EntityRelation): string {
  const boundary = relation.boundary;
  if (!boundary || boundary.verdict.status === 'refuted') return '';

  const confidence = Math.round(boundary.confidence.value * 100);
  return `; переход через границу: ${boundary.match.detail} → ${boundary.to.name} (${boundary.to.relPath}:${boundary.to.fromLine}) [${boundary.verdict.status}, уверенность ${confidence}%]`;
}

function section(title: string, items: string[]): string {
  return items.length > 0 ? `${title}:\n${items.map((item) => `- ${item}`).join('\n')}\n` : '';
}

/** Имя сущности для читателя: метод показывается с классом. */
function nodeName(node: { name: string; owner?: string }): string {
  return node.owner ? `${node.owner}.${node.name}` : node.name;
}

function renderNode(node: RawNode): string {
  const lines = [
    `${nodeName(node)} (${node.kind}, строки ${node.fromLine}–${node.toLine}) — ${node.description}`,
    node.declaration ? `Объявление: ${node.declaration}` : '',
    typeof node.selfDescriptveness === 'number'
      ? `Самодостаточность описания: ${node.selfDescriptveness}`
      : '',
    (node.capabilities ?? []).length > 0
      ? `Возможности: ${(node.capabilities ?? []).join(', ')}`
      : '',
    (node.dependencies ?? []).length > 0
      ? `Использует: ${(node.dependencies ?? []).map(renderRelation).join('; ')}`
      : '',
    (node.dependents ?? []).length > 0
      ? `Используется в: ${(node.dependents ?? []).map(renderRelation).join('; ')}`
      : // Отсутствие — результат разбора, а не свойство проекта: сущность может
        // вызываться только снаружи, и молчание здесь читалось как «не используется».
        'Входящих связей в документации не найдено',
    node.detail ?? '',
  ].filter(Boolean);

  return lines.join('\n  ');
}

/**
 * Краткое описание единицы.
 *
 * Одна строка назначения, возможности и перечень сущностей с первым
 * предложением описания. Этого достаточно, чтобы упомянуть часть в ответе
 * и связать её с вопросом, но мало, чтобы ответить по ней подробно.
 */
export function renderBrief(
  title: string,
  purpose: string,
  capabilities: string[],
  nodes: RawNode[],
): string {
  const firstSentence = (text: string): string => {
    const end = text.indexOf('. ');

    return end > 40 && end < 220 ? text.slice(0, end + 1) : text.slice(0, 160);
  };

  return [
    purpose ? `Назначение: ${firstSentence(purpose)}` : '',
    capabilities.length > 0 ? `Возможности: ${capabilities.join(', ')}` : '',
    nodes.length > 0
      ? `Сущности: ${nodes
          .slice(0, 8)
          .map((node) => `${nodeName(node)} (${node.kind}) — ${firstSentence(node.description)}`)
          .join('; ')}`
      : '',
    `Заголовок: ${title}`,
  ]
    .filter(Boolean)
    .join('\n');
}

/** Часть системы в виде текста: то же, что видит человек на странице. */
export function renderPage(page: RawPage): string {
  return [
    `# ${page.relPath}`,
    page.purpose ? `Назначение: ${page.purpose}` : '',
    (page.groups ?? []).length > 0 ? `Возможности: ${(page.groups ?? []).join(', ')}` : '',
    page.kind ? `Роль: ${page.kind}. Слой: ${page.layer ?? 0}.` : '',
    section('Из чего состоит', (page.nodes ?? []).map(renderNode)),
    section('Внешние зависимости', page.externals ?? []),
    section(
      'Проверено против кода',
      (page.claims ?? []).map(
        (claim) =>
          `${claim.statement} [${claim.evidence
            .map((item) => `${item.relPath}:${item.fromLine}–${item.toLine}`)
            .join(', ')}]`,
      ),
    ),
    section(
      'Как это работает в связке',
      (page.connections ?? []).map((item) => `${item.question} — ${item.answer}`),
    ),
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Возможность как единица корпуса.
 *
 * Без неё на вопрос «что отвечает за X» ответчик перечислял бы файлы, хотя
 * связный ответ про X уже написан Синтетиком. Возможности идут в корпус
 * первыми: спрашивают чаще про назначение, чем про конкретный файл.
 */
export function renderCategory(category: RawCategory): string {
  return [
    `# Возможность: ${category.name}`,
    category.parent ? `Входит в: ${category.parent}` : '',
    category.rationale ? `Признак объединения: ${category.rationale}` : '',
    category.summary ?? '',
    section('Правила и решения', category.keyPoints ?? []),
    section('Ограничения и риски', category.constraints ?? []),
    (category.children ?? []).length > 0
      ? `Подкатегории: ${(category.children ?? []).join(', ')}`
      : '',
    section(
      'Сущности возможности',
      (category.nodes ?? []).map(
        (node) =>
          `${node.owner ? `${node.owner}.` : ''}${node.name} — \`${node.relPath}\`${node.fromLine ? `:${node.fromLine}–${node.toLine ?? node.fromLine}` : ''}`,
      ),
    ),
    (category.coveredParts ?? []).length > 0
      ? `Составлена из частей: ${(category.coveredParts ?? []).join(', ')}`
      : '',
  ]
    .filter(Boolean)
    .join('\n');
}
