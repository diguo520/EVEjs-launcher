-- 春节抽奖转盘：每台设备每天（北京时间）限抽一次。
CREATE TABLE IF NOT EXISTS lottery_draws (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id   TEXT    NOT NULL,
  nickname    TEXT    NOT NULL,
  prize_id    TEXT    NOT NULL,
  prize_label TEXT    NOT NULL,
  day         TEXT    NOT NULL,          -- YYYY-MM-DD（Asia/Shanghai）
  created_at  INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_lottery_device_day ON lottery_draws(device_id, day);
CREATE INDEX IF NOT EXISTS idx_lottery_created ON lottery_draws(created_at DESC);
