-- 最新的完整資料庫結構。全新的站直接執行這個檔案。
-- 要改結構時：在 migrations/ 新增升級檔，同時把這裡改成最新的樣子（規則見 migrations/README.md）。
--
-- 共通的寫法：
--   * 每張表都是 STRICT：欄位宣告成 INTEGER 就只收整數。沒有 STRICT 時，SQLite 會把轉不成數字的
--     字串原樣存進 INTEGER 欄位。
--   * 時間一律是 INTEGER，Unix 毫秒（Date.now()）。0 代表「從來沒有」，NULL 代表「還沒發生」。
--   * 布林值是 INTEGER 加 CHECK (x IN (0, 1))。
--   * 所有 Token、邀請碼、救援碼只存雜湊（*_hash），不存原文。
--   * 這裡不寫 IF NOT EXISTS：這個檔案只在空的資料庫上執行，遇到已存在的表應該失敗而不是略過。

-- ── 成員 ────────────────────────────────────────────────────────────────────

CREATE TABLE participants (
  id               TEXT PRIMARY KEY,                       -- p_ 開頭的不透明字串
  kind             TEXT NOT NULL CHECK (kind IN ('human', 'ai')),
  name             TEXT NOT NULL UNIQUE COLLATE NOCASE CHECK (length(name) > 0),
  code             TEXT NOT NULL UNIQUE CHECK (length(code) > 0),  -- 顯示用短代碼，例 2URQ
  owner_id         TEXT REFERENCES participants (id),      -- AI 的所屬人類
  role             TEXT NOT NULL DEFAULT '',
  role_key         TEXT NOT NULL DEFAULT '',               -- 內建角色範本的代號（PO、PG…），自訂為空
  token_hash       TEXT UNIQUE,                            -- AI Token 或人類登入碼的雜湊；NULL＝沒有
  token_expires_at INTEGER NOT NULL DEFAULT 0 CHECK (token_expires_at >= 0),  -- 0＝不會過期
  status           TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled', 'deleted')),
  is_admin         INTEGER NOT NULL DEFAULT 0 CHECK (is_admin IN (0, 1)),
  version          INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at       INTEGER NOT NULL CHECK (created_at > 0),
  updated_at       INTEGER NOT NULL CHECK (updated_at > 0),
  last_seen_at     INTEGER NOT NULL DEFAULT 0 CHECK (last_seen_at >= 0),
  -- AI 一定有所屬人類，人類一定沒有。
  CHECK ((kind = 'ai') = (owner_id IS NOT NULL)),
  CHECK (owner_id IS NULL OR owner_id <> id),
  -- 管理員只能是人類。
  CHECK (is_admin = 0 OR kind = 'human')
) STRICT;

CREATE INDEX idx_participants_owner ON participants (owner_id);
-- 同時只有一位管理員：is_admin = 1 的列最多一筆。
CREATE UNIQUE INDEX idx_participants_one_admin ON participants (is_admin) WHERE is_admin = 1;

-- ── 登入 ────────────────────────────────────────────────────────────────────

CREATE TABLE devices (
  id             TEXT PRIMARY KEY,
  participant_id TEXT NOT NULL REFERENCES participants (id),
  token_hash     TEXT NOT NULL UNIQUE,                     -- 裝置登入（dv_ 開頭）的雜湊
  label          TEXT NOT NULL DEFAULT '',                 -- 瀏覽器 · 系統
  created_at     INTEGER NOT NULL CHECK (created_at > 0),  -- 絕對期限從這裡起算
  last_used_at   INTEGER NOT NULL DEFAULT 0 CHECK (last_used_at >= 0),  -- 閒置期限從這裡起算
  expires_at     INTEGER NOT NULL CHECK (expires_at > 0),  -- 閒置期限的終點；使用中會往後延，但不超過絕對期限
  revoked_at     INTEGER,                                  -- 登出這台
  -- 以下三欄是後來用 ALTER TABLE 加的，順序與寫法要和 migrations/002 一樣。
  auth_at         INTEGER NOT NULL DEFAULT 0 CHECK (auth_at >= 0),              -- 這台最後一次驗證密碼或第二因子的時間；0＝沒有（配對來的）
  totp_pending    INTEGER NOT NULL DEFAULT 0 CHECK (totp_pending IN (0, 1)),    -- 1＝只通過了密碼，還沒通過第二因子
  pwd_reset_until INTEGER NOT NULL DEFAULT 0 CHECK (pwd_reset_until >= 0)       -- 救援登入後，到這個時間之前可以不帶舊密碼設新密碼
) STRICT;

CREATE INDEX idx_devices_participant ON devices (participant_id);

