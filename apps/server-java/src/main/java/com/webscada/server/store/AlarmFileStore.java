package com.webscada.server.store;

import com.webscada.server.config.PathsProvider;
import com.webscada.server.config.ScadaProperties;
import com.webscada.server.db.MysqlBootstrap;
import com.webscada.server.model.TagAlarmConfig;
import java.io.IOException;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.springframework.stereotype.Component;

@Component
public class AlarmFileStore {
  private final Path file;
  private final MysqlBootstrap mysql;
  private final ScadaProperties props;

  public AlarmFileStore(PathsProvider paths, MysqlBootstrap mysql, ScadaProperties props) {
    this.file = paths.getDataRoot().resolve("alarms.json");
    this.mysql = mysql;
    this.props = props;
  }

  private boolean useFile() {
    return !mysql.isReady() && props.getMysql().isFallbackToFile();
  }

  private void requireWritableBackend() {
    if (!mysql.isReady() && !props.getMysql().isFallbackToFile()) {
      throw new IllegalStateException("MySQL is not ready");
    }
  }

  public synchronized List<TagAlarmConfig> list() throws IOException {
    if (useFile()) return listFile();
    if (!mysql.isReady()) return List.of();
    return mysql
        .jdbc()
        .query(
            """
            SELECT alarm_id, tag_id, name, enabled, level, kind, limit_code, threshold, deadband,
                   bool_value, quality_code, delay_sec, target_value, window_sec, expect_text
            FROM tag_alarms ORDER BY tag_id ASC, alarm_id ASC
            """,
            (rs, i) -> mapRow(rs));
  }

  public synchronized List<TagAlarmConfig> listByTag(String tagId) throws IOException {
    List<TagAlarmConfig> all = new ArrayList<>();
    for (TagAlarmConfig c : list()) {
      if (c.tagId().equals(tagId)) all.add(c);
    }
    return all;
  }

  public synchronized TagAlarmConfig get(String alarmId) throws IOException {
    for (TagAlarmConfig c : list()) {
      if (c.alarmId().equals(alarmId)) return c;
    }
    return null;
  }

  /** 当前仍存在的报警配置的 created_at（毫秒），供回放判断配置在某时刻是否还在。 */
  public synchronized Map<String, Long> createdAtById() {
    if (!mysql.isReady()) return Map.of();
    Map<String, Long> out = new HashMap<>();
    mysql
        .jdbc()
        .query(
            "SELECT alarm_id, created_at FROM tag_alarms",
            rs -> {
              out.put(rs.getString("alarm_id"), rs.getLong("created_at"));
            });
    return out;
  }

  /**
   * 回放时刻 at 及之前的配置删除记录：alarm_id → 该时刻前最后一次删除的 deleted_at。
   * 用于把「配置已删之后」的历史事件从活动报警里去掉，同时保留删除前的回放。
   */
  public synchronized Map<String, Long> lastTombstoneAtOrBefore(long at) {
    if (!mysql.isReady() || at <= 0) return Map.of();
    Map<String, Long> out = new HashMap<>();
    mysql
        .jdbc()
        .query(
            """
            SELECT alarm_id, MAX(deleted_at) AS deleted_at
            FROM tag_alarm_tombstones
            WHERE deleted_at <= ?
            GROUP BY alarm_id
            """,
            rs -> {
              out.put(rs.getString("alarm_id"), rs.getLong("deleted_at"));
            },
            at);
    return out;
  }

  /** 全部配置删除记录，供回放按原始点在本地按时刻判断配置是否还在。 */
  public synchronized List<Map<String, Object>> listTombstones() {
    if (!mysql.isReady()) return List.of();
    List<Map<String, Object>> out = new ArrayList<>();
    mysql
        .jdbc()
        .query(
            "SELECT alarm_id, deleted_at FROM tag_alarm_tombstones ORDER BY deleted_at",
            rs -> {
              Map<String, Object> row = new HashMap<>();
              row.put("alarmId", rs.getString("alarm_id"));
              row.put("deletedAt", rs.getLong("deleted_at"));
              out.add(row);
            });
    return out;
  }

  public synchronized void recordTombstone(String alarmId, long deletedAt) {
    if (alarmId == null || alarmId.isBlank() || deletedAt <= 0 || !mysql.isReady()) return;
    mysql
        .jdbc()
        .update(
            """
            INSERT IGNORE INTO tag_alarm_tombstones (alarm_id, deleted_at)
            VALUES (?, ?)
            """,
            alarmId,
            deletedAt);
  }

