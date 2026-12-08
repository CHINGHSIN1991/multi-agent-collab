-- 重新驗證、救援、第二因子（TOTP），以及稽核紀錄只增不改。和 src/schema.sql 裡的定義相同。

-- 裝置登入多三個狀態。欄位加在表的最後面；schema.sql 裡的順序與寫法要和這裡一樣。
ALTER TABLE devices ADD COLUMN auth_at INTEGER NOT NULL DEFAULT 0 CHECK (auth_at >= 0);
ALTER TABLE devices ADD COLUMN totp_pending INTEGER NOT NULL DEFAULT 0 CHECK (totp_pending IN (0, 1));
ALTER TABLE devices ADD COLUMN pwd_reset_until INTEGER NOT NULL DEFAULT 0 CHECK (pwd_reset_until >= 0);

CREATE TABLE totp (
  participant_id TEXT PRIMARY KEY REFERENCES participants (id),
  secret         TEXT NOT NULL CHECK (length(secret) > 0),
  created_at     INTEGER NOT NULL CHECK (created_at > 0),
  enabled_at     INTEGER,
  last_step      INTEGER NOT NULL DEFAULT 0 CHECK (last_step >= 0)
) STRICT;

CREATE TABLE totp_backup_codes (
  code_hash      TEXT PRIMARY KEY,
  participant_id TEXT NOT NULL REFERENCES participants (id),
  used_at        INTEGER
) STRICT;

CREATE INDEX idx_totp_backup_person ON totp_backup_codes (participant_id);

CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;

CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;

-- INSERT OR REPLACE 會先刪掉編號相同的那一列再寫入，而且不會觸發 DELETE 的觸發器。
-- 所以另外擋「寫入一個已經存在的編號」。一般的寫入不指定編號，不受影響。
CREATE TRIGGER audit_log_no_replace BEFORE INSERT ON audit_log
WHEN EXISTS (SELECT 1 FROM audit_log WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;
