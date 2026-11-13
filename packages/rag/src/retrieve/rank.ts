import type { CorpusPage } from '../corpus/types';
import { stemsOf } from './lexical';

/**
 * Контекстное ранжирование уже найденных кандидатов.
 *
 * Релевантность отвечает «про что страница», контекст — «та ли это страница
 * для этого вопроса». Вопрос «какой командой запустить» и вопрос «как устроен
 * разбор» релевантны к одним и тем же манифестам, но отвечает на них разный:
 * в первом нужен корневой `package.json`, во втором — код разбора.
 *
 * Поправка ограничена долей шкалы (см. `LAMBDA`): она упорядочивает близких
 * соседей и не поднимает наверх то, что нашлось вовсе без попадания.
 * Кандидатов она не добавляет — только упорядочивает уже найденных.
 */

/**
 * Вес контекста относительно релевантности.
 *
 * Оценки прямых попаданий живут в [1, 2] (`DIRECT_BASE` плюс сходство), так
 * что 0.5 — это до половины шкалы, когда контекст совпал полностью. Столько
 * оказалось нужным не по вкусу, а по замеру: на двенадцати типовых вопросах
 * сетка весов дала MRR 0.176 без поправки, 0.225 при 0.18 и 0.313 при 0.25+,
 * а после 0.5 — плато. При 0.5 ни один вопрос не ухудшился, три поднялись,
 * два вошли в топ-6 с последних мест.
 *
 * Почему так много: релевантность упирается в потолок. Четыре страницы с
 * одинаковым сходством 1.0 неразличимы, и решить, какая из них отвечает на
 * вопрос, может только контекст — роль файла и намерение вопроса.
 */
const LAMBDA = 0.5;

/** Роль файла в проекте — грубая, тут важна пригодность, а не точность. */
export type PageRole =
  | 'root-manifest'
  | 'manifest'
  | 'config'
  | 'test'
  | 'docs'
  | 'frontend'
  | 'cli'
  | 'source';

/** Что спрашивают: намерение вопроса. */
export type Intent = 'run' | 'frontend' | 'test' | 'docs' | 'graph' | 'architecture';

/**
 * Слова вопроса, указывающие на намерение.
 *
 * Основа сравнения та же, что у лексики (`stemsOf`), иначе «запустить» в
 * вопросе не совпадёт с «запуск» в этом списке. Список короткий и явный:
 * расширять его словами общего смысла значит возвращать шум.
 */
const INTENT_WORDS: Record<Intent, string[]> = {
  run: ['запус', 'команд', 'скрипт', 'собрат', 'сборк', 'старт', 'рас', 'npm', 'build'],
  frontend: ['интерф', 'фронт', 'компонент', 'страниц', 'отображ', 'кнопк', 'экран', 'ui'],
  test: ['тест', 'провер', 'spec', 'vitest'],
  docs: ['документац', 'описан', 'страниц'],
  graph: ['граф', 'зависим', 'сло', 'цикл', 'связ'],
  architecture: ['устро', 'архитект', 'оркестр', 'механизм', 'порядок'],
};

/** Роль по пути: единственное, что о файле известно без модели. */
export function roleOf(page: CorpusPage): PageRole {
  const path = page.path;
  const name = path.split('/').pop() ?? '';

  if (page.kind === 'overview') return 'docs';
  if (page.kind === 'category') return 'docs';
  if (!path.includes('/') && name === 'package.json') return 'root-manifest';
  if (name === 'package.json') return 'manifest';
  if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(name) || path.includes('/__tests__/')) return 'test';
  if (name.endsWith('.md') || path.startsWith('docs/') || path.includes('/docs/')) return 'docs';
  if (path.startsWith('packages/web-docs/') || name.endsWith('.tsx')) return 'frontend';
  if (path.startsWith('packages/cli/') || name === 'bin.ts' || path.includes('/cli/')) return 'cli';
  if (
    name.endsWith('.config.ts') ||
    name.endsWith('.config.js') ||
    name.endsWith('.config.mjs') ||
    name.startsWith('tsconfig') ||
    name.startsWith('.env') ||
    name.startsWith('Dockerfile') ||
    name.startsWith('docker-compose')
  ) {
    return 'config';
  }

  return 'source';
}

