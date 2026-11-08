import type { Capability, CapabilityDraft } from '../../types';

/**
 * SystemModel. Возможности системы — то, ради чего написан узел.
 *
 * Прежде единицей навигации был файл, и это устраивало, пока казалось, что файл
 * отвечает на один вопрос. На проекте из 682 узлов это перестало быть правдой:
 * 123 страницы из 128 попали ровно в одну категорию, потому что категорию
 * получал файл, а не то, что в нём лежит. Тип в файле с обработкой путей может
 * обслуживать совсем не то назначение, ради которого написан сам файл.
 *
 * Здесь словарь, по которому узлы разбираются на возможности. Он не хардкод:
 * его пишет Архитектор черновиком по структуре и уточняет отдельный автор по
 * отчётам Инженера. Код хранит только правила, которым обязан подчиняться
 * любой словарь, чей бы он ни был.
 */

const ALIAS_LIMIT = 12;
const CONFIDENCE_MIN = 0.2;

/** Слаг адреса: устойчив к переименованию, читаем в ссылке. */
function slugOf(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .split('')
    .map((char) =>
      'abcdefghijklmnopqrstuvwxyz0123456789абвгдеёжзийклмнопрстуфхцчшщъыьэюя'.includes(char)
        ? char
        : '-',
    )
    .join('')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

/** Одинаковое написание — одно и то же: регистр и крайние пробелы не смысл. */
export function normaliseName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, ' ');
}

function dedupe(values: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  for (const value of values) {
    const key = normaliseName(value);
    if (!key || seen.has(key)) continue;

    seen.add(key);
    result.push(value.trim());
  }

  return result;
}

/**
 * Черновик Архитектора становится словарём направлений.
 *
 * Черновик честно называется черновиком: он построен по именам файлов и
 * каталогов, без единой строки кода. Его ценность не в точности, а в рамке:
 * уточняющий автор не изобретает проект заново, а подтверждает или отбрасывает
 * уже названные направления.
 */
export function draftCapabilities(drafts: CapabilityDraft[]): Capability[] {
  const used = new Set<string>();
  const result: Capability[] = [];

  for (const draft of drafts) {
    const name = draft.name.trim();
    const id = slugOf(name);
    if (!id || used.has(id)) continue;

    used.add(id);
    result.push({
      id,
      name,
      rationale: draft.rationale.trim(),
      aliases: [],
      origin: 'draft',
      confidence: Math.min(1, Math.max(0, draft.confidence)),
    });
  }

  return result;
}

/**
 * Уточнение по отчётам Инженера.
 *
 * Правило одно и жёсткое: направление из черновика, которого не подтвердили
 * отчёты, исчезает. Оставить его значило бы превратить догадку по именам
 * папок в обязательную полку, и следующий этап начал бы подгонять код под
 * список, придуманный по структуре. Возвращается только то, что автор
 * подтвердил своим ответом, — плюс то, что нашлось в отчётах сверх черновика.
 */
export function refineCapabilities(
  drafts: Capability[],
  confirmedNames: string[],
  additions: { name: string; rationale: string }[],
): Capability[] {
  const confirmed = new Set(confirmedNames.map(normaliseName));
  const byName = new Map(drafts.map((capability) => [normaliseName(capability.name), capability]));
  const used = new Set(drafts.map((capability) => capability.id));
  const result: Capability[] = [];

  for (const draft of drafts) {
    if (!confirmed.has(normaliseName(draft.name))) continue;

    result.push({
      ...draft,
      origin: 'final',
      confidence: Math.max(draft.confidence, CONFIDENCE_MIN),
    });
  }

  for (const addition of additions) {
    const name = addition.name.trim();
    const id = slugOf(name);
    if (!id || used.has(id)) continue;

    used.add(id);
    result.push({
      id,
      name,
      rationale: addition.rationale.trim(),
      aliases: [],
      origin: 'final',
      confidence: CONFIDENCE_MIN,
    });
  }

  return result;
}

/** Добавляет написания к возможности; лишние отбрасываются, а не копятся. */
export function withAliases(capability: Capability, aliases: string[]): Capability {
  return {
    ...capability,
    aliases: dedupe([...capability.aliases, ...aliases]).slice(0, ALIAS_LIMIT),
  };
}

/**
 * Оставляет только имена, которые есть в словаре.
 *
 * Модель, которой дали закрытый перечень, всё равно иногда называет своё.
 * Такое имя не категория: сослаться на него в навигации некуда, и страница
 * возможности, которой нет в словаре, не существует. Поэтому выдуманное
 * отбрасывается здесь, а не выясняется на фронте.
 */
export function acceptCapabilities(chosen: string[], vocabulary: Capability[]): string[] {
  const known = new Map(
    vocabulary.map((capability) => [normaliseName(capability.name), capability.name]),
  );
  const result: string[] = [];

  for (const name of chosen) {
    const canonical = known.get(normaliseName(name));
    if (canonical && !result.includes(canonical)) result.push(canonical);
  }

  return result;
}

/**
 * Ключ узла. Один на всю систему: по нему узел связывается со страницей,
 * с возможностью и с соседями. Вторая схема адресации разошлась бы с первой
 * на первом же переименовании.
 */
export function nodeKey(node: {
  relPath: string;
  name: string;
  fromLine: number;
  toLine: number;
}): string {
  return `${node.relPath}#${node.name}:${node.fromLine}-${node.toLine}`;
}
