import { execute, loadInstructions, type ExecuteReport } from '@cognidoc/apply';

/**
 * Команда edit: применить инструкции над проектом.
 *
 * По умолчанию ничего не меняет — показывает план. Применение требует явного
 * --yes, и это не перестраховка: источником инструкций служит модель, а ценой
 * ошибки — испорченный или удалённый код. Показ плана стоит секунду,
 * восстановление по памяти — вечер.
 */

export type EditOptions = {
  source: string;
  projectDir: string;
  apply: boolean;
  allowInstall: boolean;
};

function renderReport(report: ExecuteReport, apply: boolean): string {
  const lines = report.applied.map((item) => `  ${item.op} ${item.target} — ${item.status}`);
  const problems = report.failed.map((item) => `  ✗ ${item.op} ${item.target} — ${item.status}`);

  return [
    ...lines,
    ...problems,
    '',
    apply
      ? `Применено: ${report.applied.length}, отказов: ${report.failed.length}`
      : `План: ${report.applied.length} операций, отказов: ${report.failed.length}`,
    report.backupDir ? `Резервная копия: ${report.backupDir}` : '',
    apply ? '' : 'Ничего не изменено. Чтобы применить, повторите с --yes',
    '',
  ]
    .filter((line) => line !== '')
    .join('\n');
}

export async function runEdit(options: EditOptions): Promise<void> {
  const instructions = await loadInstructions(options.source);

  process.stdout.write(`\n${instructions.summary}\n\n`);

  const report = await execute(instructions, {
    projectDir: options.projectDir,
    dryRun: !options.apply,
    allowInstall: options.allowInstall,
  });

  process.stdout.write(`${renderReport(report, options.apply)}\n`);

  if (report.failed.length > 0) process.exitCode = 1;
}
