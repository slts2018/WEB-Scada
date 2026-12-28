package com.webscada.server.db;

import com.influxdb.client.InfluxDBClient;
import com.influxdb.client.InfluxDBClientFactory;
import com.influxdb.client.QueryApi;
import com.influxdb.client.WriteApiBlocking;
import com.influxdb.client.domain.WritePrecision;
import com.influxdb.client.write.Point;
import com.influxdb.query.FluxRecord;
import com.influxdb.query.FluxTable;
import com.webscada.server.config.ScadaProperties;
import jakarta.annotation.PreDestroy;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.locks.LockSupport;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;

@Component
public class InfluxHolder {
  private static final Logger log = LoggerFactory.getLogger(InfluxHolder.class);

  private final ScadaProperties props;
  private volatile InfluxDBClient client;
  private volatile WriteApiBlocking writeApi;
  private volatile QueryApi queryApi;
  private volatile boolean ready;
  private volatile String lastError;

  /** Runtime history queue: setTagValue path must not wait on Influx HTTP. */
  private static final int MAX_PENDING = 100_000;
  private static final int MAX_BATCH = 2_000;
  private static final long FLUSH_INTERVAL_MS = 50L;
  private static final long DROP_WARN_INTERVAL_MS = 5_000L;

  private final ConcurrentLinkedQueue<Map<String, Object>> pending = new ConcurrentLinkedQueue<>();
  private final AtomicInteger pendingCount = new AtomicInteger();
  private final AtomicLong enqueuedTotal = new AtomicLong();
  private final AtomicLong writtenTotal = new AtomicLong();
  private final AtomicLong droppedTotal = new AtomicLong();
  private final AtomicLong flushErrors = new AtomicLong();
  private final AtomicLong lastDropWarnAt = new AtomicLong();

  private final Object flushLock = new Object();
  private volatile Thread flushThread;
  private volatile boolean flushRunning;

  public InfluxHolder(ScadaProperties props) {
    this.props = props;
  }

  public synchronized boolean init() {
    close();
    ScadaProperties.Influx inf = props.getInflux();
    if (inf.getToken() == null || inf.getToken().isBlank()) {
      ready = false;
      lastError = "INFLUX_TOKEN is not set";
      return false;
    }
    try {
      client =
          InfluxDBClientFactory.create(
              inf.getUrl(), inf.getToken().toCharArray(), inf.getOrg(), inf.getBucket());
      writeApi = client.getWriteApiBlocking();
      queryApi = client.getQueryApi();
      String flux =
          """
          from(bucket: "%s")
            |> range(start: -1m)
            |> limit(n: 1)
          """
              .formatted(inf.getBucket());
      queryApi.query(flux);
      ready = true;
      lastError = null;
      startFlusher();
      log.info("Influx ready url={} org={} bucket={}", inf.getUrl(), inf.getOrg(), inf.getBucket());
      return true;
    } catch (Exception e) {
      ready = false;
      lastError = e.getMessage();
      log.warn("Influx init failed: {}", lastError);
      closeQuietly();
      if (inf.isRequired()) {
        throw new IllegalStateException("INFLUX_REQUIRED=true but Influx unavailable: " + lastError);
      }
      return false;
    }
  }

  @PreDestroy
  public synchronized void close() {
    ready = false;
    stopFlusherAndDrain();
    closeQuietly();
  }

  private void closeQuietly() {
    writeApi = null;
    queryApi = null;
    if (client != null) {
      try {
        client.close();
      } catch (Exception e) {
        log.debug("close influx: {}", e.toString());
      }
      client = null;
    }
  }

  public boolean isReady() {
    return ready;
  }

  public String getLastError() {
    return lastError;
  }

  public Map<String, Object> status() {
    Map<String, Object> s = new LinkedHashMap<>();
    s.put("ready", ready);
    s.put("error", lastError);
    s.put("url", props.getInflux().getUrl());
    s.put("org", props.getInflux().getOrg());
    s.put("bucket", props.getInflux().getBucket());
    s.put("configured", props.getInflux().getToken() != null && !props.getInflux().getToken().isBlank());
    s.put("historyQueue", pendingCount.get());
    s.put("historyQueueMax", MAX_PENDING);
    s.put("historyEnqueued", enqueuedTotal.get());
    s.put("historyWritten", writtenTotal.get());
    s.put("historyDropped", droppedTotal.get());
    s.put("historyFlushErrors", flushErrors.get());
    return s;
  }

