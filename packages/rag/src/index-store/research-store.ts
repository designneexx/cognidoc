import type pg from 'pg';
import type { RunState } from '../chat/control';

export type FileResearchKey = {
  path: string;
  fileFingerprint: string;
  configFingerprint: string;
  contextFingerprint: string;
};
export type FileResearchEntry = {
  key: FileResearchKey;
  documentation: unknown;
  dependencies: Record<string, string>;
  rulesVersion: string;
  createdAt?: string;
};
export type ResearchRun = {
  id: string;
  token: string;
  parentRunId?: string;
  question: string;
  state: RunState;
  answer: string;
  trace: unknown[];
  rating?: 'good' | 'bad';
  createdAt: string;
  updatedAt: string;
};
export type ResearchStore = {
  getFile(path: string): Promise<FileResearchEntry | undefined>;
  listFiles(): Promise<FileResearchEntry[]>;
  putFile(entry: FileResearchEntry): Promise<void>;
  getRun(id: string): Promise<ResearchRun | undefined>;
  saveRun(run: ResearchRun): Promise<void>;
  rateRun(id: string, token: string, rating: 'good' | 'bad'): Promise<boolean>;
  findApproved(question: string, limit?: number): Promise<ResearchRun[]>;
};

/** Документация файлов и подтверждённые исследования не зависят от поколения общего индекса. */
export function createResearchStore(pool: pg.Pool, projectId: string): ResearchStore {
  return {
    async listFiles() {
      const result = await pool.query<{ data: FileResearchEntry }>(
        'SELECT data FROM cognidoc_file_research WHERE project_id = $1 ORDER BY path',
        [projectId],
      );
      return result.rows.map((row) => row.data);
    },
    async getFile(path) {
      const result = await pool.query<{ data: FileResearchEntry }>(
        'SELECT data FROM cognidoc_file_research WHERE project_id = $1 AND path = $2',
        [projectId, path],
      );
      return result.rows[0]?.data;
    },
    async putFile(entry) {
      await pool.query(
        `INSERT INTO cognidoc_file_research (project_id, path, data)
        VALUES ($1, $2, $3::jsonb) ON CONFLICT (project_id, path)
        DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
        [projectId, entry.key.path, JSON.stringify(entry)],
      );
    },
    async getRun(id) {
      const result = await pool.query<{ data: ResearchRun }>(
        'SELECT data FROM cognidoc_research_runs WHERE project_id = $1 AND id = $2',
        [projectId, id],
      );
      return result.rows[0]?.data;
    },
    async saveRun(run) {
      await pool.query(
        `INSERT INTO cognidoc_research_runs
        (project_id, id, token, question, state, rating, data)
        VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
        ON CONFLICT (project_id, id) DO UPDATE SET
        state = EXCLUDED.state, data = EXCLUDED.data ||
        CASE WHEN cognidoc_research_runs.rating IS NULL THEN '{}'::jsonb
        ELSE jsonb_build_object('rating', cognidoc_research_runs.rating) END, updated_at = now()`,
        [
          projectId,
          run.id,
          run.token,
          run.question,
          run.state,
          run.rating ?? null,
          JSON.stringify(run),
        ],
      );
    },
    async rateRun(id, token, rating) {
      const result = await pool.query(
        `UPDATE cognidoc_research_runs
        SET rating = $4, data = jsonb_set(data, '{rating}', to_jsonb($4::text)), updated_at = now()
        WHERE project_id = $1 AND id = $2 AND token = $3 AND state = 'completed'`,
        [projectId, id, token, rating],
      );
      return (result.rowCount ?? 0) > 0;
    },
    async findApproved(question, limit = 5) {
      const result = await pool.query<{ data: ResearchRun }>(
        `SELECT data FROM cognidoc_research_runs
        WHERE project_id = $1 AND rating = 'good' AND state = 'completed'
          AND (question = $2 OR to_tsvector('simple', question) @@ websearch_to_tsquery('simple', $2))
        ORDER BY (question = $2) DESC,
          ts_rank_cd(to_tsvector('simple', question), websearch_to_tsquery('simple', $2)) DESC,
          updated_at DESC LIMIT $3`,
        [projectId, question, Math.max(1, Math.min(limit, 20))],
      );
      return result.rows.map((row) => row.data);
    },
  };
}

/** Изолированное хранилище для тестов; рабочий сервис использует PostgreSQL. */
export function createMemoryResearchStore(): ResearchStore {
  const files = new Map<string, FileResearchEntry>();
  const runs = new Map<string, ResearchRun>();
  return {
    async listFiles() {
      return structuredClone([...files.values()]);
    },
    async getFile(path) {
      return structuredClone(files.get(path));
    },
    async putFile(entry) {
      files.set(entry.key.path, structuredClone(entry));
    },
    async getRun(id) {
      return structuredClone(runs.get(id));
    },
    async saveRun(run) {
      const rating = runs.get(run.id)?.rating;
      runs.set(run.id, structuredClone({ ...run, ...(rating ? { rating } : {}) }));
    },
    async rateRun(id, token, rating) {
      const run = runs.get(id);
      if (!run || run.token !== token || run.state !== 'completed') return false;
      run.rating = rating;
      return true;
    },
    async findApproved(question, limit = 5) {
      const words = question
        .toLowerCase()
        .split(' ')
        .filter((word) => word.length > 1);
      return structuredClone(
        [...runs.values()]
          .filter((run) => run.state === 'completed' && run.rating === 'good')
          .filter(
            (run) =>
              run.question === question ||
              words.some((word) => run.question.toLowerCase().includes(word)),
          )
          .sort(
            (a, b) =>
              Number(b.question === question) - Number(a.question === question) ||
              b.updatedAt.localeCompare(a.updatedAt),
          )
          .slice(0, Math.max(1, Math.min(limit, 20))),
      );
    },
  };
}
