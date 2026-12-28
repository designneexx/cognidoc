-- История привязана к рабочей папке и точному содержимому публикации.
CREATE TABLE IF NOT EXISTS cognidoc_anomaly_reports (
  seq BIGSERIAL PRIMARY KEY,
  scope TEXT NOT NULL,
  snapshot TEXT NOT NULL,
  signal_id TEXT NOT NULL,
  report JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cognidoc_anomaly_latest
  ON cognidoc_anomaly_reports (scope, snapshot, signal_id, seq DESC);
