-- 0015: 补充高频查询性能索引（posts 列表排序、visits 时间范围、post_versions 历史列表）
CREATE INDEX IF NOT EXISTS posts_published_pinned_created_idx ON posts(published, pinned DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS visits_created_at_idx ON visits(created_at);
CREATE INDEX IF NOT EXISTS post_versions_post_created_idx ON post_versions(post_id, created_at DESC);
