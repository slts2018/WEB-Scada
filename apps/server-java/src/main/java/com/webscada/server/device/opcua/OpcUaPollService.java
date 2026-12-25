package com.webscada.server.device.opcua;

import com.webscada.server.config.ScadaProperties;
import com.webscada.server.model.DeviceMeta;
import com.webscada.server.model.TagMeta;
import com.webscada.server.model.TagValue;
import com.webscada.server.service.CommsEventLogService;
import com.webscada.server.service.DeviceStatusService;
import com.webscada.server.service.TagRuntimeService;
import com.webscada.server.store.DeviceFileStore;
import jakarta.annotation.PreDestroy;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;

/**
 * 正式采集：轮询变量管理中的 OPC UA 设备，写入 Tag 运行时。
 * 连接失败时断开会话并标 Bad/Offline，下一轮自动重连。
 */
@Service
public class OpcUaPollService {
  private static final Logger log = LoggerFactory.getLogger(OpcUaPollService.class);

  private final DeviceFileStore devices;
  private final TagRuntimeService runtime;
  private final DeviceStatusService linkStatus;
  private final CommsEventLogService commsLog;
  private final OpcUaTagIo io;
  private final ScadaProperties props;
  private final AtomicBoolean busy = new AtomicBoolean(false);
  private final ConcurrentHashMap<String, Boolean> lastOnline = new ConcurrentHashMap<>();
  private final ConcurrentHashMap<String, Boolean> lastEnabled = new ConcurrentHashMap<>();
  private final ConcurrentHashMap<String, Long> lastScanAt = new ConcurrentHashMap<>();
  private final ConcurrentHashMap<String, Integer> failCounts = new ConcurrentHashMap<>();
  private volatile long lastWarnAt;
  private final ExecutorService pollExec =
      Executors.newSingleThreadExecutor(
          r -> {
            Thread t = new Thread(r, "opcua-poll");
            t.setDaemon(true);
            return t;
          });

  public OpcUaPollService(
      DeviceFileStore devices,
      TagRuntimeService runtime,
      DeviceStatusService linkStatus,
      CommsEventLogService commsLog,
      OpcUaTagIo io,
      ScadaProperties props) {
    this.devices = devices;
    this.runtime = runtime;
    this.linkStatus = linkStatus;
    this.commsLog = commsLog;
    this.io = io;
    this.props = props;
  }

  @Scheduled(fixedDelay = 50)
  public void poll() {
    if (!io.enabled()) return;
    if (!busy.compareAndSet(false, true)) return;
    pollExec.execute(
        () -> {
          try {
            doPoll();
          } catch (Exception e) {
            warn("poll failed", e);
          } finally {
            busy.set(false);
          }
        });
  }

  @PreDestroy
  public void shutdown() {
    pollExec.shutdownNow();
    for (String id : new ArrayList<>(lastOnline.keySet())) {
      io.disconnect(id);
    }
  }