  public Map<String, Object> test(Map<String, Object> opts) {
    ScadaProperties.Influx inf = props.getInflux();
    String url = str(opts, "url", inf.getUrl());
    String token =
        opts != null && opts.get("token") != null && !String.valueOf(opts.get("token")).isEmpty()
            ? String.valueOf(opts.get("token"))
            : inf.getToken();
    String org = str(opts, "org", inf.getOrg());
    String bucket = str(opts, "bucket", inf.getBucket());
    if (token == null || token.isBlank()) {
      return Map.of("ok", false, "error", "token is empty");
    }
    try (InfluxDBClient testClient =
        InfluxDBClientFactory.create(url, token.toCharArray(), org, bucket)) {
      String flux =
          """
          from(bucket: "%s")
            |> range(start: -1m)
            |> limit(n: 1)
          """
              .formatted(bucket);
      testClient.getQueryApi().query(flux);
      return Map.of("ok", true);
    } catch (Exception e) {
      Map<String, Object> r = new LinkedHashMap<>();
      r.put("ok", false);
      r.put("error", e.getMessage());
      return r;
    }
  }

  public int writeSamples(List<Map<String, Object>> samples) {
    if (!ready || writeApi == null) {
      throw new IllegalStateException(lastError != null ? lastError : "InfluxDB is not ready");
    }
    return writePointsNow(samples, writeApi);
  }

  /**
   * Best-effort async write for runtime; never throws to caller of setTagValue path.
   * Enqueues the sample and returns immediately; a background flusher batches Influx writes
   * so acquisition threads are not blocked on HTTP. Each sample keeps its own timestamp.
   */
  public void writeSampleQuiet(String tagId, Object value, String quality, long timestamp) {
    writeSampleQuiet(tagId, null, value, quality, timestamp);
  }

  public void writeSampleQuiet(
      String tagId, String name, Object value, String quality, long timestamp) {
    if (!ready) return;
    if (tagId == null || tagId.isBlank()) return;
    if (pendingCount.get() >= MAX_PENDING) {
      droppedTotal.incrementAndGet();
      maybeWarnDrop(tagId);
      return;
    }
    Map<String, Object> s = new LinkedHashMap<>();
    s.put("tagId", tagId);
    if (name != null && !name.isBlank()) s.put("name", name);
    s.put("value", value);
    s.put("quality", quality == null ? "Uncertain" : quality);
    s.put("timestamp", timestamp);
    pending.offer(s);
    int n = pendingCount.incrementAndGet();
    enqueuedTotal.incrementAndGet();
    if (n >= MAX_BATCH) {
      Thread t = flushThread;
      if (t != null) LockSupport.unpark(t);
    }
  }

  private int writePointsNow(List<Map<String, Object>> samples, WriteApiBlocking api) {
    if (samples == null || samples.isEmpty()) return 0;
    if (api == null) {
      throw new IllegalStateException(lastError != null ? lastError : "InfluxDB is not ready");
    }
    String measurement = props.getInflux().getMeasurement();
    List<Point> points = new ArrayList<>(samples.size());
    for (Map<String, Object> s : samples) {
      String tagId = String.valueOf(s.get("tagId"));
      String quality = s.get("quality") == null ? "Uncertain" : String.valueOf(s.get("quality"));
      long ts =
          s.get("timestamp") instanceof Number n ? n.longValue() : System.currentTimeMillis();
      // name 作为 tag，8087 Data Explorer 可按变量名筛选（与 tagId 并存）
      String name = influxTagValue(s.get("name"));
      if (name.isEmpty()) name = tagId;
      Point point =
          Point.measurement(measurement)
              .addTag("tagId", tagId)
              .addTag("name", name)
              .addTag("quality", quality)
              .time(Instant.ofEpochMilli(ts), WritePrecision.MS);
      Object value = s.get("value");
      Double num = toNumeric(value);
      if (num != null) {
        point.addField("value", num);
      } else if (value instanceof String str) {
        point.addField("value_str", str);
      } else {
        point.addField("value", 0.0);
      }
      points.add(point);
    }
    api.writePoints(points);
    return samples.size();
  }

