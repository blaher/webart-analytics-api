CREATE EXTENSION IF NOT EXISTS "pgcrypto";

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ip_address INET NOT NULL,
  email TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- One canonical profile per normalized email (when present)
CREATE UNIQUE INDEX IF NOT EXISTS users_unique_email_idx
  ON users (LOWER(TRIM(email)))
  WHERE email IS NOT NULL AND TRIM(email) <> '';

-- One anonymous profile per IP when no email is attached
CREATE UNIQUE INDEX IF NOT EXISTS users_unique_anon_ip_idx
  ON users (ip_address)
  WHERE email IS NULL;

CREATE TABLE IF NOT EXISTS painting_actions (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  painting_id TEXT NOT NULL,
  action_name TEXT NOT NULL,
  total_value DOUBLE PRECISION NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, painting_id, action_name),
  CONSTRAINT action_name_not_empty CHECK (LENGTH(TRIM(action_name)) > 0),
  CONSTRAINT painting_id_not_empty CHECK (LENGTH(TRIM(painting_id)) > 0)
);
