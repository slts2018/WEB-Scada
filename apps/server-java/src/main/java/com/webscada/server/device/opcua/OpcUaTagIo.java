package com.webscada.server.device.opcua;

import com.webscada.server.comm.config.DataPoint;
import com.webscada.server.comm.config.LinkDefinition;
import com.webscada.server.comm.config.OpcUaOptions;
import com.webscada.server.comm.data.Quality;
import com.webscada.server.comm.driver.DriverContext;
import com.webscada.server.comm.driver.IoRequest;
import com.webscada.server.comm.driver.IoResult;
import com.webscada.server.comm.driver.opcua.OpcUaDriver;
import com.webscada.server.comm.log.LinkLog;
import com.webscada.server.comm.metrics.LinkStats;
import com.webscada.server.config.ScadaProperties;
import com.webscada.server.model.DeviceMeta;
import com.webscada.server.model.TagMeta;
import com.webscada.server.store.DeviceFileStore;
import java.time.Clock;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Objects;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;

/**
 * 正式采集用的 OPC UA 读写：从变量管理里的设备和变量生成链路，复用 {@link OpcUaDriver}。
 * 不依赖 webscada.comm.enabled。
 */
@Service
public class OpcUaTagIo {
  private static final Logger log = LoggerFactory.getLogger(OpcUaTagIo.class);

  private final DeviceFileStore devices;
  private final ScadaProperties props;
  private final ConcurrentHashMap<String, Session> sessions = new ConcurrentHashMap<>();
  private final ConcurrentHashMap<String, Object> gates = new ConcurrentHashMap<>();

  public OpcUaTagIo(DeviceFileStore devices, ScadaProperties props) {
    this.devices = devices;
    this.props = props;
  }

  public boolean enabled() {
    return props.getOpcua().isEnabled();
  }

  public boolean drivesDevice(String deviceId) {
    if (!enabled() || deviceId == null || devices == null) return false;
    try {
      DeviceMeta d = devices.get(deviceId);
      return d != null && d.enabled() && isOpcUaProtocol(d.protocol());
    } catch (Exception e) {
      return false;
    }
  }

  public static boolean isOpcUaProtocol(String protocol) {
    if (protocol == null) return false;
    String p = protocol.trim().toLowerCase(Locale.ROOT);
    return "opcua".equals(p) || "opc-ua".equals(p) || "opc_ua".equals(p);
  }

  /** 无采集点时的连通探测：建立会话即可。 */
  public void ping(DeviceMeta dev) throws Exception {
    if (dev == null) throw new IllegalStateException("device not found");
    if (!dev.enabled()) throw new IllegalStateException("设备已停用");
    OpcUaChannel ch = OpcUaChannel.parse(dev.channel());
    if (ch == null) throw new IllegalArgumentException("bad opcua endpoint: " + dev.channel());
    synchronized (gate(dev.deviceId())) {
      ensureConnected(dev, ch, List.of());
    }
  }

  public List<ReadOkTagged> readAll(DeviceMeta dev, List<TagMeta> tags) throws Exception {
    if (dev == null) throw new IllegalStateException("device not found");
    if (!dev.enabled()) throw new IllegalStateException("设备已停用");
    OpcUaChannel ch = OpcUaChannel.parse(dev.channel());
    if (ch == null) throw new IllegalArgumentException("bad opcua endpoint: " + dev.channel());
    List<TagMeta> readable = new ArrayList<>();
    for (TagMeta meta : tags) {
      if (meta == null || meta.tagId() == null) continue;
      if (meta.address() == null || meta.address().isBlank()) continue;
      readable.add(meta);
    }
    if (readable.isEmpty()) return List.of();
    synchronized (gate(dev.deviceId())) {
      Session session = ensureConnected(dev, ch, readable);
      DriverContext ctx = context(dev.deviceId(), ch, "read");
      IoResult result = session.driver.read(ctx, new IoRequest(ctx.correlationId(), null, null));
      List<ReadOkTagged> out = new ArrayList<>(readable.size());
      for (TagMeta meta : readable) {
        IoResult.PointUpdate hit = null;
        if (result != null && result.points() != null) {
          for (IoResult.PointUpdate p : result.points()) {
            if (meta.tagId().equals(p.pointId())) {
              hit = p;
              break;
            }
          }
        }
        if (hit == null) {
          out.add(new ReadOkTagged(meta, null, "Bad"));
        } else {
          Quality q = hit.quality() == null ? Quality.BAD_DEVICE : hit.quality();
          out.add(new ReadOkTagged(meta, hit.value(), q.toLegacy()));
        }
      }
      return out;
    }
  }

