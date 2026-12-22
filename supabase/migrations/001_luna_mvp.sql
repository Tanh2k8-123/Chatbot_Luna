-- Luna Chatbot MVP — Initial PostgreSQL / Supabase Migration (v1)
-- Chạy qua script `npm run db:migrate` hoặc SQL Editor trên Supabase.
-- Không tự động chạy migration đồng thời từ mỗi serverless instance.

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  session_token_hash TEXT NOT NULL UNIQUE,
  state_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  state_version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_conversations_expires_at ON conversations (expires_at);

CREATE TABLE IF NOT EXISTS turns (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  client_message_id TEXT NOT NULL,
  payload_fingerprint TEXT NOT NULL,
  redacted_input TEXT NOT NULL,
  response_json JSONB,
  status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'failed')),
  http_status INTEGER,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  catalog_version TEXT,
  knowledge_versions JSONB NOT NULL DEFAULT '[]'::jsonb,
  prompt_version TEXT,
  attempts_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  usage_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  route TEXT,
  outcomes_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  recommended_variant_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  granted_actions_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  lease_until TIMESTAMPTZ,
  attempt_id TEXT,
  base_state_version INTEGER NOT NULL DEFAULT 1,
  UNIQUE (conversation_id, client_message_id)
);

CREATE INDEX IF NOT EXISTS idx_turns_conversation_started
  ON turns (conversation_id, started_at DESC);

CREATE TABLE IF NOT EXISTS feedback (
  id TEXT PRIMARY KEY,
  turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  rating TEXT NOT NULL CHECK (rating IN ('helpful', 'not_helpful')),
  redacted_comment TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (conversation_id, turn_id)
);

CREATE TABLE IF NOT EXISTS events (
  event_id TEXT PRIMARY KEY,
  turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL CHECK (
    event_type IN (
      'contact_shown',
      'zalo_open_clicked',
      'number_copied',
      'question_copied',
      'product_clicked'
    )
  ),
  action_id TEXT,
  config_version TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_events_turn_id ON events (turn_id);

-- Báo cáo tổng hợp chủ đề thiếu dữ liệu — tuyệt đối KHÔNG lưu nội dung khách hàng hay PII
CREATE TABLE IF NOT EXISTS knowledge_gaps_daily (
  day DATE NOT NULL,
  intent TEXT NOT NULL,
  variant_id TEXT NOT NULL DEFAULT '',
  field TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL,
  source_version TEXT NOT NULL DEFAULT '',
  count INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (day, intent, variant_id, field, reason, source_version)
);

-- Hạn mức và chi phí LLM tổng hợp theo ngày dùng chung giữa các serverless instance
CREATE TABLE IF NOT EXISTS usage_daily (
  day DATE PRIMARY KEY,
  reserved_requests INTEGER NOT NULL DEFAULT 0,
  actual_requests INTEGER NOT NULL DEFAULT 0,
  reserved_input_tokens INTEGER NOT NULL DEFAULT 0,
  reserved_output_tokens INTEGER NOT NULL DEFAULT 0,
  actual_input_tokens INTEGER NOT NULL DEFAULT 0,
  actual_output_tokens INTEGER NOT NULL DEFAULT 0,
  reserved_cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
  actual_cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
  unreconciled_count INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Cửa sổ rate limit dùng chung giữa các instance
CREATE TABLE IF NOT EXISTS rate_limit_windows (
  bucket_key TEXT NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  count INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (bucket_key, window_start)
);

-- Dự trù / đối soát RPM, TPM và concurrency dùng chung
CREATE TABLE IF NOT EXISTS llm_quota_leases (
  lease_id TEXT PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('reserved', 'reconciled', 'released', 'unreconciled')),
  reserved_input_tokens INTEGER NOT NULL DEFAULT 0,
  reserved_output_tokens INTEGER NOT NULL DEFAULT 0,
  actual_input_tokens INTEGER,
  actual_output_tokens INTEGER,
  reserved_cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
  actual_cost_usd DOUBLE PRECISION
);

CREATE INDEX IF NOT EXISTS idx_llm_quota_leases_created
  ON llm_quota_leases (created_at DESC);

-- Snapshot catalog có phiên bản, thay thế nguyên tử
CREATE TABLE IF NOT EXISTS catalog_snapshots (
  catalog_version TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  source_updated_at TIMESTAMPTZ,
  retrieved_at TIMESTAMPTZ NOT NULL,
  payload_json JSONB NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Bật RLS để khóa truy cập công khai qua Supabase PostgREST (anon key).
-- Backend kết nối trực tiếp bằng chuỗi PostgreSQL DATABASE_URL (role server/owner).
ALTER TABLE conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE turns ENABLE ROW LEVEL SECURITY;
ALTER TABLE feedback ENABLE ROW LEVEL SECURITY;
ALTER TABLE events ENABLE ROW LEVEL SECURITY;
ALTER TABLE knowledge_gaps_daily ENABLE ROW LEVEL SECURITY;
ALTER TABLE usage_daily ENABLE ROW LEVEL SECURITY;
ALTER TABLE rate_limit_windows ENABLE ROW LEVEL SECURITY;
ALTER TABLE llm_quota_leases ENABLE ROW LEVEL SECURITY;
ALTER TABLE catalog_snapshots ENABLE ROW LEVEL SECURITY;

INSERT INTO schema_migrations (version)
VALUES ('001_luna_mvp')
ON CONFLICT (version) DO NOTHING;
