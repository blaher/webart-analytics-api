ALTER TABLE users
  ADD COLUMN IF NOT EXISTS visitor_id TEXT;

-- Unique normalized email when present
CREATE UNIQUE INDEX IF NOT EXISTS users_unique_email_idx
  ON users (LOWER(TRIM(email)))
  WHERE email IS NOT NULL AND TRIM(email) <> '';

-- Unique visitor_id when present
CREATE UNIQUE INDEX IF NOT EXISTS users_unique_visitor_id_idx
  ON users (TRIM(visitor_id))
  WHERE visitor_id IS NOT NULL AND TRIM(visitor_id) <> '';

-- Fallback unique anonymous IP when neither email nor visitor_id is present
DROP INDEX IF EXISTS users_unique_anon_ip_idx;
CREATE UNIQUE INDEX IF NOT EXISTS users_unique_anon_ip_idx
  ON users (ip_address)
  WHERE email IS NULL
    AND (visitor_id IS NULL OR TRIM(visitor_id) = '');
