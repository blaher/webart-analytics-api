CREATE TABLE IF NOT EXISTS purchase_propensity_scores (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  painting_id TEXT NOT NULL,
  propensity_score DOUBLE PRECISION NOT NULL CHECK (propensity_score >= 0 AND propensity_score <= 1),
  model_version TEXT NOT NULL,
  scored_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, painting_id)
);

CREATE INDEX IF NOT EXISTS idx_propensity_score_desc
  ON purchase_propensity_scores (propensity_score DESC);
