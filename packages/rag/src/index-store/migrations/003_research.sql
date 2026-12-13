CREATE TABLE IF NOT EXISTS cognidoc_file_research (
  project_id TEXT NOT NULL,
  path TEXT NOT NULL,
  data JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, path)
);

CREATE TABLE IF NOT EXISTS cognidoc_research_runs (
  project_id TEXT NOT NULL,
  id TEXT NOT NULL,
  token TEXT NOT NULL,
  question TEXT NOT NULL,
  state TEXT NOT NULL,
  rating TEXT,
  data JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, id)
);

CREATE INDEX IF NOT EXISTS cognidoc_research_approved
ON cognidoc_research_runs (project_id, updated_at DESC)
WHERE rating = 'good' AND state = 'completed';