  private void startFlusher() {
    synchronized (flushLock) {
      if (flushRunning) return;
      flushRunning = true;
      Thread t =
          new Thread(this::flushLoop, "influx-history-flush");
      t.setDaemon(true);
      flushThread = t;
      t.start();
    }
  }

  private void stopFlusherAndDrain() {
    Thread t;
    synchronized (flushLock) {
      flushRunning = false;
      t = flushThread;
      flushThread = null;
    }
    if (t != null) {
      LockSupport.unpark(t);
      try {
        t.join(5_000L);
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
      }
    }
    // Final drain while writeApi may still be open (closeQuietly runs after this).
    for (int i = 0; i < 64; i++) {
      int left = pendingCount.get();
      if (left <= 0) break;
      flushOnce(true);
    }
    if (pendingCount.get() > 0) {
      int dropped = 0;
      while (pending.poll() != null) {
        pendingCount.decrementAndGet();
        dropped++;
      }
      if (dropped > 0) {
        droppedTotal.addAndGet(dropped);
        log.warn("influx history queue dropped {} samples on close", dropped);
      }
    }
  }

  private void flushLoop() {
    while (true) {
      boolean running = flushRunning;
      try {
        flushOnce(false);
      } catch (Exception e) {
        flushErrors.incrementAndGet();
        log.warn("influx history flush failed: {}", e.toString());
      }
      if (!running && pendingCount.get() <= 0) break;
      if (running) {
        LockSupport.parkNanos(FLUSH_INTERVAL_MS * 1_000_000L);
      }
    }
  }

  private void flushOnce(boolean shuttingDown) {
    WriteApiBlocking api = writeApi;
    if (api == null) return;
    while (true) {
      List<Map<String, Object>> batch = new ArrayList<>(Math.min(MAX_BATCH, Math.max(1, pendingCount.get())));
      for (int i = 0; i < MAX_BATCH; i++) {
        Map<String, Object> s = pending.poll();
        if (s == null) break;
        pendingCount.decrementAndGet();
        batch.add(s);
      }
      if (batch.isEmpty()) return;
      try {
        writePointsNow(batch, api);
        writtenTotal.addAndGet(batch.size());
      } catch (Exception e) {
        flushErrors.incrementAndGet();
        log.warn("influx batch write failed size={}: {}", batch.size(), e.toString());
        // Do not re-queue: realtime values already updated; avoid unbounded memory on outage.
        if (!shuttingDown) {
          // brief pause before next batch attempt
          LockSupport.parkNanos(100_000_000L);
        }
        return;
      }
      // Keep draining when backlog is large so queue can catch up.
      if (pendingCount.get() < MAX_BATCH / 2) return;
    }
  }

  private void maybeWarnDrop(String tagId) {
    long now = System.currentTimeMillis();
    long prev = lastDropWarnAt.get();
    if (now - prev < DROP_WARN_INTERVAL_MS) return;
    if (!lastDropWarnAt.compareAndSet(prev, now)) return;
    log.warn(
        "influx history queue full (max={}), dropping samples; latest tagId={} droppedTotal={}",
        MAX_PENDING,
        tagId,
        droppedTotal.get());
  }

  /** Influx tag 值不能含换行；过长截断，避免写入失败。 */
  static String influxTagValue(Object raw) {
    if (raw == null) return "";
    String s = String.valueOf(raw).replace('\r', ' ').replace('\n', ' ').trim();
    if (s.length() > 200) s = s.substring(0, 200);
    return s;
  }

