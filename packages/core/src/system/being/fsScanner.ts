import { createHash } from 'node:crypto';
import { readdirSync, statSync, readFileSync, existsSync } from 'node:fs';
import { resolve, relative, extname, join, sep } from 'node:path';
import type { FileClassification } from '@cognidoc/contracts';
import type { Being, FileNode } from '../../types';
import { REPRESENTATION_DIR } from '../emit/paths';

/**
 * SystemModel. Бытие — то, что порождает мир о проекте.
 *
 * Здесь один принцип: сканер не читает содержимое. Он отвечает на вопрос
 * «что вообще есть», и ни на какой другой. Прежняя версия считала строки,
 * а значит читала каждый файл целиком ещё до того, как кто-то решил, нужен ли он.
 */

const ALWAYS_IGNORED = new Set([
  'node_modules',
  '.git',
  '.svn',
  '.hg',
  'dist',
  'build',
  'out',
  'target',
  'bin',
  'obj',
  '.next',
  '.nuxt',
  '.turbo',
  '.venv',
  'venv',
  '__pycache__',
  'vendor',
  'coverage',
  '.cache',
  '.idea',
  '.vscode',
  '.cognidoc',
  'jsons',
  /**
   * Собственный вывод. Без этого каждый прогон разбирает документацию,
   * написанную предыдущим: на этом проекте 40 исходных файлов превращались
   * в 134 компоненты, а утверждения о сгенерированном markdown попадали
   * в статистику наравне с утверждениями о коде. Система, изучающая свои
   * же выводы, подтверждает сама себя — и тем охотнее, чем больше прогонов
   * уже было.
   */
  REPRESENTATION_DIR,
]);

/** Читать бессмысленно: содержимое либо не текст, либо машинно сгенерировано. */
const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.bmp',
  '.svg',
  '.avif',
  '.pdf',
  '.zip',
  '.gz',
  '.tar',
  '.rar',
  '.7z',
  '.jar',
  '.war',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.class',
  '.pyc',
  '.wasm',
  '.mp3',
  '.mp4',
  '.avi',
  '.mov',
  '.webm',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.otf',
  '.db',
  '.sqlite',
  '.bin',
  '.dat',
  // Документы офисных форматов — те же zip-контейнеры. Без них .docx проходил
  // сканер как текст, а падал уже на чтении по нулевым байтам: в отчёте прогона
  // это выглядело провалом разбора, хотя разбирать там нечего по определению.
  '.docx',
  '.doc',
  '.xlsx',
  '.xls',
  '.pptx',
  '.ppt',
  '.odt',
  '.ods',
  '.rtf',
]);

const LOCK_FILES = new Set([
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lockb',
  'composer.lock',
  'Gemfile.lock',
  'poetry.lock',
  'Cargo.lock',
  'go.sum',
]);

/**
 * Временный файл редактора: живёт ровно пока документ открыт, содержит имя
 * пользователя и путь, и к содержанию проекта отношения не имеет. Пропускается
 * отдельно от lock-файлов пакетных менеджеров: те тоже не читаются, но по другой
 * причине — они машинные, а не транзиентные, и в репозитории лежат постоянно.
 */
/**
 * Временные файлы редакторов и резервные копии.
 *
 * `.bak` и родственные расширения попадают сюда не для аккуратности: в этом
 * проекте `conductor.ts.bak` весил 13.7 тыс. токенов — больше любого живого
 * файла. Такая копия описывалась как настоящая часть системы, попадала в
 * навигацию и вытесняла из бюджета то, что действительно работает.
 */
function looksEditorArtifact(name: string): boolean {
  if (name.startsWith('.~lock.') && name.endsWith('#')) return true; // LibreOffice
  if (name.startsWith('~$')) return true; // Word, Excel
  if (name.startsWith('.#')) return true; // Emacs
  if (name.endsWith('.swp') || name.endsWith('~')) return true;

  return BACKUP_ARTIFACTS.some((marker) => name.toLowerCase().endsWith(marker));
}

/** Хвосты имён, которые не бывают настоящими исходниками. */
const BACKUP_ARTIFACTS = ['.bak', '.orig', '.rej', '.old', '.save', '.tmp'];

