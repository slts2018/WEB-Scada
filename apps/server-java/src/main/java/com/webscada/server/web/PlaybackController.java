package com.webscada.server.web;

import com.webscada.server.db.InfluxHolder;
import com.webscada.server.model.ActiveAlarm;
import com.webscada.server.model.AlarmEvent;
import com.webscada.server.model.ApiError;
import com.webscada.server.model.TagAlarmConfig;
import com.webscada.server.model.TagValue;
import com.webscada.server.store.AlarmEventStore;
import com.webscada.server.store.AlarmFileStore;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

/**
 * 工程级历史回放快照：按回放时刻取各变量「此刻或之前最近一点」，并重建当时的活动报警。
 * 没有历史点的变量不编造。
 */
@RestController
public class PlaybackController {
  private static final int MAX_TAGS = 500;

  private final InfluxHolder influx;
  private final AlarmEventStore events;
  private final AlarmFileStore alarms;

  public PlaybackController(InfluxHolder influx, AlarmEventStore events, AlarmFileStore alarms) {
    this.influx = influx;
    this.events = events;
    this.alarms = alarms;
  }

  @GetMapping("/api/playback/snapshot")
  public ResponseEntity<?> snapshot(
      @RequestParam long at,
      @RequestParam(required = false) String tagIds) {
    if (at <= 0) return ResponseEntity.badRequest().body(ApiError.of("invalid_at"));
    if (!influx.isReady()) {
      return ResponseEntity.status(503)
          .body(new ApiError("influx_unavailable", influx.getLastError(), null, null));
    }
    List<String> ids = new ArrayList<>();
    if (tagIds != null) {
      for (String raw : tagIds.split(",")) {
        String id = raw.trim();
        if (!id.isEmpty() && !ids.contains(id)) ids.add(id);
        if (ids.size() >= MAX_TAGS) break;
      }
    }
    Instant instant = Instant.ofEpochMilli(at);
    // 未指定 tagIds 时查全部有历史的变量，避免把几百个 id 放进 URL。
    List<TagValue> values = influx.queryLastBefore(ids, instant);
    List<ActiveAlarm> active = reconstructActive(at);
    Map<String, Object> body = new LinkedHashMap<>();
    body.put("at", at);
    body.put("values", values);
    body.put("alarms", active);
    return ResponseEntity.ok(body);
  }

  /**
   * 按 event_at <= at 的 raise/clear/ack 重建当时活动表：
   * 正在报警，或已恢复但未确认，仍留在表上；恢复且已确认才消失。
   */
  private List<ActiveAlarm> reconstructActive(long at) {
    List<AlarmEvent> rows = events.list(null, null, at, 5000);
    // list 默认按 event_at DESC；重建需要从旧到新
    List<AlarmEvent> chronological = new ArrayList<>(rows);
    chronological.sort(
        (a, b) -> {
          int c = Long.compare(a.eventAt(), b.eventAt());
          if (c != 0) return c;
          return String.valueOf(a.alarmId()).compareTo(String.valueOf(b.alarmId()));
        });

    Map<String, TagAlarmConfig> cfgById = new HashMap<>();
    try {
      for (TagAlarmConfig cfg : alarms.list()) {
        if (cfg != null && cfg.alarmId() != null) cfgById.put(cfg.alarmId(), cfg);
      }
    } catch (Exception ignored) {
      // 配置读失败时仍尽量用事件字段重建
    }

    Map<String, Track> tracks = new LinkedHashMap<>();
    for (AlarmEvent ev : chronological) {
      if (ev == null || ev.alarmId() == null || ev.eventAt() > at) continue;
      String kind = ev.eventKind() == null ? "" : ev.eventKind().trim().toLowerCase();
      Track t = tracks.computeIfAbsent(ev.alarmId(), id -> new Track());
      TagAlarmConfig cfg = cfgById.get(ev.alarmId());
      if (t.name == null) {
        t.name = firstNonBlank(ev.name(), cfg != null ? cfg.name() : null, ev.alarmId());
        t.tagId = firstNonBlank(ev.tagId(), cfg != null ? cfg.tagId() : null, "");
        t.level = firstNonBlank(ev.level(), cfg != null ? cfg.level() : null, "alarm");
      }
      if ("raise".equals(kind)) {
        t.active = true;
        t.raisedAt = ev.eventAt();
        t.updatedAt = ev.eventAt();
        t.clearedAt = null;
        t.acked = false;
        t.ackedAt = null;
        t.message = firstNonBlank(ev.message(), t.message, t.name);
        t.value = parseValue(ev.valueText());
        t.quality = firstNonBlank(ev.quality(), t.quality, "Good");
        t.seen = true;
      } else if ("clear".equals(kind)) {
        if (!t.seen) {
          // 窗口内先看到 clear：仍记一条已恢复未确认，避免漏显示
          t.active = false;
          t.raisedAt = ev.eventAt();
          t.seen = true;
        }
        t.active = false;
        t.clearedAt = ev.eventAt();
        t.updatedAt = ev.eventAt();
        t.message = firstNonBlank(ev.message(), t.message, t.name);
        t.value = parseValue(ev.valueText());
        t.quality = firstNonBlank(ev.quality(), t.quality, "Good");
      } else if ("ack".equals(kind)) {
        if (!t.seen) continue;
        t.acked = true;
        t.ackedAt = ev.eventAt();
        t.updatedAt = ev.eventAt();
      }
    }

    List<ActiveAlarm> out = new ArrayList<>();
    for (Map.Entry<String, Track> e : tracks.entrySet()) {
      Track t = e.getValue();
      if (!t.seen) continue;
      // 已恢复且已确认 → 不出现
      if (!t.active && t.acked) continue;
      out.add(
          new ActiveAlarm(
              e.getKey(),
              t.tagId,
              t.name,
              t.level,
              t.message == null ? t.name : t.message,
              t.value,
              t.quality == null ? "Good" : t.quality,
              t.raisedAt,
              t.updatedAt,
              t.active,
              t.acked,
              t.clearedAt,
              t.ackedAt));
    }
    out.sort((a, b) -> Long.compare(b.raisedAt(), a.raisedAt()));
    return out;
  }

  private static Object parseValue(String text) {
    if (text == null) return null;
    String s = text.trim();
    if (s.isEmpty()) return null;
    if ("true".equalsIgnoreCase(s) || "false".equalsIgnoreCase(s)) {
      return Boolean.parseBoolean(s);
    }
    try {
      if (s.contains(".") || s.contains("e") || s.contains("E")) return Double.parseDouble(s);
      return Long.parseLong(s);
    } catch (Exception e) {
      return s;
    }
  }

  private static String firstNonBlank(String... parts) {
    if (parts == null) return "";
    for (String p : parts) {
      if (p != null && !p.isBlank()) return p.trim();
    }
    return "";
  }

  private static final class Track {
    boolean seen;
    boolean active;
    boolean acked;
    String tagId = "";
    String name;
    String level = "alarm";
    String message;
    Object value;
    String quality = "Good";
    long raisedAt;
    long updatedAt;
    Long clearedAt;
    Long ackedAt;
  }
}
