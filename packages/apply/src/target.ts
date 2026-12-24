import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { planTargetSchema, type PlanTarget } from './schema';

/** Корень общий для разных способов открыть одну папку, включая ссылку на неё. */
export async function workspaceRootId(projectDir: string): Promise<string> {
  const root = await realpath(resolve(projectDir));
  const canonical = process.platform === 'win32' ? root.replaceAll('\\', '/').toLowerCase() : root;
  return createHash('sha256').update(canonical).digest('hex');
}

export async function assertPlanTarget(projectDir: string, target: PlanTarget): Promise<void> {
  const parsed = planTargetSchema.safeParse(target);
  if (!parsed.success) throw new Error('Некорректная целевая галактика target');
  if (parsed.data.rootId !== (await workspaceRootId(projectDir))) {
    throw new Error('План подготовлен для другой папки галактики ' + parsed.data.galaxyName);
  }
}

/** Сверяет план с ранее полученными метаданными, включая исчезновение привязки. */
export function assertSameTarget(
  expected: PlanTarget | undefined,
  actual: PlanTarget | undefined,
): void {
  if (
    (expected === undefined) !== (actual === undefined) ||
    expected?.rootId !== actual?.rootId ||
    expected?.galaxyName !== actual?.galaxyName ||
    expected?.universe !== actual?.universe ||
    expected?.projectId !== actual?.projectId
  ) {
    throw new Error('Целевая галактика плана изменилась');
  }
}
