import { stat } from 'node:fs/promises';
import { join } from 'pathe';
import type { DocIndex } from './load';

/**
 * Устаревание документации.
 *
 * Документация — снимок: она описывает код таким, каким он был в момент
 * генерации. Плагин, который этого не замечает, опаснее отсутствия плагина: он
 * уверенно описывает функции, которых уже нет, и модель принимает это за факт.
 * Признак простой и достаточный — mtime файлов новее `generatedAt`.
 */

export type DriftEntry = {
  relPath: string;
  /** Когда файл менялся в последний раз. */
  changedAt: string;
};

export type DriftReport = {
  generatedAt: string;
  generatedAtMs: number;
  checked: number;
  /** Файлы, изменённые после генерации. */
  changed: DriftEntry[];
  /** Файлы, которых больше нет на диске. */
  missing: string[];
};

/**
 * Проверяет файлы корпуса против времени генерации.
 *
 * Читается только `stat`, а не содержимое: цель — узнать, стоит ли вообще
 * поднимать тревогу, а не переписать документацию.
 */
export async function detectDrift(
  index: DocIndex,
  projectDir: string,
  limit: number,
): Promise<DriftReport> {
  const generatedAtMs = Date.parse(index.doc.generatedAt);
  const paths = index.pages.map((page) => page.relPath);
  const changed: DriftEntry[] = [];
  const missing: string[] = [];

  // Проверяем параллельно: на сотне файлов последовательный stat даёт заметную
  // паузу при живом диске, а тут нет ни общего состояния, ни порядка.
  const results = await Promise.all(
    paths.map(async (relPath) => {
      try {
        const info = await stat(join(projectDir, relPath));

        return { relPath, mtimeMs: info.mtimeMs };
      } catch {
        return { relPath, mtimeMs: undefined };
      }
    }),
  );

  for (const item of results) {
    if (item.mtimeMs === undefined) {
      missing.push(item.relPath);
      continue;
    }
    if (Number.isNaN(generatedAtMs)) continue;
    // Допуск в секунду: файловая система округляет mtime, и без него файл,
    // записанный в ту же секунду, что и документация, считался бы новее.
    if (item.mtimeMs > generatedAtMs + 1000) {
      changed.push({ relPath: item.relPath, changedAt: new Date(item.mtimeMs).toISOString() });
    }
  }

  changed.sort((left, right) => right.changedAt.localeCompare(left.changedAt));

  return {
    generatedAt: index.doc.generatedAt,
    generatedAtMs,
    checked: paths.length,
    changed: changed.slice(0, limit),
    missing,
  };
}

export function renderDrift(report: DriftReport): string {
  const parts: string[] = [
    `Документация сгенерирована: ${report.generatedAt}`,
    `Проверено файлов: ${report.checked}`,
  ];

  if (report.changed.length === 0 && report.missing.length === 0) {
    parts.push('Изменений после генерации нет — срез актуален.');

    return parts.join('\n');
  }

  if (report.changed.length > 0) {
    parts.push('', `Изменены после генерации (${report.changed.length}):`);
    for (const item of report.changed) parts.push(`- ${item.relPath} — ${item.changedAt}`);
    parts.push(
      '',
      'ВНИМАНИЕ: по этим файлам документация может расходиться с кодом. Проверяй утверждения по исходнику, а не только по странице.',
    );
  }

  if (report.missing.length > 0) {
    parts.push('', `Исчезли с диска (${report.missing.length}):`);
    for (const path of report.missing) parts.push(`- ${path}`);
  }

  return parts.join('\n');
}