  public void write(TagMeta meta, Object value) throws Exception {
    if (devices == null) throw new IllegalStateException("device store unavailable");
    DeviceMeta dev = devices.get(meta.deviceId());
    write(dev, meta, value);
  }

  public void write(DeviceMeta dev, TagMeta meta, Object value) throws Exception {
    if (dev == null) throw new IllegalStateException("device not found");
    if (!dev.enabled()) throw new IllegalStateException("设备已停用");
    if (meta.address() == null || meta.address().isBlank()) {
      throw new IllegalArgumentException("bad nodeId: " + meta.address());
    }
    OpcUaChannel ch = OpcUaChannel.parse(dev.channel());
    if (ch == null) throw new IllegalArgumentException("bad opcua endpoint: " + dev.channel());
    synchronized (gate(dev.deviceId())) {
      Session session = ensureConnected(dev, ch, List.of(meta));
      DriverContext ctx = context(dev.deviceId(), ch, "write");
      IoResult result =
          session.driver.write(ctx, new IoRequest(ctx.correlationId(), meta.tagId(), value));
      if (result == null || !result.ok()) {
        String detail =
            result != null && result.error() != null
                ? result.error().getMessage()
                : "write rejected";
        throw new IllegalStateException(detail == null ? "opcua write failed" : detail);
      }
      log.info(
          "opcua write ok device={} tag={} node={} value={}",
          meta.deviceId(),
          meta.tagId(),
          meta.address(),
          value);
    }
  }

  public void disconnect(String deviceId) {
    if (deviceId == null) return;
    synchronized (gate(deviceId)) {
      Session session = sessions.remove(deviceId);
      if (session != null) {
        try {
          session.driver.disconnect();
        } catch (Exception ignored) {
        }
      }
    }
  }

  public void invalidateOnError(String deviceId, Exception e) {
    disconnect(deviceId);
    if (e != null) {
      log.warn("opcua session dropped device={} detail={}", deviceId, e.toString());
    }
  }

  private Session ensureConnected(DeviceMeta dev, OpcUaChannel ch, List<TagMeta> tags)
      throws Exception {
    String fingerprint = fingerprint(ch, tags);
    Session existing = sessions.get(dev.deviceId());
    if (existing != null && Objects.equals(existing.fingerprint, fingerprint) && existing.connected) {
      existing.driver.rebind(buildLink(dev, ch, tags));
      return existing;
    }
    if (existing != null) {
      try {
        existing.driver.disconnect();
      } catch (Exception ignored) {
      }
      sessions.remove(dev.deviceId());
    }
    LinkDefinition link = buildLink(dev, ch, tags);
    OpcUaDriver driver = new OpcUaDriver(link);
    DriverContext ctx = context(dev.deviceId(), ch, "connect");
    try {
      driver.connect(ctx);
    } catch (Exception e) {
      try {
        driver.disconnect();
      } catch (Exception ignored) {
      }
      throw e;
    }
    Session session = new Session(driver, fingerprint, true);
    sessions.put(dev.deviceId(), session);
    log.info("opcua connected device={} endpoint={}", dev.deviceId(), ch.endpointUrl());
    return session;
  }