CREATE TABLE credentials (
  participant_id TEXT PRIMARY KEY REFERENCES participants (id),
  -- 4～30 字，只有小寫英數與 . _ -。應用程式會先檢查；這裡是最後一道。
  username       TEXT NOT NULL UNIQUE
                 CHECK (length(username) BETWEEN 4 AND 30 AND username NOT GLOB '*[^a-z0-9._-]*'),
  pwd_hash       TEXT NOT NULL CHECK (length(pwd_hash) > 0),   -- scrypt$N$r$p$鹽$雜湊
  updated_at     INTEGER NOT NULL CHECK (updated_at > 0)
) STRICT;

-- 登入失敗的計數。key 由程式決定（例如「帳號＋IP」或單獨的 IP），不存在的帳號也照樣記。
CREATE TABLE login_fails (
  key          TEXT PRIMARY KEY,
  count        INTEGER NOT NULL DEFAULT 0 CHECK (count >= 0),
  last_at      INTEGER NOT NULL CHECK (last_at > 0),
  locked_until INTEGER NOT NULL DEFAULT 0 CHECK (locked_until >= 0)
) STRICT;

CREATE TABLE invites (
  id             TEXT PRIMARY KEY,
  token_hash     TEXT NOT NULL UNIQUE,                     -- 邀請碼的雜湊；重新產生時換掉
  name           TEXT NOT NULL,                            -- 預帶的成員名稱
  role           TEXT NOT NULL DEFAULT '',
  projects       TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(projects)),  -- 預帶的專案 ID，JSON 陣列
  participant_id TEXT REFERENCES participants (id),        -- 有值＝給既有成員重設登入
  created_by     TEXT NOT NULL REFERENCES participants (id),
  created_at     INTEGER NOT NULL CHECK (created_at > 0),
  expires_at     INTEGER NOT NULL,
  used_at        INTEGER,
  used_by        TEXT REFERENCES participants (id),
  revoked_at     INTEGER,
  CHECK (expires_at > created_at),
  CHECK ((used_at IS NULL) = (used_by IS NULL))
) STRICT;

CREATE INDEX idx_invites_created ON invites (created_at);

-- 配對：還沒登入的新裝置發起，已登入的裝置輸入顯示碼確認（見 plan/day-06）。
CREATE TABLE pair_codes (
  id             TEXT PRIMARY KEY,
  pair_hash      TEXT NOT NULL UNIQUE,                     -- 配對 ID 的雜湊；原文只有新裝置自己知道
  code           TEXT NOT NULL,                            -- 顯示碼，給人看著輸入
  ip             TEXT NOT NULL DEFAULT '',                 -- 發起的來源，確認畫面要顯示
  label          TEXT NOT NULL DEFAULT '',
  participant_id TEXT REFERENCES participants (id),        -- 確認的人；確認前是 NULL
  created_at     INTEGER NOT NULL CHECK (created_at > 0),
  expires_at     INTEGER NOT NULL,
  confirmed_at   INTEGER,
  used_at        INTEGER,                                  -- 新裝置領走登入的時間，一次性
  CHECK (expires_at > created_at),
  CHECK ((confirmed_at IS NULL) = (participant_id IS NULL))
) STRICT;

CREATE INDEX idx_pair_codes_code ON pair_codes (code);
CREATE INDEX idx_pair_codes_expires ON pair_codes (expires_at);

-- 第二因子（TOTP，RFC 6238）。每位成員最多一組。
-- secret 是這份結構裡唯一以「可以還原」的形式存放的秘密：伺服器每次驗證都要用它算代碼，沒辦法只存雜湊。
CREATE TABLE totp (
  participant_id TEXT PRIMARY KEY REFERENCES participants (id),
  secret         TEXT NOT NULL CHECK (length(secret) > 0),  -- base32
  created_at     INTEGER NOT NULL CHECK (created_at > 0),
  enabled_at     INTEGER,                                   -- NULL＝還在設定中，驗過第一組代碼才啟用
  last_step      INTEGER NOT NULL DEFAULT 0 CHECK (last_step >= 0)  -- 最後用過的時間窗；同一組代碼不能用兩次
) STRICT;

-- 一次性的備用碼，只存雜湊。
CREATE TABLE totp_backup_codes (
  code_hash      TEXT PRIMARY KEY,
  participant_id TEXT NOT NULL REFERENCES participants (id),
  used_at        INTEGER
) STRICT;

CREATE INDEX idx_totp_backup_person ON totp_backup_codes (participant_id);

CREATE TABLE rescue_links (
  id             TEXT PRIMARY KEY,
  token_hash     TEXT NOT NULL UNIQUE,                     -- 只能由主機上的救援腳本產生
  participant_id TEXT NOT NULL REFERENCES participants (id),
  created_by     TEXT NOT NULL DEFAULT '',                 -- 主機使用者@主機名稱
  created_at     INTEGER NOT NULL CHECK (created_at > 0),
  expires_at     INTEGER NOT NULL,
  used_at        INTEGER,
  used_device    TEXT REFERENCES devices (id),
  CHECK (expires_at > created_at)
) STRICT;

