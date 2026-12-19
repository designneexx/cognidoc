import type pg from 'pg';
import { indexIdentity } from './config';
import { deleteDocumentation, writeDocumentation } from './documentation';
import { warn } from './log';
import type { LockedSync, SyncDeps } from './sync';

/**
 * Публикация поколения: момент, когда новое поколение становится видимым.
 *
 * Отделена от синхронизации, потому что у неё другая гарантия: запись
 * векторов атомарной сделать нельзя, а публикацию — можно и нужно.
 */

/**
 * Документация и указатель — одной транзакцией.
 *
 * Это единственный момент, когда поколение становится видимым, и оно
 * становится видимым целиком: поиск, корпус и фронт меняют версию вместе.
 * Отдельное соединение — потому что на пуле `BEGIN` и запросы попали бы
 * в разные сессии.
 */
export async function publish(options: LockedSync, generation: string): Promise<void> {
  const { config, client, progress } = options;
  progress?.({
    stage: 'commit',
    done: 0,
    total: 0,
    message: 'Сохраняю документацию и переключаю активное поколение.',
  });

  try {
    await client.query('BEGIN');
    await writeDocumentation(client, {
      projectId: config.projectId,
      generation,
      generatedAt: options.generatedAt,
      content: options.documentation,
    });
    await switchPointer(client, options, generation);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
  progress?.({ stage: 'commit', done: 0, total: 0, message: 'Новое поколение доступно в Вики.' });
}

async function switchPointer(
  client: pg.PoolClient,
  options: LockedSync,
  generation: string,
): Promise<void> {
  const { config } = options;
  const identity = indexIdentity(config);

  await client.query(
    `INSERT INTO cognidoc_index_state
       (project_id, active_generation, artifact_generated_at, embed_model, dimensions, updated_at)
     VALUES ($1, $2, $3, $4, $5, now())
     ON CONFLICT (project_id) DO UPDATE SET
       active_generation = EXCLUDED.active_generation,
       artifact_generated_at = EXCLUDED.artifact_generated_at,
       embed_model = EXCLUDED.embed_model,
       dimensions = EXCLUDED.dimensions,
       updated_at = now()`,
    [config.projectId, generation, options.generatedAt, identity.model, identity.dimensions],
  );
}

/**
 * Уборка старого поколения — после публикации: она не критична, и её сбой
 * не должен отменять уже видимый новый индекс.
 */
export async function retire(
  options: LockedSync,
  deps: SyncDeps,
  generation: string,
): Promise<void> {
  try {
    options.progress?.({
      stage: 'cleanup',
      done: 0,
      total: 0,
      message: 'Удаляю предыдущее поколение индекса.',
    });
    await deps.clear(generation);
    await deleteDocumentation(options.client, options.config.projectId, generation);
  } catch (error) {
    warn(`старое поколение ${generation} не удалено: ${String(error)}`);
  }
}

/** Удаляет только старую документацию лексического поколения, без доступа к pgvector. */
export async function retireLexical(options: LockedSync, generation: string): Promise<void> {
  try {
    options.progress?.({
      stage: 'cleanup',
      done: 0,
      total: 0,
      message: 'Удаляю предыдущую версию документации.',
    });
    await deleteDocumentation(options.client, options.config.projectId, generation);
  } catch (error) {
    warn(`старое поколение ${generation} не удалено: ${String(error)}`);
  }
}