/** Намерения вопроса по основам его слов. */
export function intentsOf(question: string): Set<Intent> {
  const stems = stemsOf(question);
  const found = new Set<Intent>();

  for (const [intent, words] of Object.entries(INTENT_WORDS) as [Intent, string[]][]) {
    if (stems.some((stem) => words.some((word) => stem.startsWith(word.slice(0, 5))))) {
      found.add(intent);
    }
  }

  return found;
}

/**
 * Насколько роль страницы подходит к намерению: 0 — никак, 1 — это она.
 *
 * Числа — не измерение, а порядок: команды живут в манифестах, интерфейс —
 * во фронтенд-пакете, устройство цикла — в исходниках. Половина у `root-manifest`
 * при намерении «запуск» ниже единицы намеренно: не всякий вопрос о запуске
 * адресован корню, но если адресован — он должен обогнать пакетные манифесты.
 */
function roleFit(role: PageRole, intents: Set<Intent>): number {
  let best = 0;

  for (const intent of intents) {
    if (intent === 'run') {
      if (role === 'root-manifest') best = Math.max(best, 1);
      if (role === 'manifest' || role === 'config') best = Math.max(best, 0.6);
    }
    if (intent === 'frontend' && role === 'frontend') best = Math.max(best, 1);
    if (intent === 'test' && role === 'test') best = Math.max(best, 1);
    if (intent === 'docs' && role === 'docs') best = Math.max(best, 0.8);
    // Граф и архитектура — это код: манифесты к ним не относятся, даже если
    // в них есть слово «сборка».
    if ((intent === 'graph' || intent === 'architecture') && role === 'source') {
      best = Math.max(best, 0.5);
    }
  }

  return best;
}

/**
 * Структурный вес: корень проекта важнее глубины, тесты и конфиги — ниже.
 *
 * Граф даёт то же с другой стороны: страница, на которую ссылаются многие
 * сущности, описывает нечто, чем пользуются. Считается дёшево — по числу
 * зависимых у сущностей страницы, без обхода всего графа.
 */
function structuralFit(page: CorpusPage): number {
  let score = 0;

  if (!page.path.includes('/')) score += 0.5;
  if (page.kind === 'overview') score += 0.3;

  const dependents = page.nodes.reduce((sum, node) => sum + (node.dependents ?? []).length, 0);
  score += Math.min(dependents / 20, 0.3);

  if (roleOf(page) === 'test') score -= 0.3;

  return Math.max(0, Math.min(1, score));
}

/** Поправка к релевантности: роль и структура страницы против намерения вопроса. */
export function contextFit(page: CorpusPage, intents: Set<Intent>): number {
  if (intents.size === 0) return 0;

  return 0.7 * roleFit(roleOf(page), intents) + 0.3 * structuralFit(page);
}

/**
 * Переупорядочивает найденных кандидатов с учётом контекста.
 *
 * Новых страниц не добавляет: на вход идут только те, что нашли лексика и
 * семантика. Сортировка устойчивая — при равной итоговой оценке порядок
 * релевантности сохраняется, чтобы контекст не перемешивал равных.
 */
export function rankWithContext<T extends { page: CorpusPage; score: number }>(
  hits: T[],
  question: string,
  lambda: number = LAMBDA,
): T[] {
  const intents = intentsOf(question);
  if (intents.size === 0 || hits.length < 2) return hits;

  return hits
    .map((hit, index) => ({
      hit,
      index,
      weighted: hit.score + lambda * contextFit(hit.page, intents),
    }))
    .sort((left, right) => right.weighted - left.weighted || left.index - right.index)
    .map((item) => item.hit);
}