  public List<Map<String, Object>> queryHistory(String tagId, String start, String stop, Integer limit) {
    if (!ready || queryApi == null) {
      throw new IllegalStateException(lastError != null ? lastError : "InfluxDB is not ready");
    }
    String startExpr = start == null || start.isBlank() ? "-1h" : start;
    String stopExpr = stop == null || stop.isBlank() ? "now()" : stop;
    int lim = limit == null ? 500 : Math.min(Math.max(limit, 1), 5000);
    String startFlux = fluxTimeLiteral(startExpr, "-1h");
    String stopFlux = fluxTimeLiteral(stopExpr, "now()");
    String safeTag = tagId.replace("\"", "\\\"");
    String flux =
        """
        from(bucket: "%s")
          |> range(start: %s, stop: %s)
          |> filter(fn: (r) => r._measurement == "%s")
          |> filter(fn: (r) => r.tagId == "%s")
          |> filter(fn: (r) => r._field == "value" or r._field == "value_str")
          |> sort(columns: ["_time"], desc: true)
          |> limit(n: %d)
          |> sort(columns: ["_time"], desc: false)
        """
            .formatted(
                props.getInflux().getBucket(),
                startFlux,
                stopFlux,
                props.getInflux().getMeasurement(),
                safeTag,
                lim);

    List<Map<String, Object>> rows = new ArrayList<>();
    List<FluxTable> tables = queryApi.query(flux);
    for (FluxTable table : tables) {
      for (FluxRecord rec : table.getRecords()) {
        Map<String, Object> row = new LinkedHashMap<>();
        row.put("tagId", rec.getValueByKey("tagId") != null ? String.valueOf(rec.getValueByKey("tagId")) : tagId);
        Instant t = rec.getTime();
        row.put("time", t != null ? t.toString() : "");
        row.put("value", rec.getValue());
        Object q = rec.getValueByKey("quality");
        row.put("quality", q != null ? String.valueOf(q) : "Uncertain");
        rows.add(row);
      }
    }
    return rows;
  }

  /**
   * 多变量批量历史查询：一条 Flux 查完所有 tagId，避免 N 次串行请求。
   *
   * <p>agg 为 none 时返回原始点（每条曲线取最近 maxPoints 个，用 tail 而不是
   * 先全窗口倒序排序再 limit，避免 5 分钟高频数据把后续自动聚合查询拖到超时）；否则按
   * 跨度自动选聚合窗口（mean/max/min/last/first/sum）。
   *
   * <p>注意两个现实约束：
   * ① 只有数值字段 _field == "value" 能聚合，"value_str" 只能原样返回；
   * ② 质量 quality 是 Influx 的 tag，进入 series key，聚合时会把同一变量拆成多表
   * （质量好坏各一张），所以聚合前先 group(只按 tagId) －— 代价是聚合后不再带 quality。
   */
  public BatchHistory queryHistoryBatch(
      List<String> tagIds,
      String start,
      String stop,
      int maxPoints,
      String windowOverride,
      String agg) {
    if (!ready || queryApi == null) {
      throw new IllegalStateException(lastError != null ? lastError : "InfluxDB is not ready");
    }
    if (tagIds == null || tagIds.isEmpty()) {
      throw new IllegalArgumentException("tagIds is empty");
    }
    int lim = Math.min(Math.max(maxPoints, 10), 5000);
    Instant to = resolveInstant(stop, Instant.now());
    Instant from = resolveInstant(start, to.minus(Duration.ofHours(1)));
    if (!from.isBefore(to)) from = to.minus(Duration.ofHours(1));
    String mode = agg == null || agg.isBlank() ? "auto" : agg.trim().toLowerCase();
    boolean raw = "none".equals(mode) || "raw".equals(mode);

    StringBuilder tagFilter = new StringBuilder();
    for (int i = 0; i < tagIds.size(); i++) {
      if (i > 0) tagFilter.append(" or ");
      tagFilter.append("r.tagId == \"").append(tagIds.get(i).replace("\"", "\\\"")).append("\"");
    }

    // 调用方显式指定间隔（如 30s）时用它，否则按跨度自动选一个整齐的窗口。
    // 只接受 <数字><s|m|h|d>：窗口会直接拼进 Flux，不能让外部传任意字符串进来。
    String safeWindow =
        windowOverride != null && windowOverride.matches("^\\d+[smhd]$") ? windowOverride : null;
    String window = safeWindow != null ? safeWindow : niceWindow(Duration.between(from, to), lim);
    String flux;
    if (raw) {
      flux =
          """
          from(bucket: "%s")
            |> range(start: %s, stop: %s)
            |> filter(fn: (r) => r._measurement == "%s")
            |> filter(fn: (r) => %s)
            |> filter(fn: (r) => r._field == "value" or r._field == "value_str")
            |> tail(n: %d)
            |> sort(columns: ["_time"], desc: false)
          """
              .formatted(
                  props.getInflux().getBucket(),
                  from.toString(),
                  to.toString(),
                  props.getInflux().getMeasurement(),
                  tagFilter,
                  lim);
    } else {
      String fn = fluxFn(mode);
      flux =
          """
          from(bucket: "%s")
            |> range(start: %s, stop: %s)
            |> filter(fn: (r) => r._measurement == "%s")
            |> filter(fn: (r) => %s)
            |> filter(fn: (r) => r._field == "value")
            |> group(columns: ["tagId"])
            |> aggregateWindow(every: %s, fn: %s, createEmpty: false)
            |> sort(columns: ["_time"], desc: false)
          """
              .formatted(
                  props.getInflux().getBucket(),
                  from.toString(),
                  to.toString(),
                  props.getInflux().getMeasurement(),
                  tagFilter,
                  window,
                  fn);
    }

    Map<String, List<Map<String, Object>>> byTag = new LinkedHashMap<>();
    for (String id : tagIds) byTag.put(id, new ArrayList<>());
    for (FluxTable table : queryApi.query(flux)) {
      for (FluxRecord rec : table.getRecords()) {
        Object tagValue = rec.getValueByKey("tagId");
        String id = tagValue != null ? String.valueOf(tagValue) : null;
        if (id == null) continue;
        Map<String, Object> row = new LinkedHashMap<>();
        row.put("tagId", id);
        Instant t = rec.getTime();
        row.put("time", t != null ? t.toString() : "");
        row.put("value", rec.getValue());
        Object q = rec.getValueByKey("quality");
        row.put("quality", q != null ? String.valueOf(q) : (raw ? "Uncertain" : null));
        byTag.computeIfAbsent(id, k -> new ArrayList<>()).add(row);
      }
    }
    List<BatchSeries> series = new ArrayList<>();
    for (Map.Entry<String, List<Map<String, Object>>> e : byTag.entrySet()) {
      series.add(new BatchSeries(e.getKey(), e.getValue()));
    }
    return new BatchHistory(
        from.toString(), to.toString(), raw ? null : window, raw ? "none" : mode, series);
  }

