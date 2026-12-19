-- Адресный документ имеет собственную версию исходников, связей и настроек.
-- Пока авторы работают, строку обновляет только владелец текущей попытки.
CREATE TABLE IF NOT EXISTS cognidoc_node_research (
  project_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  attempt_id UUID NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('running', 'completed', 'failed')),
  markdown TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, node_id, fingerprint),
  CHECK (
    (state = 'completed' AND markdown IS NOT NULL AND markdown ~ '[^[:space:]]')
    OR (state <> 'completed' AND markdown IS NULL)
  )
);