/**
 * Секреты не попадают в LLM ни при каких условиях.
 *
 * Проверка по началу имени пропускала `.example.env` и `env.example`: имя
 * начинается не с `.env`, а файл при этом env-овый. По соглашению образцы
 * секретов не содержат, но полагаться на соглашение здесь нельзя —
 * цена ошибки несимметрична. Отсекаем любое имя env-овой формы.
 */
function looksSecret(name: string): boolean {
  const lower = name.toLowerCase();

  const isEnvFile =
    lower === '.env' ||
    lower.startsWith('.env.') ||
    lower.endsWith('.env') ||
    /(^|[.\-_])env([.\-_]|$)/.test(lower);

  return (
    isEnvFile ||
    lower.endsWith('.pem') ||
    lower.endsWith('.key') ||
    lower.endsWith('.p12') ||
    lower.endsWith('.pfx') ||
    lower.endsWith('.secret') ||
    lower.endsWith('.keystore') ||
    lower === 'id_rsa' ||
    lower === 'id_ed25519' ||
    lower === 'credentials' ||
    lower === 'secrets.json'
  );
}

// ───────────────────────────────────────────────────────────────  gitignore ──

type IgnoreRule = { regex: RegExp; negated: boolean; dirOnly: boolean };

/**
 * Шаблон в тело регулярного выражения, за один проход.
 *
 * Через промежуточные плейсхолдеры это писать нельзя: подстрока-заменитель
 * может встретиться в самом шаблоне, и тогда преобразование испортит его молча.
 */
function globToRegexBody(pattern: string): string {
  let body = '';

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;

    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        // `**/` — ноль или больше каталогов; `**` — что угодно, включая слэши.
        if (pattern[i + 2] === '/') {
          body += '(?:.*/)?';
          i += 2;
        } else {
          body += '.*';
          i += 1;
        }
      } else {
        body += '[^/]*';
      }
      continue;
    }

    if (ch === '?') {
      body += '[^/]';
      continue;
    }

    body += /[a-zA-Z0-9_/-]/.test(ch) ? ch : `\\${ch}`;
  }

  return body;
}

/**
 * Минимальный разбор .gitignore: якорь, отрицание, каталог, * и **.
 * Полную семантику git не воспроизводим — достаточно отсечь то, что автор
 * проекта сам объявил неинтересным.
 */
export function parseGitignore(content: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    let pattern = line;
    const negated = pattern.startsWith('!');
    if (negated) pattern = pattern.slice(1);

    const dirOnly = pattern.endsWith('/');
    if (dirOnly) pattern = pattern.slice(0, -1);

    const anchored = pattern.startsWith('/');
    if (anchored) pattern = pattern.slice(1);

    const body = globToRegexBody(pattern);

    // Неякорный шаблон срабатывает на любом уровне вложенности.
    const prefix = anchored ? '^' : '^(?:.*/)?';
    rules.push({
      regex: new RegExp(`${prefix}${body}(?:/.*)?$`),
      negated,
      dirOnly,
    });
  }

  return rules;
}

function isIgnored(rules: IgnoreRule[], relPath: string, isDir: boolean): boolean {
  let ignored = false;
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) continue;
    if (rule.regex.test(relPath)) ignored = !rule.negated;
  }
  return ignored;
}

// ───────────────────────────────────────────────────────────────────  скан ──

function toPosix(path: string): string {
  return path.split(sep).join('/');
}

function fileId(relPath: string): string {
  return createHash('sha1').update(relPath).digest('hex').slice(0, 10);
}

export type ScanOptions = {
  /** Файл крупнее не читается — но в дереве остаётся: его существование само по себе факт. */
  hardFileCharLimit: number;
};

/**
 * Детерминированная классификация по пути, расширению и имени.
 *
 * Правила однозначные и быстрые — не требуют модели. Если ничего не подошло,
 * возвращает `undefined`: такой файл позже может классифицировать Архитектор.
 */
