import type { FileCategory } from '@cognidoc/contracts';
import { AuthorRole } from '../config';
import { S } from '../system/io/json';
import type { AuthorSpec } from './types';

/**
 * Классификатор файлов.
 *
 * Вызывается только для файлов, которые детерминированная классификация
 * не смогла отнести ни к одной категории. Смотрит на путь, имя и содержимое
 * (если оно доступно) и решает, к чему файл относится.
 *
 * Это гипотеза с уверенностью, а не факт: классификация может быть
 * пересмотрена на следующем прогоне, если изменились правила или контекст.
 */

export type ClassifierInput = {
  /** Файлы, которые не классифицированы детерминированно. */
  files: {
    relPath: string;
    name: string;
    ext: string;
    sizeBytes: number;
    /** Первые строки содержимого, если файл текстовый и не слишком большой. */
    preview?: string;
  }[];
  /** Дерево проекта для контекста. */
  tree: string;
};

export type ClassifierOutput = {
  classifications: {
    relPath: string;
    category: FileCategory;
    /** Уверенность от 0 до 1. Низкая уверенность означает «не уверен, но похоже на». */
    confidence: number;
    /** Почему отнесли к этой категории. */
    reason: string;
  }[];
};

const SYSTEM = [
  'Ты классифицируешь файлы проекта по их назначению.',
  '',
  'Тебе даны файлы, которые не удалось классифицировать автоматически',
  'по пути и расширению. Для каждого файла определи одну из категорий:',
  '',
  '- source: исходный код проекта (логика, компоненты, модули)',
  '- test: тесты и моки',
  '- config: конфигурация (настройки, схемы, env-шаблоны)',
  '- build: сборка и инструментарий (скрипты деплоя, CI/CD)',
  '- docs: документация (руководства, описания API, примеры)',
  '- assets: статичные ресурсы (изображения, шрифты, стили)',
  '- generated: сгенерированный код (proto, GraphQL, types из схем)',
  '- other: не подходит ни под одну категорию',
  '',
  'Смотри на путь, имя, расширение и превью содержимого (если есть).',
  'Превью показывает только начало файла — этого достаточно, чтобы понять его природу.',
  '',
  'Уверенность (confidence):',
  '- 0.9-1.0: очевидно по содержимому или контексту',
  '- 0.7-0.9: похоже, но есть сомнения',
  '- 0.5-0.7: не уверен, но это лучшая из категорий',
  '',
  'В reason напиши, почему выбрал эту категорию (путь, содержимое, соседние файлы).',
  'Если файл однозначно не подходит никуда, ставь other с низкой уверенностью.',
].join('\n');

const SHAPE = S.object({
  classifications: S.array(
    S.object({
      relPath: S.string('путь к файлу'),
      category: S.string(
        'одна из категорий: source | test | config | build | docs | assets | generated | other',
      ),
      confidence: S.number(0, 1, 'уверенность от 0 до 1'),
      reason: S.string('почему выбрана эта категория'),
    }),
  ),
});

export const classifierSpec: AuthorSpec<ClassifierInput, ClassifierOutput> = {
  role: AuthorRole.Classifier,
  promptVersion: 'classifier.v1',
  system: SYSTEM,
  shape: SHAPE,

  buildPrompt(input) {
    const parts: string[] = [
      'ДЕРЕВО ПРОЕКТА (для контекста):',
      '',
      input.tree,
      '',
      'ФАЙЛЫ ДЛЯ КЛАССИФИКАЦИИ:',
      '',
    ];

    for (const file of input.files) {
      parts.push(`--- ${file.relPath} ---`);
      parts.push(`Имя: ${file.name}`);
      parts.push(`Расширение: ${file.ext || '(нет)'}`);
      parts.push(`Размер: ${file.sizeBytes} байт`);
      if (file.preview) {
        parts.push('Превью содержимого:');
        parts.push(file.preview);
      } else {
        parts.push('(содержимое недоступно или файл бинарный)');
      }
      parts.push('');
    }

    return parts.join('\n');
  },

  finalize(raw, input): ClassifierOutput {
    const value = raw as {
      classifications?: {
        relPath?: string;
        category?: string;
        confidence?: number;
        reason?: string;
      }[];
    };

    const byPath = new Map(input.files.map((f) => [f.relPath, f]));
    const validCategories = new Set<FileCategory>([
      'source',
      'test',
      'config',
      'build',
      'docs',
      'assets',
      'generated',
      'other',
    ]);

    const classifications: ClassifierOutput['classifications'] = [];

    for (const item of value.classifications ?? []) {
      if (!item.relPath || !byPath.has(item.relPath)) continue;

      const category = validCategories.has(item.category as FileCategory)
        ? (item.category as FileCategory)
        : 'other';

      classifications.push({
        relPath: item.relPath,
        category,
        confidence: Math.max(0, Math.min(1, item.confidence ?? 0.5)),
        reason: item.reason || 'без объяснения',
      });
    }

    // Файлы, на которые модель не ответила, помечаем как other с низкой уверенностью
    for (const file of input.files) {
      if (!classifications.some((c) => c.relPath === file.relPath)) {
        classifications.push({
          relPath: file.relPath,
          category: 'other',
          confidence: 0.3,
          reason: 'модель не вернула классификацию',
        });
      }
    }

    return { classifications };
  },
};