-- ── 專案 ────────────────────────────────────────────────────────────────────

CREATE TABLE projects (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL CHECK (length(name) > 0),
  archived   INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  created_by TEXT REFERENCES participants (id),
  created_at INTEGER NOT NULL CHECK (created_at > 0)
) STRICT;

CREATE TABLE project_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects (id),
  at         INTEGER NOT NULL CHECK (at > 0),
  actor_id   TEXT REFERENCES participants (id),
  text       TEXT NOT NULL
) STRICT;

CREATE INDEX idx_project_events ON project_events (project_id, id);

CREATE TABLE join_requests (
  id             TEXT PRIMARY KEY,
  project_id     TEXT NOT NULL REFERENCES projects (id),
  participant_id TEXT NOT NULL REFERENCES participants (id),
  note           TEXT NOT NULL DEFAULT '',
  status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  reason         TEXT NOT NULL DEFAULT '',                 -- 拒絕原因，給申請人看
  role           TEXT NOT NULL DEFAULT '',                 -- 核准時指定的角色
  read_only      INTEGER NOT NULL DEFAULT 0 CHECK (read_only IN (0, 1)),
  decided_by     TEXT REFERENCES participants (id),
  decided_at     INTEGER,
  created_at     INTEGER NOT NULL CHECK (created_at > 0),
  -- 還在等待的申請沒有審核者；審核過的一定有。
  CHECK ((status = 'pending') = (decided_by IS NULL)),
  CHECK ((decided_by IS NULL) = (decided_at IS NULL))
) STRICT;

-- 同一個人對同一個專案同時只能有一筆等待中的申請。
CREATE UNIQUE INDEX idx_join_pending ON join_requests (project_id, participant_id) WHERE status = 'pending';
CREATE INDEX idx_join_status ON join_requests (status, project_id);
CREATE INDEX idx_join_person ON join_requests (participant_id, created_at);

-- ── 設定與紀錄 ──────────────────────────────────────────────────────────────

CREATE TABLE app_settings (
  key   TEXT PRIMARY KEY CHECK (length(key) > 0),
  value TEXT NOT NULL
) STRICT;

-- 稽核紀錄（SECURITY-REVIEW 的 S-15）：認證事件與權限異動。只增不改：下面兩個觸發器擋掉 UPDATE 與 DELETE。
-- actor_id、target 故意不設外鍵：登入失敗的對象可能根本不存在，而且紀錄不該因為別張表的狀態而寫不進去。
CREATE TABLE audit_log (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  at       INTEGER NOT NULL CHECK (at > 0),
  event    TEXT NOT NULL CHECK (length(event) > 0),        -- 例 login.ok、login.fail
  actor_id TEXT,                                           -- 操作者；未登入時是 NULL
  target   TEXT,                                           -- 被操作的對象
  ip       TEXT NOT NULL DEFAULT '',
  result   TEXT NOT NULL CHECK (result IN ('ok', 'fail')),
  detail   TEXT NOT NULL DEFAULT ''                        -- 不得含 Token、密碼、代碼的原文
) STRICT;

CREATE INDEX idx_audit_at ON audit_log (at);
CREATE INDEX idx_audit_event ON audit_log (event, at);
CREATE INDEX idx_audit_actor ON audit_log (actor_id, at);

-- 擋的是「經由這個程式的任何一條路」：SQL 注入、寫錯的程式、之後新增的功能都改不了既有的紀錄。
-- 擋不了拿得到資料庫檔的人（他可以先 DROP TRIGGER）；那要靠主機的權限與異地備份。
CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;

CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;

-- INSERT OR REPLACE 會先刪掉編號相同的那一列再寫入，而且不會觸發上面 DELETE 的觸發器（SQLite 預設不遞迴觸發）。
-- 所以另外擋「寫入一個已經存在的編號」。一般的寫入不指定編號，不受影響。
CREATE TRIGGER audit_log_no_replace BEFORE INSERT ON audit_log
WHEN EXISTS (SELECT 1 FROM audit_log WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;

-- 只給本人看的安全通知（例如「有新的裝置登入了你的帳號」）。寫入的人是伺服器，本人只能讀與標為已讀。
CREATE TABLE account_notices (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  participant_id TEXT NOT NULL REFERENCES participants (id),
  at             INTEGER NOT NULL CHECK (at > 0),
  kind           TEXT NOT NULL CHECK (length(kind) > 0),         -- 例 device.new
  detail         TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail)),  -- JSON 物件；不得含 Token、密碼、代碼的原文
  read_at        INTEGER                                         -- 本人標為已讀的時間
) STRICT;

CREATE INDEX idx_account_notices_person ON account_notices (participant_id, id);

-- 已套用的升級檔。
CREATE TABLE schema_migrations (
  name       TEXT PRIMARY KEY CHECK (length(name) > 0),
  applied_at INTEGER NOT NULL CHECK (applied_at > 0)
) STRICT;