function classifyFileDeterministic(
  relPath: string,
  ext: string,
  name: string,
): FileClassification | undefined {
  const lowerPath = relPath.toLowerCase();
  const lowerName = name.toLowerCase();

  // Сгенерированные каталоги и артефакты сборки
  if (
    lowerPath.startsWith('dist/') ||
    lowerPath.startsWith('build/') ||
    lowerPath.startsWith('.next/') ||
    lowerPath.startsWith('out/') ||
    lowerPath.startsWith('target/release') ||
    lowerPath.startsWith('target/debug') ||
    lowerPath.includes('/__generated__/') ||
    lowerPath.includes('/.nuxt/') ||
    lowerPath.endsWith('.d.ts') ||
    lowerPath.endsWith('.map')
  ) {
    return {
      category: 'generated',
      source: 'deterministic',
      confidence: 1,
      reason: 'каталог/расширение сборки',
    };
  }

  // Тесты
  if (
    lowerPath.includes('/__tests__/') ||
    lowerPath.includes('/test/') ||
    lowerPath.includes('/tests/') ||
    lowerPath.includes('/__mocks__/') ||
    lowerPath.includes('.test.') ||
    lowerPath.includes('.spec.') ||
    lowerName.endsWith('.test.ts') ||
    lowerName.endsWith('.test.js') ||
    lowerName.endsWith('.spec.ts') ||
    lowerName.endsWith('.spec.js')
  ) {
    return { category: 'test', source: 'deterministic', confidence: 1, reason: 'путь/имя теста' };
  }

  // Документация
  if (
    lowerPath.startsWith('docs/') ||
    lowerPath.startsWith('documentation/') ||
    ext === '.md' ||
    lowerName === 'readme' ||
    lowerName === 'changelog' ||
    lowerName === 'contributing' ||
    lowerName === 'license'
  ) {
    return {
      category: 'docs',
      source: 'deterministic',
      confidence: 1,
      reason: 'путь/расширение документации',
    };
  }

  // Конфигурация
  if (
    lowerName === 'package.json' ||
    lowerName === 'tsconfig.json' ||
    lowerName === 'jsconfig.json' ||
    lowerName.startsWith('.env') ||
    lowerName.endsWith('.config.js') ||
    lowerName.endsWith('.config.ts') ||
    lowerName.endsWith('.config.mjs') ||
    lowerName.endsWith('.config.cjs') ||
    lowerName.endsWith('.json') ||
    lowerName.endsWith('.yaml') ||
    lowerName.endsWith('.yml') ||
    lowerName.endsWith('.toml') ||
    lowerName === 'dockerfile' ||
    lowerName === 'makefile' ||
    lowerName.startsWith('.')
  ) {
    return {
      category: 'config',
      source: 'deterministic',
      confidence: 1,
      reason: 'имя/расширение конфига',
    };
  }

  // Сборка и инструментарий
  if (
    lowerPath.startsWith('scripts/') ||
    lowerPath.startsWith('tools/') ||
    lowerPath.startsWith('.github/workflows/') ||
    lowerPath.startsWith('.husky/') ||
    ext === '.sh' ||
    ext === '.bash'
  ) {
    return {
      category: 'build',
      source: 'deterministic',
      confidence: 1,
      reason: 'путь/расширение инструментов',
    };
  }

  // Статичные ресурсы
  if (
    lowerPath.startsWith('public/') ||
    lowerPath.startsWith('static/') ||
    lowerPath.startsWith('assets/') ||
    ['.png', '.jpg', '.jpeg', '.gif', '.svg', '.ico', '.woff', '.woff2', '.ttf', '.eot'].includes(
      ext,
    )
  ) {
    return {
      category: 'assets',
      source: 'deterministic',
      confidence: 1,
      reason: 'путь/расширение ресурсов',
    };
  }

  // Исходный код (расширения языков программирования)
  const SOURCE_EXTS = new Set([
    '.ts',
    '.tsx',
    '.js',
    '.jsx',
    '.mjs',
    '.cjs',
    '.py',
    '.rb',
    '.go',
    '.rs',
    '.java',
    '.kt',
    '.c',
    '.cpp',
    '.h',
    '.hpp',
    '.cs',
    '.php',
    '.swift',
    '.m',
    '.scala',
    '.clj',
    '.ex',
    '.exs',
  ]);

  if (SOURCE_EXTS.has(ext)) {
    return {
      category: 'source',
      source: 'deterministic',
      confidence: 1,
      reason: 'расширение исходного кода',
    };
  }

  // Не подошло ни под одно правило — будет классифицировать Архитектор
  return undefined;
}

