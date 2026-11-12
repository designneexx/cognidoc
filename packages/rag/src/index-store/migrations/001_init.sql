-- Состояние индекса: какое поколение коллекции активно для проекта.
--
-- Схема в репозитории не существовала — это принятое решение, а не найденное
-- соглашение. Таблица нужна ровно для одного: переключить активное поколение
-- одной транзакцией после того, как новое поколение полностью записано.
-- Пока указатель не переключён, поиск продолжает читать старое поколение.

CREATE TABLE IF NOT EXISTS cognidoc_migrations (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS cognidoc_index_state (
  project_id TEXT PRIMARY KEY,
  -- Имя коллекции в таблице векторов: `<projectId>:<generationId>`.
  active_generation TEXT NOT NULL,
  -- `generatedAt` документации, по которому поколение собрано.
  artifact_generated_at TIMESTAMPTZ,
  embed_model TEXT NOT NULL,
  dimensions INTEGER NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_cognidoc_index_state_updated
  ON cognidoc_index_state (updated_at);