  /** 每条曲线（每个 tagId）的历史点 */
  public record BatchSeries(String tagId, List<Map<String, Object>> points) {}

  /** 批量历史查询的结果：实际窗口 + 聚合方式 + 各曲线 */
  public record BatchHistory(
      String from, String to, String window, String agg, List<BatchSeries> series) {}

  private static String fluxFn(String mode) {
    return switch (mode) {
      case "max" -> "max";
      case "min" -> "min";
      case "last" -> "last";
      case "first" -> "first";
      case "sum" -> "sum";
      default -> "mean";
    };
  }

  /** 相对时间（-15m/-1h/-8h/-24h/-7d/-1w）或 RFC3339 → Instant */
  /**
   * Playback: last sample at or before at for each tagId. Tags without points are omitted.
   * Default lookback 30 days covers change-on-write tags that stay flat.
   */
  public List<com.webscada.server.model.TagValue> queryLastBefore(
      List<String> tagIds, Instant at) {
    if (!ready || queryApi == null) {
      throw new IllegalStateException(lastError != null ? lastError : "InfluxDB is not ready");
    }
    if (at == null) return List.of();
    if (tagIds == null) tagIds = List.of();
    Instant from = at.minus(Duration.ofDays(30));
    if (!from.isBefore(at)) from = at.minusSeconds(1);
    // Flux range 的 stop 不含端点。回放要包含「回放时刻」这一点，所以 stop 往后挪 1ms。
    Instant stop = at.plusMillis(1);

    Map<String, com.webscada.server.model.TagValue> best = new LinkedHashMap<>();
    final int chunk = 40;
    final boolean allTags = tagIds.isEmpty();
    final int passes = allTags ? 1 : tagIds.size();
    for (int offset = 0; offset < passes; offset += chunk) {
      String tagFilter;
      if (allTags) {
        tagFilter = "exists r.tagId";
      } else {
        List<String> part = tagIds.subList(offset, Math.min(offset + chunk, tagIds.size()));
        StringBuilder built = new StringBuilder();
        for (int i = 0; i < part.size(); i++) {
          if (i > 0) built.append(" or ");
          built.append("r.tagId == \"").append(part.get(i).replace("\"", "\\\"")).append("\"");
        }
        tagFilter = built.toString();
      }
      String flux =
          """
          from(bucket: "%s")
            |> range(start: %s, stop: %s)
            |> filter(fn: (r) => r._measurement == "%s")
            |> filter(fn: (r) => %s)
            |> filter(fn: (r) => r._field == "value" or r._field == "value_str")
            |> group(columns: ["tagId", "_field"])
            |> last()
          """
              .formatted(
                  props.getInflux().getBucket(),
                  from.toString(),
                  stop.toString(),
                  props.getInflux().getMeasurement(),
                  tagFilter);
      for (FluxTable table : queryApi.query(flux)) {
        for (FluxRecord rec : table.getRecords()) {
          Object tagValue = rec.getValueByKey("tagId");
          if (tagValue == null) continue;
          String id = String.valueOf(tagValue);
          String field = rec.getField() == null ? "" : rec.getField();
          Instant t = rec.getTime();
          long ts = t != null ? t.toEpochMilli() : at.toEpochMilli();
          Object q = rec.getValueByKey("quality");
          String quality = q != null ? String.valueOf(q) : "Uncertain";
          com.webscada.server.model.TagValue row =
              new com.webscada.server.model.TagValue(id, rec.getValue(), quality, ts);
          com.webscada.server.model.TagValue prev = best.get(id);
          if (prev == null) {
            best.put(id, row);
            continue;
          }
          boolean prefer =
              ("value".equals(field) && prev.timestamp() <= ts) || (prev.timestamp() < ts);
          if (prefer) best.put(id, row);
        }
      }
    }
    return new ArrayList<>(best.values());
  }