export function scanBeing(rootDir: string, options: ScanOptions): Being {
  const root = resolve(rootDir);
  const files: FileNode[] = [];
  const skipped: { relPath: string; reason: string }[] = [];

  const gitignorePath = join(root, '.gitignore');
  const rules = existsSync(gitignorePath)
    ? parseGitignore(readFileSync(gitignorePath, 'utf-8'))
    : [];

  function walk(dir: string): void {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }

    for (const name of entries.sort()) {
      const absPath = join(dir, name);
      const relPath = toPosix(relative(root, absPath));

      if (ALWAYS_IGNORED.has(name)) continue;

      let stats;
      try {
        stats = statSync(absPath);
      } catch {
        continue;
      }

      const isDir = stats.isDirectory();
      if (isIgnored(rules, relPath, isDir)) continue;

      if (isDir) {
        walk(absPath);
        continue;
      }
      if (!stats.isFile()) continue;

      if (looksSecret(name)) {
        skipped.push({ relPath, reason: 'возможный секрет' });
        continue;
      }
      if (LOCK_FILES.has(name)) {
        skipped.push({ relPath, reason: 'lock-файл' });
        continue;
      }
      if (looksEditorArtifact(name)) {
        skipped.push({ relPath, reason: 'временный файл редактора' });
        continue;
      }

      const ext = extname(name).toLowerCase();
      const isBinary = BINARY_EXTENSIONS.has(ext);
      const tooLarge = stats.size > options.hardFileCharLimit;

      if (tooLarge) {
        skipped.push({ relPath, reason: `слишком большой (${stats.size} байт)` });
      }

      files.push({
        id: fileId(relPath),
        relPath,
        absPath,
        name,
        ext,
        sizeBytes: stats.size,
        isBinary: isBinary || tooLarge,
        lastModified: stats.mtime.toISOString(),
        classification: classifyFileDeterministic(relPath, ext, name),
      });
    }
  }

  walk(root);

  return { rootDir: root, files, tree: renderTree(files), skipped };
}

/** Ограниченный разбор использует тот же запрет секретов и служебных файлов. */
export function isReadableSelectedPath(relPath: string): boolean {
  const parts = relPath.replace(/\\/g, '/').split('/');
  const name = parts.at(-1) ?? '';
  return (
    parts.every((part) => !ALWAYS_IGNORED.has(part)) &&
    !looksSecret(name) &&
    !LOCK_FILES.has(name) &&
    !looksEditorArtifact(name) &&
    !BINARY_EXTENSIONS.has(extname(name).toLowerCase())
  );
}

/** Дерево строкой — вход Архитектора на первом шаге и больше ничей. */
export function renderTree(files: FileNode[]): string {
  type TreeNode = { children: Map<string, TreeNode>; file?: FileNode };
  const root: TreeNode = { children: new Map() };

  for (const file of files) {
    let node = root;
    const parts = file.relPath.split('/');
    parts.forEach((part, index) => {
      let child = node.children.get(part);
      if (!child) {
        child = { children: new Map() };
        node.children.set(part, child);
      }
      if (index === parts.length - 1) child.file = file;
      node = child;
    });
  }

  const lines: string[] = [];
  const render = (node: TreeNode, indent: string): void => {
    const entries = [...node.children.entries()].sort(([a, na], [b, nb]) => {
      const aDir = na.children.size > 0;
      const bDir = nb.children.size > 0;
      if (aDir !== bDir) return aDir ? -1 : 1;
      return a.localeCompare(b);
    });

    for (const [name, child] of entries) {
      if (child.children.size > 0) {
        lines.push(`${indent}${name}/`);
        render(child, indent + '  ');
      } else {
        const size = child.file ? ` (${formatSize(child.file.sizeBytes)})` : '';
        lines.push(`${indent}${name}${size}`);
      }
    }
  };

  render(root, '');
  return lines.join('\n');
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)}K`;
  return `${(bytes / 1024 / 1024).toFixed(1)}M`;
}
