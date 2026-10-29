import { AuthorRole } from '../config';
import { S } from '../system/io/json';
import type { EpistemicVerdict } from '../types';
import type { AuthorSpec } from './types';

/**
 * Философ-эпистемолог.
 *
 * По исходному замыслу он должен был обнаруживать зависимости. Здесь он их
 * не обнаруживает: граф импортов уже построен разбором исходников, точно
 * и бесплатно. Просить это у модели значило бы получить правдоподобный список,
 * в котором встречаются несуществующие файлы.
 *
 * Ему остаётся то, чего парсер дать не может. Импорт говорит «A обращается к B».
 * Он не говорит, что́ из них первично. Конфигурация, контракт и тип первичны
 * по отношению к механизму, даже когда стрелка направлена в другую сторону:
 * тип ничего не импортирует, но определяет всё, что его использует.
 * Первичность — суждение, и вот его-то и выносит эпистемолог.
 */

export type EpistemologistItem = {
  componentId: string;
  relPaths: string[];
  purpose: string;
  /** Факты из графа, не предположения. */
  dependsOn: string[];
  dependentCount: number;
  layer: number;
};

export type EpistemologistInput = {
  items: EpistemologistItem[];
};

export const epistemologistSpec: AuthorSpec<EpistemologistInput, { verdicts: EpistemicVerdict[] }> =
  {
    role: AuthorRole.Epistemologist,
    promptVersion: 'epistemologist.v1',
    system: [
      'Ты философ-эпистемолог, работающий с программной системой.',
      '',
      'Граф зависимостей тебе дан как факт: он получен разбором импортов и не обсуждается.',
      'Твой вопрос другой — что здесь первопричина, а что следствие.',
      '',
      'Направление импорта и первичность — разные вещи. Файл с определениями типов',
      'не импортирует ничего и потому лежит в нулевом слое, но при этом задаёт форму',
      'всему, что его использует: он первичен. Точка входа импортирует всех',
      'и не определяет никого: она вторична, хотя формально зависит от всего.',
      '',
      'Категории kind:',
      '  foundation  — задаёт условия существования остального (конфигурация, окружение, сборка);',
      '  contract    — определяет форму, которой обязаны следовать другие (типы, интерфейсы, схемы);',
      '  mechanism   — реализует поведение внутри заданной формы;',
      '  composition — соединяет механизмы, сам почти ничего не делает (точки входа, сборщики);',
      '  periphery   — не определяет ничего, зависит от многого (утилиты по краю, скрипты).',
      '',
      'primacy — насколько знание об этом элементе необходимо, чтобы понять остальные.',
      '1.0 — без него нельзя объяснить почти ничего; 0.0 — его можно объяснять последним.',
      '',
      'presupposes — что нужно понять раньше этого элемента. Указывай только пути',
      'из предложенного списка. Выдуманный путь делает вывод бесполезным.',
    ].join('\n'),
    shape: S.object({
      verdicts: S.array(
        S.object({
          componentId: S.string('идентификатор из входных данных, скопируй дословно'),
          primacy: S.number(0, 1),
          kind: S.string('foundation | contract | mechanism | composition | periphery'),
          reason: S.string('почему именно так; ссылайся на роль, а не на направление импорта'),
          presupposes: S.array(S.string('путь, который надо понять раньше')),
        }),
      ),
    }),
    buildPrompt(input) {
      const parts: string[] = ['ЭЛЕМЕНТЫ:', ''];

      for (const item of input.items) {
        parts.push(`componentId: ${item.componentId}`);
        parts.push(`  файлы: ${item.relPaths.join(', ')}`);
        parts.push(`  назначение: ${item.purpose}`);
        parts.push(`  слой зависимостей: ${item.layer}`);
        parts.push(
          `  зависит от: ${item.dependsOn.length > 0 ? item.dependsOn.join(', ') : 'ничего внутри проекта'}`,
        );
        parts.push(`  от него зависят: ${item.dependentCount} файл(ов)`);
        parts.push('');
      }

      parts.push('Вынеси вердикт по каждому элементу. Ни один не пропусти.');

      return parts.join('\n');
    },
    finalize(raw) {
      const value = raw as { verdicts: EpistemicVerdict[] };
      const allowed = new Set(['foundation', 'contract', 'mechanism', 'composition', 'periphery']);

      return {
        verdicts: value.verdicts.map((verdict) => ({
          ...verdict,
          // Категория — закрытый список, а не свободный текст: дальше по ней сортируют.
          kind: allowed.has(verdict.kind)
            ? verdict.kind
            : ('mechanism' as EpistemicVerdict['kind']),
        })),
      };
    },
  };
