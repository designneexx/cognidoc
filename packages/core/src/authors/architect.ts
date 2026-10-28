import { AuthorRole } from '../config';
import { S } from '../system/io/json';
import type { ArchitectSketch, ArchitectView, SynthesisNode } from '../types';
import type { AuthorSpec } from './types';

/**
 * Архитектор ПО.
 *
 * Выходит дважды и в двух разных состояниях. Первый раз — по одной лишь
 * файловой структуре: у него мало деталей, он честно строит гипотезы
 * и заранее знает, что часть из них ложна. Второй раз — когда команда
 * вернула отчёты, и гипотезы надо признать или отвергнуть.
 *
 * На втором заходе он видит только корни дерева синтеза, а не сырые
 * представления файлов: иначе весь смысл иерархического сжатия теряется,
 * и контекст взрывается ровно там, где его берегли.
 */

// ────────────────────────────────────────────────────── заход 1: черновик ──

export type SketchInput = {
  tree: string;
  fileCount: number;
  skipped: { relPath: string; reason: string }[];
};

export const architectSketchSpec: AuthorSpec<SketchInput, ArchitectSketch> = {
  role: AuthorRole.Architect,
  promptVersion: 'architect.sketch.v1',
  system: [
    'Ты архитектор программного обеспечения.',
    'Ты видишь только файловую структуру проекта — ни строки кода.',
    '',
    'Твоя задача — построить предварительное представление: что это за проект,',
    'из каких модулей и слоёв он вероятно состоит, и почему ты так решил.',
    '',
    'Дисциплина вывода:',
    '- ты рассуждаешь от имён, расширений, вложенности и соседства файлов, и только;',
    '- ты не утверждаешь того, что можно узнать лишь из содержимого;',
    '- каждой гипотезе ставишь честную вероятность: 0.9 — почти наверняка,',
    '  0.5 — правдоподобно, 0.2 — догадка;',
    '- ты обязан перечислить, чего именно тебе не хватает. Этот список пойдёт',
    '  остальной команде как задание, поэтому он важнее самих гипотез.',
  ].join('\n'),
  shape: S.object({
    projectName: S.string('вероятное имя проекта'),
    guess: S.string('чем этот проект занимается, 2-3 предложения'),
    hypotheses: S.array(
      S.object({
        statement: S.string('утверждение о структуре, слое или модуле'),
        confidence: S.number(0, 1, 'вероятность от 0 до 1'),
      }),
    ),
    unknowns: S.array(S.string('что нельзя понять по структуре и нужно прочитать')),
  }),
  buildPrompt(input) {
    const skippedNote =
      input.skipped.length > 0
        ? `\nНе читается (${input.skipped.length}): ${input.skipped
            .slice(0, 20)
            .map((item) => `${item.relPath} — ${item.reason}`)
            .join(', ')}`
        : '';

    return [
      `Файлов в проекте: ${input.fileCount}.`,
      skippedNote,
      '',
      'Структура:',
      '',
      input.tree,
    ].join('\n');
  },
};

// ───────────────────────────────────────────────────────── заход 2: итог ──

export type FinalViewInput = {
  sketch: ArchitectSketch;
  roots: SynthesisNode[];
  technologies: string[];
  layerSummary: { layer: number; paths: string[] }[];
  cycles: string[][];
};

/**
 * Архитектор не выдаёт проверяемых утверждений со ссылками на строки, и это
 * установлено опытом. В первом рабочем прогоне у него запросили evidence —
 * он проставил fromLine: 1, toLine: 1 во все шестнадцать утверждений, и Критик
 * все шестнадцать отверг. Иначе и быть не могло: Архитектор видит сводки синтеза,
 * а не код, и номеров строк у него физически нет.
 *
 * Ссылаться на строки может только тот, кто их видел, — Инженер. Поэтому
 * утверждения рождаются там, а наверх поднимаются отбором, а не пересочинением.
 * Архитектору остаётся структура: слои, границы, что подтвердилось и что нет.
 */
export const architectFinalSpec: AuthorSpec<FinalViewInput, Omit<ArchitectView, 'claims'>> = {
  role: AuthorRole.Architect,
  promptVersion: 'architect.final.v2',
  system: [
    'Ты архитектор программного обеспечения. Команда вернула отчёты, и теперь',
    'твоё предварительное представление нужно привести в соответствие с фактами.',
    '',
    'Порядок работы:',
    '1. Пройди по своим прежним гипотезам. Каждую отнеси либо в confirmed,',
    '   либо в refuted. Гипотеза, о которой отчёты ничего не говорят, не подтверждена —',
    '   ей место в unknowns, а не в confirmed.',
    '2. Опиши архитектуру так, как она есть по отчётам, а не как ты её предполагал.',
    '3. Говори только о том, что есть в отчётах. Ты не видел кода и не можешь',
    '   ссылаться на конкретные строки — этого от тебя и не требуется.',
    '   Отдельные проверяемые факты соберут из отчётов инженеров без тебя.',
    '',
    'Признать свою гипотезу ошибочной — нормальный результат работы, а не провал.',
  ].join('\n'),
  shape: S.object({
    projectName: S.string('имя проекта'),
    purpose: S.string('назначение проекта, 3-5 предложений'),
    architecture: S.string('как проект устроен: слои, поток управления, границы'),
    layers: S.array(
      S.object({
        name: S.string('название слоя'),
        role: S.string('за что слой отвечает'),
        paths: S.array(S.string('путь к файлу или каталогу')),
      }),
    ),
    technologies: S.array(S.string('технология, библиотека, инструмент')),
    confirmed: S.array(S.string('подтвердившаяся гипотеза')),
    refuted: S.array(S.string('опровергнутая гипотеза и чем именно')),
    unknowns: S.array(S.string('что осталось неизвестным')),
  }),
  buildPrompt(input) {
    const parts: string[] = [];

    parts.push('ТВОИ ПРЕЖНИЕ ГИПОТЕЗЫ (по одной структуре, до чтения кода):');
    for (const hypothesis of input.sketch.hypotheses) {
      parts.push(`- [${hypothesis.confidence.toFixed(2)}] ${hypothesis.statement}`);
    }

    parts.push('', 'ОТЧЁТЫ КОМАНДЫ (сведённые по группам):');
    for (const root of input.roots) {
      parts.push('', `## ${root.groupName} — ${root.title}`);
      parts.push(root.summary);
      for (const point of root.keyPoints) parts.push(`- ${point}`);
      parts.push(`Охват: ${root.coveredPaths.slice(0, 25).join(', ')}`);
    }

    if (input.layerSummary.length > 0) {
      parts.push('', 'СЛОИ ЗАВИСИМОСТЕЙ (0 — ни от чего не зависит, посчитано по импортам):');
      for (const layer of input.layerSummary) {
        parts.push(`- слой ${layer.layer}: ${layer.paths.slice(0, 15).join(', ')}`);
      }
    }

    if (input.cycles.length > 0) {
      parts.push('', 'ЦИКЛИЧЕСКИЕ ЗАВИСИМОСТИ (факт, найдено разбором импортов):');
      for (const cycle of input.cycles) parts.push(`- ${cycle.join(' ⇄ ')}`);
    }

    if (input.technologies.length > 0) {
      parts.push('', `ВНЕШНИЕ ЗАВИСИМОСТИ: ${input.technologies.slice(0, 60).join(', ')}`);
    }

    return parts.join('\n');
  },
};