  private static Instant resolveInstant(String expr, Instant fallback) {
    if (expr == null || expr.isBlank() || "now()".equals(expr)) return fallback;
    String s = expr.trim();
    if (s.startsWith("-")) {
      java.util.regex.Matcher m =
          java.util.regex.Pattern.compile("^-(\\d+)([smhdw])$").matcher(s);
      if (m.matches()) {
        long n = Long.parseLong(m.group(1));
        return switch (m.group(2)) {
          case "s" -> fallback.minusSeconds(n);
          case "m" -> fallback.minus(Duration.ofMinutes(n));
          case "h" -> fallback.minus(Duration.ofHours(n));
          case "d" -> fallback.minus(Duration.ofDays(n));
          default -> fallback.minus(Duration.ofDays(n * 7));
        };
      }
      return fallback;
    }
    try {
      return Instant.parse(s);
    } catch (Exception e) {
      try {
        return java.time.OffsetDateTime.parse(s).toInstant();
      } catch (Exception ignored) {
        return fallback;
      }
    }
  }

  /** 按“点数不超过 maxPoints”选一个整齐的聚合窗口 */
  private static String niceWindow(Duration span, int maxPoints) {
    long seconds = Math.max(1, span.getSeconds());
    long want = Math.max(1, seconds / Math.max(1, maxPoints));
    long[] steps = {1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400};
    long pick = steps[steps.length - 1];
    for (long st : steps) {
      if (st >= want) {
        pick = st;
        break;
      }
    }
    return pick + "s";
  }

  /** 相对时间（-1h）和 RFC3339 都不加引号；Flux 把引号里的内容当成字符串，range 不认。 */
  private static String fluxTimeLiteral(String expr, String fallback) {
    if (expr == null || expr.isBlank()) return fallback;
    if ("now()".equals(expr) || expr.startsWith("-") || expr.matches("^\\d.*")) return expr;
    return "\"" + expr + "\"";
  }

  private static Double toNumeric(Object value) {
    if (value == null) return null;
    if (value instanceof Boolean b) return b ? 1.0 : 0.0;
    if (value instanceof Number n) {
      double d = n.doubleValue();
      return Double.isFinite(d) ? d : null;
    }
    try {
      double d = Double.parseDouble(String.valueOf(value));
      return Double.isFinite(d) ? d : null;
    } catch (NumberFormatException e) {
      return null;
    }
  }

  private static String str(Map<String, Object> opts, String key, String def) {
    if (opts == null || opts.get(key) == null) return def;
    String v = String.valueOf(opts.get(key));
    return v.isBlank() ? def : v;
  }
}
