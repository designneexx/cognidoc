import type pg from 'pg';

/**
 * Документация проекта в базе: запись, чтение активной, уборка старой.
 *
 * Хранится текстом JSON ровно в том виде, в каком её пишет ядро: так база не
 * уступает файлу ни полем, ни порядком страниц, а фронт получает её без
 * повторной сериализации — 6–7 МБ на этом проекте.
 */

/** Пул или клиент транзакции: запись идёт внутри публикации поколения. */
type Queryable = Pick<pg.Pool, 'query'> | Pick<pg.PoolClient, 'query'>;

export type StoredDocumentation = {
  generation: string;
  /** JSON-текст документации. */
  content: string;
};

/** Есть ли документация у поколения: без неё поколение не опубликовано полностью. */
export async function hasDocumentation(
  db: Queryable,
  projectId: string,
  generation: string,
): Promise<boolean> {
  const result = await db.query(
    'SELECT 1 FROM cognidoc_documentation WHERE project_id = $1 AND generation = $2',
    [projectId, generation],
  );

  return (result.rowCount ?? 0) > 0;
}

/** Записывает документацию поколения; повторная запись заменяет прежнюю. */
export async function writeDocumentation(
  db: Queryable,
  input: { projectId: string; generation: string; generatedAt: string; content: string },
): Promise<void> {
  await db.query(
    `INSERT INTO cognidoc_documentation (project_id, generation, generated_at, content)
     VALUES ($1, $2, $3, $4::json)
     ON CONFLICT (project_id, generation) DO UPDATE SET
       generated_at = EXCLUDED.generated_at,
       content = EXCLUDED.content,
       created_at = now()`,
    [input.projectId, input.generation, input.generatedAt, input.content],
  );
}

const activeDocument = `FROM cognidoc_documentation d
       JOIN cognidoc_index_state s
         ON s.project_id = d.project_id AND s.active_generation = d.generation
      WHERE d.project_id = $1`;

/** Версия строки для локального кэша графа. Учитываем и замену того же поколения. */
export async function activeRevision(
  db: Queryable,
  projectId: string,
): Promise<string | undefined> {
  const result = await db.query<{ revision: string }>(
    `SELECT d.generation || ':' || d.created_at::text || ':' || d.xmin::text AS revision
       ${activeDocument}`,
    [projectId],
  );
  return result.rows[0]?.revision;
}

/**
 * Документация активного поколения или `undefined`, если её ещё не публиковали.
 *
 * Берётся через указатель активного поколения, а не «самая свежая запись»:
 * иначе частично опубликованное поколение стало бы видно раньше векторов.
 */
export async function readActiveDocumentation(
  db: Queryable,
  projectId: string,
): Promise<StoredDocumentation | undefined> {
  const result = await db.query<{ generation: string; content: string }>(
    `SELECT d.generation, d.content::text AS content ${activeDocument}`,
    [projectId],
  );

  return result.rows[0];
}

/** Удаляет документацию поколения, ставшего неактивным. */
export async function deleteDocumentation(
  db: Queryable,
  projectId: string,
  generation: string,
): Promise<void> {
  await db.query('DELETE FROM cognidoc_documentation WHERE project_id = $1 AND generation = $2', [
    projectId,
    generation,
  ]);
}
