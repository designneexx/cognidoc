import { createHash } from 'node:crypto';
import type {
  Fingerprint,
  Provenance,
  Snapshot,
  SnapshotKind,
  SnapshotStatus,
} from '@cognidoc/contracts';
import { version } from '../../../package.json';

/**
 * Хелперы для работы со снимками.
 *
 * Создание fingerprint, provenance, генерация id.
 */

/**
 * Создаёт отпечаток входов для снимка.
 *
 * @param inputs - Список входных данных в формате 'тип:значение' или объект для хеширования
 * @param rulesVersion - Версия правил/промптов (например, 'architect.v2', 'engineer.v1')
 */
export function createFingerprint(inputs: string[] | object, rulesVersion: string): Fingerprint {
  const inputList = Array.isArray(inputs) ? inputs : [JSON.stringify(inputs)];
  const combined = [...inputList, rulesVersion].join('\n');
  const inputHash = createHash('sha256').update(combined).digest('hex').slice(0, 16);

  return {
    inputHash,
    rulesVersion,
    inputs: inputList.slice(0, 100), // Лимит для читаемости
  };
}

/**
 * Создаёт provenance для нового снимка.
 */
export function createProvenance(opts?: { derivedFrom?: string; note?: string }): Provenance {
  return {
    createdAt: new Date().toISOString(),
    createdBy: `cognidoc-core@${version}`,
    derivedFrom: opts?.derivedFrom,
    note: opts?.note,
  };
}

/**
 * Генерирует уникальный id снимка.
 *
 * Формат: <kind>-<timestamp>-<random>
 * Например: inventory-20241112-a3f7
 */
export function generateSnapshotId(kind: SnapshotKind): string {
  const timestamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const random = Math.random().toString(36).slice(2, 6);
  return `${kind}-${timestamp}-${random}`;
}

/**
 * Создаёт снимок с заполненными метаданными.
 */
export function createSnapshot<T>(opts: {
  kind: SnapshotKind;
  projectId: string;
  fingerprint: Fingerprint;
  payload: T;
  status?: SnapshotStatus;
  provenance?: Partial<Provenance>;
}): Snapshot<T> {
  return {
    id: generateSnapshotId(opts.kind),
    kind: opts.kind,
    projectId: opts.projectId,
    fingerprint: opts.fingerprint,
    provenance: createProvenance({
      derivedFrom: opts.provenance?.derivedFrom,
      note: opts.provenance?.note,
    }),
    status: opts.status ?? 'draft',
    payload: opts.payload,
  };
}
