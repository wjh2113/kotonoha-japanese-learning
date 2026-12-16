CREATE TABLE IF NOT EXISTS users (
  id serial PRIMARY KEY, username text UNIQUE NOT NULL, password_hash text NOT NULL,
  role text NOT NULL CHECK(role IN ('admin','student')), disabled boolean DEFAULT false NOT NULL,
  created_at timestamptz DEFAULT now()
);
CREATE TABLE IF NOT EXISTS user_sessions (
  digest text PRIMARY KEY, user_id integer REFERENCES users NOT NULL, expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user ON user_sessions(user_id);
CREATE TABLE IF NOT EXISTS user_settings (
  user_id integer PRIMARY KEY REFERENCES users, data jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS user_word_progress (
  user_id integer REFERENCES users, item_id text REFERENCES words ON DELETE CASCADE,
  data jsonb NOT NULL, PRIMARY KEY(user_id,item_id)
);
CREATE TABLE IF NOT EXISTS user_passage_progress (
  user_id integer REFERENCES users, item_id text REFERENCES passages ON DELETE CASCADE,
  data jsonb NOT NULL, PRIMARY KEY(user_id,item_id)
);
CREATE TABLE IF NOT EXISTS user_grammar_progress (
  user_id integer REFERENCES users, item_id text REFERENCES grammar_lessons ON DELETE CASCADE,
  data jsonb NOT NULL, PRIMARY KEY(user_id,item_id)
);
CREATE TABLE IF NOT EXISTS user_word_reviews (
  user_id integer REFERENCES users, word_id text REFERENCES words ON DELETE CASCADE,
  reviewed_at timestamptz, remembered boolean NOT NULL, memory jsonb NOT NULL,
  PRIMARY KEY(user_id,word_id,reviewed_at)
);
CREATE TABLE IF NOT EXISTS user_ai_usage (
  user_id integer REFERENCES users, day date DEFAULT current_date, service text,
  calls integer DEFAULT 1, PRIMARY KEY(user_id,day,service)
);
CREATE TABLE IF NOT EXISTS audit_logs (
  id bigserial PRIMARY KEY, actor integer REFERENCES users, target integer REFERENCES users,
  action text NOT NULL, created_at timestamptz DEFAULT now()
);
CREATE OR REPLACE VIEW user_daily_stats AS
 SELECT user_id, (reviewed_at AT TIME ZONE 'Asia/Shanghai')::date AS day,
 count(*) AS attempts, count(*) FILTER (WHERE remembered) AS remembered
 FROM user_word_reviews GROUP BY 1,2;
