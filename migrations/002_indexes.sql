CREATE INDEX IF NOT EXISTS idx_users_ip_address ON users (ip_address);
CREATE INDEX IF NOT EXISTS idx_painting_actions_painting_id ON painting_actions (painting_id);
CREATE INDEX IF NOT EXISTS idx_painting_actions_user_id ON painting_actions (user_id);
