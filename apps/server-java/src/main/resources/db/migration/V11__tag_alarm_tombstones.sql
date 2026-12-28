CREATE TABLE IF NOT EXISTS tag_alarm_tombstones (
  alarm_id VARCHAR(64) NOT NULL,
  deleted_at BIGINT NOT NULL,
  PRIMARY KEY (alarm_id, deleted_at),
  INDEX idx_tag_alarm_tombstones_at (deleted_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
