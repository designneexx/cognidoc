import type { Being, FileNode } from '../../types';
import type { SyncFileReader } from './fileStore';

/**
 * SystemModel. Кто где объявлен и кто где упомянут.
 *
 * Это та справочная база, без которой вопросы Инженера остаются вопросами.
 * Инженер разбирает файл, видя только его код и назначение зависимостей одной
 * строкой, поэтому спрашивает ровно две вещи: «что на самом деле делает
 * budget.record» и «где вообще вызывается Cache.key». Первое лежит ниже по
 * графу, второе — выше, и ни то ни другое не выводится из разбираемого файла.
 *
 * Ответ на оба вопроса — факт, а не суждение, поэтому его добывает код.
 * Модель получит уже найденные строки и будет объяснять их, а не угадывать
 * их существование: выдуманный `lerna.json` в прошлых прогонах взялся именно
 * из того, что спрашивать было не у кого.
 *
 * Эвристика объявлений намеренно грубая и на все языки сразу — как разбиение
 * на куски в fileStore. Пропущенное объявление стоит одного неотвеченного
 * вопроса, а неверный разбор языка стоил бы неправильного ответа.
 */

export type Declaration = {
  relPath: string;
  line: number;
  /** Строка объявления как есть: по ней видно, что это — функция, тип, поле. */
  text: string;
};

export type Usage = {
  relPath: string;
  line: number;
  text: string;
};

export type SymbolIndex = {
  declarations: Map<string, Declaration[]>;
  usages: Map<string, Usage[]>;
  has(name: string): boolean;
};

/** Слов меньше трёх букв и ключевых слов в индексе быть не должно: шум. */
const MIN_NAME_LENGTH = 3;

const KEYWORDS = new Set([
  'the',
  'and',
  'not',
  'for',
  'this',
  'that',
  'with',
  'from',
  'return',
  'const',
  'let',
  'var',
  'function',
  'class',
  'interface',
  'type',
  'enum',
  'export',
  'import',
  'default',
  'new',
  'null',
  'true',
  'false',
  'undefined',
  'void',
  'async',
  'await',
  'try',
  'catch',
  'throw',
  'else',
  'while',
  'switch',
  'case',
  'break',
  'continue',
  'public',
  'private',
  'protected',
  'static',
  'readonly',
  'string',
  'number',
  'boolean',
  'object',
  'any',
  'unknown',
  'never',
  'def',
  'self',
  'end',
  'nil',
  'func',
  'package',
  'struct',
  'impl',
  'pub',
  'use',
  'mod',
  'fn',
  'let',
  'val',
  'int',
  'bool',
]);

/**
 * Объявления верхнего уровня и объявления членов класса.
 *
 * Второе важно не меньше первого: вопросы приходят про `budget.record`
 * и `store.load`, а это методы, живущие с отступом внутри класса.
 */

/** Модификаторы, которые могут стоять перед именем члена класса. */
const MODIFIERS = '(?:(?:public|private|protected|static|readonly|abstract|async|get|set)\\s+)*';

/** Имя: латиница, цифры, `$` и `_`. */
const NAME = '([A-Za-z_$][\\w$]*)';

const DECLARATION_PATTERNS: RegExp[] = [
  // TS/JS: export function|class|const|type|interface|enum
  /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:async\s+)?(?:function|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)/,

  /**
   * Метод класса: `load(a: string) {` или `load(): LoadedFile | null {`.
   *
   * Здесь нужны ДВА шаблона, и оба жёсткие по концу строки. Прежде стоял
   * один мягкий: «отступ, имя, скобка». Он ловил и вызовы — `useScrollToNode(relPath, hash);`
   * объявляло `useScrollToNode`, а проход по упоминаниям затем отбрасывал
   * эту же строку как «объявление на своей строке». В результате у функции,
   * которую действительно вызывают, было ноль мест использования: на корпусе
   * проекта это 200 ложных объявлений из 4390, и граф категорий честно
   * показывал у них пустые связи.
   *
   * Отличие объявления от вызова видно по хвосту строки, а не по началу:
   * у метода после закрывающей скобки стоит тело `{` или тип возврата,
   * а у вызова — точка с запятой сразу за скобкой, без типа.
   */
  new RegExp(`^\\s{1,}${MODIFIERS}${NAME}\\s*\\([^;]*\\)\\s*:\\s*[^;{]+[{;]\\s*$`),
  new RegExp(`^\\s{1,}${MODIFIERS}${NAME}\\s*\\([^;]*\\)\\s*\\{\\s*$`),

  // Поле класса: `name = ...` или `name: Type`.
  new RegExp(`^\\s{1,}${MODIFIERS}${NAME}\\s*[=:]`),

  // Python / Ruby
  /^\s*(?:async\s+)?def\s+([A-Za-z_][\w]*)/,
  // Go / Rust / C#-подобное
  /^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_][\w]*)/,
  /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_][\w]*)/,
  /^\s*(?:public|private|protected|internal)\s+(?:static\s+)?[\w<>[\]?]+\s+([A-Za-z_][\w]*)\s*\(/,
  // Поле объекта в json-подобных файлах: "name": ...
  /^\s*"([A-Za-z_$][\w$-]*)"\s*:/,
];