  public synchronized TagAlarmConfig upsert(TagAlarmConfig cfg) throws IOException {
    requireWritableBackend();
    if (useFile()) {
      List<TagAlarmConfig> items = new ArrayList<>(listFile());
      int idx = -1;
      for (int i = 0; i < items.size(); i++) {
        if (items.get(i).alarmId().equals(cfg.alarmId())) {
          idx = i;
          break;
        }
      }
      if (idx >= 0) items.set(idx, cfg);
      else items.add(cfg);
      items.sort(Comparator.comparing(TagAlarmConfig::tagId).thenComparing(TagAlarmConfig::alarmId));
      JsonFiles.write(file, items);
      return cfg;
    }
    long now = System.currentTimeMillis();
    mysql
        .jdbc()
        .update(
            """
            INSERT INTO tag_alarms
              (alarm_id, tag_id, name, enabled, level, kind, limit_code, threshold, deadband,
               bool_value, quality_code, delay_sec, target_value, window_sec, expect_text, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE
              tag_id = VALUES(tag_id),
              name = VALUES(name),
              enabled = VALUES(enabled),
              level = VALUES(level),
              kind = VALUES(kind),
              limit_code = VALUES(limit_code),
              threshold = VALUES(threshold),
              deadband = VALUES(deadband),
              bool_value = VALUES(bool_value),
              quality_code = VALUES(quality_code),
              delay_sec = VALUES(delay_sec),
              target_value = VALUES(target_value),
              window_sec = VALUES(window_sec),
              expect_text = VALUES(expect_text),
              updated_at = VALUES(updated_at)
            """,
            cfg.alarmId(),
            cfg.tagId(),
            cfg.name(),
            cfg.enabled() ? 1 : 0,
            cfg.level(),
            cfg.kind(),
            cfg.limit(),
            cfg.threshold(),
            cfg.deadband(),
            cfg.boolValue() == null ? null : (cfg.boolValue() ? 1 : 0),
            cfg.quality(),
            cfg.delaySec(),
            cfg.target(),
            cfg.windowSec(),
            cfg.expectText(),
            now,
            now);
    return cfg;
  }

  public synchronized boolean delete(String alarmId) throws IOException {
    requireWritableBackend();
    if (useFile()) {
      List<TagAlarmConfig> items = new ArrayList<>(listFile());
      boolean removed = items.removeIf(c -> c.alarmId().equals(alarmId));
      if (removed) JsonFiles.write(file, items);
      return removed;
    }
    long now = System.currentTimeMillis();
    int n = mysql.jdbc().update("DELETE FROM tag_alarms WHERE alarm_id = ?", alarmId);
    if (n > 0) recordTombstone(alarmId, now);
    return n > 0;
  }

  public synchronized int deleteByTag(String tagId) throws IOException {
    requireWritableBackend();
    if (useFile()) {
      List<TagAlarmConfig> items = new ArrayList<>(listFile());
      int before = items.size();
      items.removeIf(c -> c.tagId().equals(tagId));
      if (items.size() != before) JsonFiles.write(file, items);
      return before - items.size();
    }
    List<String> ids =
        mysql
            .jdbc()
            .query(
                "SELECT alarm_id FROM tag_alarms WHERE tag_id = ?",
                (rs, i) -> rs.getString("alarm_id"),
                tagId);
    long now = System.currentTimeMillis();
    int n = mysql.jdbc().update("DELETE FROM tag_alarms WHERE tag_id = ?", tagId);
    if (n > 0) {
      for (String id : ids) recordTombstone(id, now);
    }
    return n;
  }

  private List<TagAlarmConfig> listFile() throws IOException {
    TagAlarmConfig[] items = JsonFiles.read(file, TagAlarmConfig[].class);
    if (items == null || items.length == 0) return List.of();
    List<TagAlarmConfig> list = new ArrayList<>();
    for (TagAlarmConfig c : items) list.add(c);
    list.sort(Comparator.comparing(TagAlarmConfig::tagId).thenComparing(TagAlarmConfig::alarmId));
    return list;
  }

  private static TagAlarmConfig mapRow(java.sql.ResultSet rs) throws java.sql.SQLException {
    Object boolObj = rs.getObject("bool_value");
    Boolean boolValue = boolObj == null ? null : rs.getInt("bool_value") != 0;
    Object th = rs.getObject("threshold");
    Object db = rs.getObject("deadband");
    Object target = rs.getObject("target_value");
    Object window = rs.getObject("window_sec");
    return new TagAlarmConfig(
        rs.getString("alarm_id"),
        rs.getString("tag_id"),
        rs.getString("name"),
        rs.getBoolean("enabled"),
        rs.getString("level"),
        rs.getString("kind"),
        blankToNull(rs.getString("limit_code")),
        th == null ? null : ((Number) th).doubleValue(),
        db == null ? null : ((Number) db).doubleValue(),
        boolValue,
        blankToNull(rs.getString("quality_code")),
        rs.getDouble("delay_sec"),
        target == null ? null : ((Number) target).doubleValue(),
        window == null ? null : ((Number) window).doubleValue(),
        rs.getString("expect_text"));
  }

  private static String blankToNull(String s) {
    return s == null || s.isBlank() ? null : s;
  }
}
