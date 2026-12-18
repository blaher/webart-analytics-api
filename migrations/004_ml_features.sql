-- Painting metadata so AI models can generalize to new works
CREATE TABLE IF NOT EXISTS paintings (
  painting_id TEXT PRIMARY KEY,
  title TEXT,
  medium TEXT,
  subject_theme TEXT,
  orientation TEXT,
  price_tier TEXT,
  is_limited_edition BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT paintings_id_not_empty CHECK (LENGTH(TRIM(painting_id)) > 0)
);

-- Explicit purchase / order outcomes (clean labels for purchase propensity ML)
CREATE TABLE IF NOT EXISTS purchases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  painting_id TEXT NOT NULL,
  product_type TEXT NOT NULL,
  order_value NUMERIC(12, 2) NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'USD',
  external_order_id TEXT,
  purchased_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT purchases_product_type_check CHECK (product_type IN ('original', 'print', 'commission', 'other')),
  CONSTRAINT purchases_order_value_nonneg CHECK (order_value >= 0)
);

CREATE INDEX IF NOT EXISTS idx_purchases_user_id ON purchases (user_id);
CREATE INDEX IF NOT EXISTS idx_purchases_painting_id ON purchases (painting_id);
CREATE INDEX IF NOT EXISTS idx_purchases_purchased_at ON purchases (purchased_at DESC);

-- Prevent duplicate imports when syncing orders by external order id + painting + product_type
CREATE UNIQUE INDEX IF NOT EXISTS idx_purchases_external_dedupe
  ON purchases (external_order_id, painting_id, product_type)
  WHERE external_order_id IS NOT NULL AND TRIM(external_order_id) <> '';

-- Timestamped event log for recency, velocity, and session analysis
CREATE TABLE IF NOT EXISTS action_events (
  id BIGSERIAL PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  painting_id TEXT NOT NULL,
  action_name TEXT NOT NULL,
  value DOUBLE PRECISION NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_action_events_user_painting ON action_events (user_id, painting_id);
CREATE INDEX IF NOT EXISTS idx_action_events_created_at ON action_events (created_at DESC);