function declaredName(line: string): string | null {
  for (const pattern of DECLARATION_PATTERNS) {
    const match = pattern.exec(line);
    const name = match?.[1];
    if (name && name.length >= MIN_NAME_LENGTH && !KEYWORDS.has(name)) return name;
  }
  return null;
}

/**
 * Строит индекс по всем текстовым файлам Бытия.
 *
 * Читает через FileStore, который к этому моменту всё уже прочёл ради разбора:
 * повторного обращения к диску не происходит, и стоит это ничего.
 *
 * Лимит упоминаний — на файл, а не на имя целиком. Прежде он был общим:
 * первые N упоминаний имени в порядке обхода файлов, остальные отбрасывались.
 * На этом проекте терялось 75% упоминаний (6281 из 25228), и у 39% имён лимит
 * был выбран полностью. Следствие было не косметическим: у типа, объявленного
 * в файле, до которого обход дошёл поздно, все упоминания оказывались
 * отброшены — и поле `dependencies` у него выходило пустым. Так `AnatomyInput`
 * лишился пяти своих зависимостей при том, что они лежат в его же объявлении.
 *
 * Пофайловый предел решает это и остаётся ограничением: один файл не может
 * завалить индекс тысячей упоминаний одного имени, но каждый файл получает
 * свою долю и свои факты сохраняет.
 */
export function buildSymbolIndex(
  being: Being,
  store: SyncFileReader,
  options: { usageLimit: number },
): SymbolIndex {
  const declarations = new Map<string, Declaration[]>();
  const usages = new Map<string, Usage[]>();

  /**
   * Сколько упоминаний одного имени уже взято из файла: по этой карте
   * действует предел на файл. Ключ — имя, значение — файл → счётчик.
   */
  const perFile = new Map<string, Map<string, number>>();

  const add = <T>(map: Map<string, T[]>, name: string, value: T): void => {
    const bucket = map.get(name);

    if (bucket) bucket.push(value);
    else map.set(name, [value]);
  };

  /** Есть ли ещё место для этого имени из этого файла. */
  const hasRoom = (name: string, relPath: string, limit: number): boolean => {
    const byFile = perFile.get(name) ?? new Map<string, number>();
    perFile.set(name, byFile);

    const taken = byFile.get(relPath) ?? 0;
    if (taken >= limit) return false;

    byFile.set(relPath, taken + 1);

    return true;
  };

  const textFiles: FileNode[] = being.files.filter((file) => !file.isBinary);

  // Первый проход: объявления. Нужен целиком до второго, потому что упоминания
  // собираются только для того, что где-то объявлено, — иначе индекс распухнет
  // всеми словами проекта.
  const loaded = new Map<string, string[]>();

  for (const file of textFiles) {
    const content = store.load(file);
    if (!content) continue;

    const lines = content.content.split('\n');
    loaded.set(file.relPath, lines);

    lines.forEach((line, index) => {
      const name = declaredName(line);
      if (name) {
        add(declarations, name, { relPath: file.relPath, line: index + 1, text: line.trim() });
      }
    });
  }

  // Второй проход: упоминания известных имён. Объявление своей же строкой
  // упоминанием не считается — иначе список использований начинается с самого себя.
  for (const [relPath, lines] of loaded) {
    lines.forEach((line, index) => {
      if (line.length > 400) return; // минифицированная строка: смысла в ней нет

      for (const match of line.matchAll(/[A-Za-z_$][\w$]*/g)) {
        const name = match[0];
        if (name.length < MIN_NAME_LENGTH || !declarations.has(name)) continue;

        const declaredHere = declarations
          .get(name)!
          .some((declaration) => declaration.relPath === relPath && declaration.line === index + 1);
        if (declaredHere) continue;

        if (!hasRoom(name, relPath, options.usageLimit)) continue;

        add(usages, name, { relPath, line: index + 1, text: line.trim().slice(0, 200) });
      }
    });
  }

  return {
    declarations,
    usages,
    has: (name: string): boolean => declarations.has(name),
  };
}

/**
 * Идентификаторы из текста вопроса.
 *
 * Вопрос написан человеческим языком, но имена в нём — машинные:
 * «как budget.assertAvailable взаимодействует с попытками» даёт
 * `budget`, `assertAvailable`, `budget.assertAvailable`. Проверять, какие из них
 * что-то значат, — дело индекса, здесь только выделение.
 */
export function identifiersIn(text: string): string[] {
  const found = new Set<string>();

  for (const match of text.matchAll(/[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*/g)) {
    const whole = match[0];
    for (const part of whole.split('.')) {
      if (part.length >= MIN_NAME_LENGTH && !KEYWORDS.has(part)) found.add(part);
    }
  }

  return [...found];
}