  private LinkDefinition buildLink(DeviceMeta dev, OpcUaChannel ch, List<TagMeta> tags) {
    List<DataPoint> points = new ArrayList<>();
    List<String> ids = new ArrayList<>();
    for (TagMeta meta : tags) {
      DataPoint point = toPoint(meta);
      points.add(point);
      ids.add(point.id());
    }
    ScadaProperties.OpcUa cfg = props.getOpcua();
    OpcUaOptions options =
        new OpcUaOptions(
            "",
            "None",
            "None",
            "",
            "",
            "",
            60_000,
            500,
            20,
            60,
            0,
            10,
            0,
            0,
            false,
            60_000,
            "",
            256);
    return new LinkDefinition(
        "opcua:" + dev.deviceId(),
        dev.deviceId(),
        "opcua",
        true,
        List.of(new LinkDefinition.Endpoint(ch.host(), ch.port())),
        ch.endpointUrl(),
        Math.max(200, cfg.getConnectTimeoutMs()),
        Math.max(200, cfg.getConnectTimeoutMs()),
        Math.max(200, cfg.getResponseTimeoutMs()),
        Math.max(500, (int) cfg.getPollMs()),
        0,
        0,
        300,
        5_000,
        0.0,
        5,
        5,
        60_000,
        60_000,
        60_000,
        ids,
        1,
        "0",
        3,
        0,
        1,
        points,
        Math.max(50, (int) cfg.getPollMs()),
        3,
        options,
        null,
        null);
  }

  private static DataPoint toPoint(TagMeta meta) {
    String type = mapType(meta.dataType());
    return new DataPoint(
        meta.tagId(),
        0,
        0,
        type,
        "high-first",
        "big",
        1d,
        0d,
        null,
        meta.address().trim(),
        null,
        null,
        null,
        meta.tagId());
  }

  private static String mapType(String dataType) {
    if (dataType == null || dataType.isBlank()) return "double";
    return switch (dataType.trim().toLowerCase(Locale.ROOT)) {
      case "bool", "boolean" -> "bool";
      case "byte", "sbyte" -> "sbyte";
      case "short", "int16" -> "int16";
      case "word", "ushort", "uint16" -> "uint16";
      case "int", "int32" -> "int32";
      case "dword", "uint", "uint32" -> "uint32";
      case "long", "llong", "int64" -> "int64";
      case "qword", "uint64" -> "uint64";
      case "float" -> "float";
      case "double" -> "double";
      case "char", "string" -> "string";
      default -> "double";
    };
  }

  private DriverContext context(String deviceId, OpcUaChannel ch, String op) {
    ScadaProperties.OpcUa cfg = props.getOpcua();
    String corr = op + "-" + UUID.randomUUID();
    return new DriverContext(
        "opcua:" + deviceId,
        "formal",
        corr,
        new LinkDefinition.Endpoint(ch.host(), ch.port()),
        Math.max(200, cfg.getConnectTimeoutMs()),
        Math.max(200, cfg.getResponseTimeoutMs()),
        new LinkLog(
            "opcua:" + deviceId,
            deviceId,
            "opcua",
            Clock.systemUTC(),
            LinkLog.slf4j("opcua:" + deviceId)),
        new LinkStats(),
        Clock.systemUTC());
  }

  /** 会话按 endpoint 复用；点表变化只 rebind，避免不同 scan 周期反复断连。 */
  private static String fingerprint(OpcUaChannel ch, List<TagMeta> tags) {
    return ch.endpointUrl();
  }

  private Object gate(String deviceId) {
    return gates.computeIfAbsent(deviceId, k -> new Object());
  }

  public record ReadOkTagged(TagMeta meta, Object value, String quality) {}

  private static final class Session {
    final OpcUaDriver driver;
    final String fingerprint;
    final boolean connected;

    Session(OpcUaDriver driver, String fingerprint, boolean connected) {
      this.driver = driver;
      this.fingerprint = fingerprint;
      this.connected = connected;
    }
  }
}
