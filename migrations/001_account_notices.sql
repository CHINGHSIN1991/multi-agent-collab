-- 只給本人看的安全通知（例如「有新的裝置登入了你的帳號」）。和 src/schema.sql 裡的定義相同。
CREATE TABLE account_notices (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  participant_id TEXT NOT NULL REFERENCES participants (id),
  at             INTEGER NOT NULL CHECK (at > 0),
  kind           TEXT NOT NULL CHECK (length(kind) > 0),
  detail         TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail)),
  read_at        INTEGER
) STRICT;

CREATE INDEX idx_account_notices_person ON account_notices (participant_id, id);