  private void doPoll() throws Exception {
    List<DeviceMeta> allDevices = devices.list();
    if (allDevices.isEmpty()) return;

    Map<String, DeviceMeta> byId = new HashMap<>();
    for (DeviceMeta d : allDevices) {
      if (d == null || d.deviceId() == null) continue;
      if (!OpcUaTagIo.isOpcUaProtocol(d.protocol())) continue;
      Boolean prevEnabled = lastEnabled.put(d.deviceId(), d.enabled());
      if (prevEnabled != null && prevEnabled != d.enabled()) {
        commsLog.deviceEnabledChanged(d, d.enabled());
      }
      if (!d.enabled()) {
        io.disconnect(d.deviceId());
        lastOnline.remove(d.deviceId());
        failCounts.remove(d.deviceId());
        continue;
      }
      byId.put(d.deviceId(), d);
    }
    for (String id : new ArrayList<>(lastOnline.keySet())) {
      if (!byId.containsKey(id)) {
        lastOnline.remove(id);
        failCounts.remove(id);
        io.disconnect(id);
      }
    }
    if (byId.isEmpty()) return;

    Map<String, List<TagMeta>> tagsByDevice = new HashMap<>();
    for (TagMeta meta : runtime.getMetas()) {
      if (meta == null || meta.deviceId() == null) continue;
      if (!byId.containsKey(meta.deviceId())) continue;
      if (meta.address() == null || meta.address().isBlank()) continue;
      tagsByDevice.computeIfAbsent(meta.deviceId(), k -> new ArrayList<>()).add(meta);
    }

    long now = System.currentTimeMillis();
    long pingEvery = Math.max(1000L, props.getOpcua().getPollMs());
    for (DeviceMeta dev : byId.values()) {
      List<TagMeta> tags = tagsByDevice.getOrDefault(dev.deviceId(), List.of());
      OpcUaChannel ch = OpcUaChannel.parse(dev.channel());
      if (ch == null) {
        if (!scanDue("badch:" + dev.deviceId(), pingEvery, now)) continue;
        lastScanAt.put("badch:" + dev.deviceId(), now);
        commsLog.rememberReason(dev.deviceId(), "通道无效");
        noteOnline(dev, false, "通道无效");
        linkStatus.report(dev.deviceId(), false, "offline", "通道无效");
        markBad(tags);
        continue;
      }
      List<TagMeta> due = new ArrayList<>();
      try {
        if (tags.isEmpty()) {
          if (!scanDue("ping:" + dev.deviceId(), pingEvery, now)) continue;
          lastScanAt.put("ping:" + dev.deviceId(), now);
          // 无采集点：只做连通探测（读空点集前先连上）
          io.ping(dev);
        } else {
          // 同一扫描周期整组到期一起采，写入共用 now。
          Map<Integer, List<TagMeta>> byPeriod = new HashMap<>();
          for (TagMeta meta : tags) {
            byPeriod.computeIfAbsent(scanPeriod(meta), k -> new ArrayList<>()).add(meta);
          }
          for (Map.Entry<Integer, List<TagMeta>> pe : byPeriod.entrySet()) {
            int period = pe.getKey();
            List<TagMeta> group = pe.getValue();
            boolean anyDue = false;
            for (TagMeta meta : group) {
              if (scanDue(meta.tagId(), period, now)) {
                anyDue = true;
                break;
              }
            }
            if (!anyDue) continue;
            for (TagMeta meta : group) {
              due.add(meta);
              lastScanAt.put(meta.tagId(), now);
            }
          }
          if (due.isEmpty()) continue;
          List<OpcUaTagIo.ReadOkTagged> values = io.readAll(dev, due);
          for (OpcUaTagIo.ReadOkTagged row : values) {
            if ("Bad".equals(row.quality()) || "Offline".equals(row.quality())) {
              markOne(row.meta(), row.quality(), now);
            } else {
              runtime.setTagValue(row.meta().tagId(), row.value(), row.quality(), now);
            }
          }
        }
        failCounts.put(dev.deviceId(), 0);
        commsLog.rememberReason(dev.deviceId(), "采集正常");
        noteOnline(dev, true, "采集正常");
        linkStatus.report(dev.deviceId(), true, "online", null);
      } catch (Exception ex) {
        warn("device " + dev.deviceId() + " query failed", ex);
        io.invalidateOnError(dev.deviceId(), ex);
        int fails = failCounts.merge(dev.deviceId(), 1, Integer::sum);
        commsLog.rememberReason(dev.deviceId(), "连接失败");
        noteOnline(dev, false, "连接失败", fails, false);
        linkStatus.report(dev.deviceId(), false, "offline", "连接失败");
        markBad(due.isEmpty() ? tags : due);
      }
    }
  }

  private static int scanPeriod(TagMeta meta) {
    int ms = meta.scanPeriodMs() == null ? 1000 : meta.scanPeriodMs();
    return Math.max(50, ms);
  }

  private boolean scanDue(String key, long periodMs, long now) {
    long last = lastScanAt.getOrDefault(key, 0L);
    return last == 0L || now - last >= periodMs;
  }

  private void noteOnline(DeviceMeta dev, boolean online, String detail) {
    noteOnline(dev, online, detail, 0, false);
  }

  private void noteOnline(
      DeviceMeta dev, boolean online, String detail, int failCount, boolean enteredCooldown) {
    if (dev == null || dev.deviceId() == null) return;
    String id = dev.deviceId();
    Boolean prev = lastOnline.put(id, online);
    if (prev != null && prev == online) return;
    commsLog.deviceOnlineChanged(id, online, detail, failCount, enteredCooldown);
  }

  private void markBad(List<TagMeta> tags) {
    long timestamp = System.currentTimeMillis();
    for (TagMeta meta : tags) markOne(meta, "Bad", timestamp);
  }

  private void markOne(TagMeta meta, String quality) {
    markOne(meta, quality, System.currentTimeMillis());
  }

  private void markOne(TagMeta meta, String quality, long timestamp) {
    TagValue cur = runtime.getTagValue(meta.tagId());
    Object v = cur != null ? cur.value() : fallback(meta.dataType());
    runtime.setTagValue(meta.tagId(), v, quality, timestamp);
  }

  private static Object fallback(String dataType) {
    return switch (dataType == null ? "float" : dataType) {
      case "bool" -> false;
      case "string", "char" -> "";
      default -> 0;
    };
  }

  private void warn(String msg, Exception e) {
    long now = System.currentTimeMillis();
    if (now - lastWarnAt > 10_000) {
      lastWarnAt = now;
      log.warn("opcua: {} — {}", msg, e.toString());
    }
  }
}
