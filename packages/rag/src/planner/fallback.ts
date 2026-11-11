import type { Instructions, PlanStep } from '@cognidoc/apply';

/**
 * Откат шагов и операции к шагам.
 *
 * Здесь собраны две страховки, без которых план бывает бесполезен.
 *
 * Первая: модель пишет только операции, считая шаги лишними. Операции — это
 * «файл целиком»; по ним не видно, что именно поменялось и зачем, поэтому
 * шаги выводятся из операций, а не выдумываются.
 *
 * Вторая: модель пишет шаги без номера или не по порядку. Номер шага нужен,
 * чтобы читатель видел последовательность, а не набор строк.
 */

export function withFallbackSteps(plan: Instructions): Instructions {
  if (plan.steps.length > 0) return plan;

  const steps: PlanStep[] = plan.operations.map((operation, index) => ({
    order: index + 1,
    title:
      operation.op === 'install'
        ? 'Установить ' + operation.packages.join(', ')
        : operation.op === 'delete'
          ? 'Удалить файл'
          : 'Изменить файл',
    file: operation.op === 'install' ? 'package.json' : operation.path,
    entity: '',
    place: '',
    action:
      operation.op === 'install'
        ? `Добавить зависимости: ${operation.packages.join(', ')}`
        : operation.op === 'delete'
          ? 'Удалить файл целиком'
          : operation.op === 'patch'
            ? 'Заменить участок на предложенный'
            : 'Заменить содержимое файла на предложенное',
    why: operation.reason ?? '',
    code: '',
  }));

  return { ...plan, steps };
}
