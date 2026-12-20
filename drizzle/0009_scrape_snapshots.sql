-- ============================================================================
-- 抓取快照表：设置页「提示词效果测试」用的原始批次（每个源只保留最近一份）
--
-- 背景：X 在入库前由 AI 筛选，不收录的推文不会写进 raw_items ——
-- 设置页如果只读 raw_items，就永远测不到「一条垃圾推文会不会被丢掉」。
-- 本表在调 AI 之前保存这一批原始抓取结果（含后来被丢弃的），
-- 每次抓取整行覆盖，只保留最后一份。
--
-- 不属于内容域：不参与计数 / 展示 / 聚合 / 归档；下一次抓取覆盖，无需清理任务。
-- 安全性：纯新增表（CREATE TABLE IF NOT EXISTS），不碰现有表，向前兼容。
-- ============================================================================

CREATE TABLE IF NOT EXISTS scrape_snapshots (
  source TEXT PRIMARY KEY,
  captured_at BIGINT NOT NULL,
  item_count BIGINT NOT NULL,
  items JSONB NOT NULL
);
