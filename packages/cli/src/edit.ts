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

/** Код шага печатается с отступом, но без переформатирования: это фрагмент. */
function indent(code: string): string {
  return code
    .split('\n')
    .map((line) => `     ${line}`)
    .join('\n');
}

export async function runEdit(options: EditOptions): Promise<void> {
  const { instructions, dropped } = await loadInstructions(options.source);
  if (instructions.target) {
    const { universe, galaxyName } = instructions.target;
    process.stdout.write(`Целевая галактика · ${universe} · ${galaxyName}\n`);
  }

  process.stdout.write(`\n${instructions.summary}\n\n`);

  if (instructions.steps.length > 0) {
    process.stdout.write('Что менять:\n');
    for (const step of instructions.steps) {
      const where = [step.file, step.entity, step.place].filter(Boolean).join(' · ');
      process.stdout.write(`  ${step.order}. ${step.title}\n     ${where}\n     ${step.action}\n`);
      // Код печатается целиком: когда операцию применить нельзя, это
      // единственное, по чему правку можно сделать руками.
      if (step.code) process.stdout.write(`\n${indent(step.code)}\n\n`);
      if (step.why) process.stdout.write(`     Почему: ${step.why}\n`);
    }
    process.stdout.write('\n');
  }

  /**
   * Отброшенные операции показываются всегда, а не только при --verbose.
   * Это просьбы, которые не будут выполнены: молчать о них значит выдать
   * неполный результат за полный.
   */
  if (dropped.length > 0) {
    process.stdout.write('Отброшено при разборе:\n');
    for (const item of dropped) process.stdout.write(`  ✗ ${item.where} — ${item.reason}\n`);
    process.stdout.write('\n');
  }

  const report = await execute(instructions, {
    projectDir: options.projectDir,
    dryRun: !options.apply,
    allowInstall: options.allowInstall,
  });

  process.stdout.write(`${renderReport(report, options.apply)}\n`);

  if (report.failed.length > 0) process.exitCode = 1;
}
