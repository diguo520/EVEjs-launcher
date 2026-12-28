-- 抽奖改成每台设备每天最多 3 次：去掉「一天仅一条」的唯一约束，保留查询索引。
DROP INDEX IF EXISTS idx_lottery_device_day;
CREATE INDEX IF NOT EXISTS idx_lottery_device_day_lookup ON lottery_draws(device_id, day);
