package com.webscada.server.service;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.webscada.server.config.ScadaProperties;
import com.webscada.server.db.MysqlBootstrap;
import com.webscada.server.store.AlarmEventStore;
import java.io.IOException;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.Charset;
import java.nio.charset.StandardCharsets;
import java.nio.file.FileVisitResult;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.nio.file.SimpleFileVisitor;
import java.nio.file.StandardCopyOption;
import java.nio.file.attribute.BasicFileAttributes;
import java.time.Duration;
import java.time.Instant;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;

/**
 * 数据库配置里的「数据保存时间」和「存储路径」。
 *
 * <p>保存时间：历史数据（InfluxDB 当前 bucket）、报警事件（MySQL alarm_events，MySQL 不可用时的
 * alarm-events.json）、应用日志（web-scada.log 及轮转文件）。默认各 30 天，只删早于保存时间的数据。
 *
 * <p>存储路径：历史数据目录（influxd 的 bolt/engine 所在目录）、MySQL 数据目录（datadir）、日志目录。
 * 改路径时先停对应进程，把目录内容复制到新目录，改启动参数后再启动并校验；任何一步失败都回到原目录。
 * 迁移成功后原目录保留为备份，不删除。
 */
@Service
public class StorageAdminService {
  private static final Logger log = LoggerFactory.getLogger(StorageAdminService.class);
  private static final Pattern DEFAULTS_FILE =
      Pattern.compile("--defaults-file=(?:\"([^\"]+)\"|(\\S+))", Pattern.CASE_INSENSITIVE);
  private static final Pattern ENGINE_PATH =
      Pattern.compile("--engine-path=(?:\"([^\"]+)\"|(\\S+))", Pattern.CASE_INSENSITIVE);
  private static final Pattern BIND_PORT = Pattern.compile("--http-bind-address=(?:\"?)[^\\s\"]*:(\\d+)");

  private final ScadaProperties props;
  private final MysqlBootstrap mysql;
  private final AlarmEventStore alarmEvents;
  private final AppLogService appLogs;
  private final DatabaseSettingsService settings;
  private final ObjectMapper mapper = new ObjectMapper();
  private final HttpClient http =
      HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build();
  private final Object migrateLock = new Object();

  private volatile Map<String, Object> lastCleanup = Map.of();

  public StorageAdminService(
      ScadaProperties props,
      MysqlBootstrap mysql,
      AlarmEventStore alarmEvents,
      AppLogService appLogs,
      DatabaseSettingsService settings) {
    this.props = props;
    this.mysql = mysql;
    this.alarmEvents = alarmEvents;
    this.appLogs = appLogs;
    this.settings = settings;
  }

  // ---------------------------------------------------------------- 保存时间

  /** 启动后稍等数据库就绪再清理一次，之后每小时一次。 */
  @Scheduled(initialDelay = 60_000, fixedDelay = 3_600_000)
  public void scheduledCleanup() {
    try {
      cleanupNow();
    } catch (Exception e) {
      log.warn("retention cleanup failed: {}", e.toString());
    }
  }

  public synchronized Map<String, Object> cleanupNow() {
    Map<String, Object> out = new LinkedHashMap<>();
    out.put("history", cleanHistory(settings.getHistoryRetentionDays()));
    out.put("alarm", cleanAlarms(settings.getAlarmRetentionDays()));
    out.put("log", cleanLogs(settings.getLogRetentionDays()));
    out.put("at", System.currentTimeMillis());
    lastCleanup = out;
    log.info("retention cleanup: {}", out);
    return out;
  }

  public Map<String, Object> lastCleanup() {
    return lastCleanup;
  }

  private static long cutoffMs(int days) {
    return System.currentTimeMillis() - days * 86_400_000L;
  }

  private Map<String, Object> cleanAlarms(int days) {
    Map<String, Object> r = new LinkedHashMap<>();
    r.put("days", days);
    try {
      int n = alarmEvents.deleteOlderThan(cutoffMs(days));
      r.put("ok", true);
      r.put("deleted", n);
    } catch (Exception e) {
      r.put("ok", false);
      r.put("error", e.getMessage());
    }
    return r;
  }

  private Map<String, Object> cleanLogs(int days) {
    Map<String, Object> r = new LinkedHashMap<>();
    r.put("days", days);
    try {
      int n = appLogs.deleteOlderThan(cutoffMs(days));
      r.put("ok", true);
      r.put("deleted", n);
    } catch (Exception e) {
      r.put("ok", false);
      r.put("error", e.getMessage());
    }
    return r;
  }

  private Map<String, Object> cleanHistory(int days) {
    Map<String, Object> r = new LinkedHashMap<>();
    r.put("days", days);
    ScadaProperties.Influx inf = props.getInflux();
    if (inf.getToken() == null || inf.getToken().isBlank() || inf.getUrl() == null) {
      r.put("ok", false);
      r.put("error", "InfluxDB 未配置");
      return r;
    }
    try {
      String base = inf.getUrl().replaceAll("/+$", "");
      String orgQ = URLEncoder.encode(inf.getOrg(), StandardCharsets.UTF_8);
      String bucketQ = URLEncoder.encode(inf.getBucket(), StandardCharsets.UTF_8);
      HttpResponse<String> found =
          send(
              HttpRequest.newBuilder(
                      URI.create(base + "/api/v2/buckets?org=" + orgQ + "&name=" + bucketQ))
                  .GET());
      if (found.statusCode() / 100 != 2) {
        throw new IOException("读取 bucket 失败 HTTP " + found.statusCode());
      }
      JsonNode buckets = mapper.readTree(found.body()).path("buckets");
      if (!buckets.isArray() || buckets.isEmpty()) throw new IOException("bucket 不存在：" + inf.getBucket());
      String id = buckets.get(0).path("id").asText();
      long seconds = days * 86_400L;
      String body = "{\"retentionRules\":[{\"type\":\"expire\",\"everySeconds\":" + seconds + "}]}";
      HttpResponse<String> patched =
          send(
              HttpRequest.newBuilder(URI.create(base + "/api/v2/buckets/" + id))
                  .header("Content-Type", "application/json")
                  .method("PATCH", HttpRequest.BodyPublishers.ofString(body)));
      if (patched.statusCode() / 100 != 2) {
        throw new IOException("设置 bucket 保存时间失败 HTTP " + patched.statusCode() + " " + patched.body());
      }
      // bucket 保存时间按分片组过期，可能晚几天；再用删除接口把早于截止时间的点立即删掉。
      Instant cutoff = Instant.ofEpochMilli(cutoffMs(days));
      String del =
          mapper.writeValueAsString(
              Map.of(
                  "start", "1678-01-01T00:00:00Z",
                  "stop", DateTimeFormatter.ISO_INSTANT.format(cutoff)));
      HttpResponse<String> deleted =
          send(
              HttpRequest.newBuilder(
                      URI.create(base + "/api/v2/delete?org=" + orgQ + "&bucket=" + bucketQ))
                  .header("Content-Type", "application/json")
                  .POST(HttpRequest.BodyPublishers.ofString(del)));
      if (deleted.statusCode() / 100 != 2) {
        throw new IOException("删除过期历史点失败 HTTP " + deleted.statusCode() + " " + deleted.body());
      }
      r.put("ok", true);
      r.put("cutoff", cutoff.toString());
    } catch (Exception e) {
      r.put("ok", false);
      r.put("error", e.getMessage());
    }
    return r;
  }

  private HttpResponse<String> send(HttpRequest.Builder b) throws IOException, InterruptedException {
    return http.send(
        b.header("Authorization", "Token " + props.getInflux().getToken())
            .timeout(Duration.ofMinutes(10))
            .build(),
        HttpResponse.BodyHandlers.ofString());
  }

  // ---------------------------------------------------------------- 存储路径

  public Map<String, Object> currentPaths() {
    Map<String, Object> out = new LinkedHashMap<>();
    Map<String, Object> history = new LinkedHashMap<>();
    Optional<ProcInfo> inf = findProcess("influxd.exe");
    if (inf.isPresent()) {
      String engine = arg(ENGINE_PATH, inf.get().cmd());
      history.put(
          "path",
          engine == null
              ? null
              : Paths.get(engine).toAbsolutePath().normalize().getParent().toString());
      history.put("running", true);
      history.put("managed", engine != null);
    } else {
      Path home = influxHome();
      Path dir = home == null ? null : readPointer(home.resolve("storage-data-dir.txt"), home.resolve("data"));
      history.put("path", dir == null ? null : dir.toString());
      history.put("running", false);
      history.put("managed", home != null);
    }
    Map<String, Object> my = new LinkedHashMap<>();
    Path datadir = liveMysqlDatadir();
    my.put("path", datadir == null ? null : datadir.toString());
    my.put("running", findProcess("mysqld.exe").isPresent());
    my.put("managed", datadir != null && mysqlDefaultsFile() != null);
    Map<String, Object> logs = new LinkedHashMap<>();
    logs.put("path", appLogs.getDirectory().toString());
    logs.put("running", true);
    logs.put("managed", true);
    out.put("history", history);
    out.put("mysql", my);
    out.put("logs", logs);
    return out;
  }

  /** 按请求修改路径。返回每一项的结果：ok / changed / from / to / error。失败的项保持原路径。 */
  public Map<String, Object> applyPathChanges(Map<String, Object> req) {
    Map<String, Object> results = new LinkedHashMap<>();
    synchronized (migrateLock) {
      if (req.get("logs") != null && !String.valueOf(req.get("logs")).isBlank()) {
        results.put("logs", moveLogs(String.valueOf(req.get("logs")).trim()));
      }
      if (req.get("mysql") != null && !String.valueOf(req.get("mysql")).isBlank()) {
        results.put("mysql", moveMysql(String.valueOf(req.get("mysql")).trim()));
      }
      if (req.get("history") != null && !String.valueOf(req.get("history")).isBlank()) {
        results.put("history", moveInflux(String.valueOf(req.get("history")).trim()));
      }
    }
    return results;
  }

  private static Map<String, Object> result(
      boolean ok, boolean changed, String from, String to, String error) {
    Map<String, Object> r = new LinkedHashMap<>();
    r.put("ok", ok);
    r.put("changed", changed);
    r.put("from", from);
    r.put("to", to);
    if (error != null) r.put("error", error);
    return r;
  }

  private static Path parseTarget(String raw) throws IOException {
    Path p;
    try {
      p = Paths.get(raw);
    } catch (Exception e) {
      throw new IOException("路径无效：" + raw);
    }
    if (!p.isAbsolute()) throw new IOException("请填写绝对路径，例如 D:\\WebScadaData");
    return p.toAbsolutePath().normalize();
  }

  /**
   * 检查新目录。返回错误说明；null 表示可用。
   * 新目录不存在或为空：直接用。
   * 新目录非空：只有它看起来是同类数据目录（例如以前迁移前留下的原目录）时才允许，
   * 迁移前会把它整体改名保留为备份，不删除。其他非空目录一律拒绝，避免覆盖别的文件。
   */
  private static String checkTarget(Path from, Path to, String kind) {
    if (to.startsWith(from)) return "新目录不能在当前目录里面";
    if (from.startsWith(to)) return "新目录不能是当前目录的上级目录";
    if (Files.exists(to) && !Files.isDirectory(to)) return "新路径已存在且不是目录";
    try {
      if (Files.isDirectory(to)) {
        boolean empty;
        try (var s = Files.list(to)) {
          empty = s.findAny().isEmpty();
        }
        if (!empty && !looksLikeDataDir(to, kind)) {
          return "新目录已存在且不是空目录，为避免覆盖其中的文件已停止迁移";
        }
      }
      Path parent = to.getParent();
      while (parent != null && !Files.exists(parent)) parent = parent.getParent();
      if (parent == null || !Files.isWritable(parent)) return "新目录的上级目录不存在或不可写";
    } catch (IOException e) {
      return "无法读取新目录：" + e.getMessage();
    }
    return null;
  }

  private static boolean looksLikeDataDir(Path dir, String kind) {
    if ("mysql".equals(kind)) {
      return Files.isDirectory(dir.resolve("mysql")) && Files.exists(dir.resolve("ibdata1"));
    }
    if ("history".equals(kind)) {
      return Files.isRegularFile(dir.resolve("influxd.bolt"));
    }
    return false;
  }

  /** 目标目录非空（同类旧数据目录）时，整体改名保留。返回备份路径，没有改名则返回 null。 */
  private static Path setAsideIfPresent(Path to) throws IOException {
    if (!Files.isDirectory(to)) return null;
    try (var s = Files.list(to)) {
      if (s.findAny().isEmpty()) {
        Files.delete(to);
        return null;
      }
    }
    String stamp = DateTimeFormatter.ofPattern("yyyyMMdd-HHmmss").format(java.time.LocalDateTime.now());
    Path bak = to.resolveSibling(to.getFileName() + ".before-restore-" + stamp);
    Files.move(to, bak);
    return bak;
  }

  // ---- 日志

  private Map<String, Object> moveLogs(String raw) {
    Path from = appLogs.getDirectory();
    Path to;
    try {
      to = parseTarget(raw);
    } catch (IOException e) {
      return result(false, false, from.toString(), raw, e.getMessage());
    }
    if (to.equals(from)) return result(true, false, from.toString(), to.toString(), null);
    String bad = checkTarget(from, to, "logs");
    if (bad != null) return result(false, false, from.toString(), to.toString(), bad);
    try {
      appLogs.relocate(to);
      settings.setLogsPath(to.toString());
      return result(true, true, from.toString(), to.toString(), null);
    } catch (Exception e) {
      return result(false, false, from.toString(), to.toString(), "日志迁移失败，已继续使用原目录：" + e.getMessage());
    }
  }

  // ---- MySQL

  private Path mysqlDefaultsFile() {
    Optional<ProcInfo> p = findProcess("mysqld.exe");
    if (p.isPresent()) {
      String f = arg(DEFAULTS_FILE, p.get().cmd());
      if (f != null && Files.isRegularFile(Paths.get(f))) return Paths.get(f).toAbsolutePath().normalize();
    }
    Path home = mysqlHome();
    if (home != null && Files.isRegularFile(home.resolve("my.ini"))) return home.resolve("my.ini");
    return null;
  }

  private Path mysqlHome() {
    String env = System.getenv("SCADA_MYSQL_HOME");
    if (env != null
        && !env.isBlank()
        && Files.isRegularFile(Paths.get(env, "bin", "mysqld.exe"))) {
      return Paths.get(env).toAbsolutePath().normalize();
    }
    String local = System.getenv("LOCALAPPDATA");
    if (local != null) {
      Path p = Paths.get(local, "WebScada", "mysql");
      if (Files.isRegularFile(p.resolve("bin").resolve("mysqld.exe"))) return p;
    }
    return null;
  }

  private Path influxHome() {
    String env = System.getenv("SCADA_INFLUX_HOME");
    if (env != null && !env.isBlank() && Files.isRegularFile(Paths.get(env, "influxd.exe"))) {
      return Paths.get(env).toAbsolutePath().normalize();
    }
    String local = System.getenv("LOCALAPPDATA");
    if (local != null) {
      Path p = Paths.get(local, "WebScada", "influxdb");
      if (Files.isRegularFile(p.resolve("influxd.exe"))) return p;
    }
    return null;
  }

  private Path liveMysqlDatadir() {
    if (!mysql.isReady()) return null;
    try {
      String d = mysql.jdbc().queryForObject("SELECT @@datadir", String.class);
      if (d == null) return null;
      return Paths.get(d).toAbsolutePath().normalize();
    } catch (Exception e) {
      return null;
    }
  }

  private Map<String, Object> moveMysql(String raw) {
    Path from = liveMysqlDatadir();
    String host = props.getMysql().getHost();
    if (from == null) return result(false, false, null, raw, "MySQL 未连接，无法读取当前数据目录");
    if (!isLocalHost(host)) {
      return result(false, false, from.toString(), raw, "MySQL 不在本机，不能由本程序迁移数据目录");
    }
    Path ini = mysqlDefaultsFile();
    Optional<ProcInfo> proc = findProcess("mysqld.exe");
    if (ini == null || proc.isEmpty()) {
      return result(false, false, from.toString(), raw, "没有找到本机内置 MySQL 的启动配置（my.ini），不能自动迁移");
    }
    Path to;
    try {
      to = parseTarget(raw);
    } catch (IOException e) {
      return result(false, false, from.toString(), raw, e.getMessage());
    }
    if (to.equals(from)) return result(true, false, from.toString(), to.toString(), null);
    String bad = checkTarget(from, to, "mysql");
    if (bad != null) return result(false, false, from.toString(), to.toString(), bad);

    Path bin = Paths.get(proc.get().exe()).getParent();
    Path installDir = ini.getParent();
    Path pointer = installDir.resolve("storage-data-dir.txt");
    String oldIni;
    String oldPointer = readTextOrNull(pointer);
    try {
      oldIni = Files.readString(ini, Charset.defaultCharset());
    } catch (IOException e) {
      return result(false, false, from.toString(), to.toString(), "读取 my.ini 失败：" + e.getMessage());
    }
    int port = props.getMysql().getPort();
    mysql.close();
    Path aside = null;
    boolean stopped = false;
    try {
      long mysqlPid = proc.get().pid();
      if (!stopMysql(bin, port)) throw new IOException("停止 MySQL 超时");
      // 端口关闭后进程可能还没退出、文件仍被占用，等进程真正结束。
      waitProcessExit(mysqlPid, 60);
      stopped = true;
      aside = setAsideIfPresent(to);
      copyDirectory(from, to);
      writeDatadir(ini, oldIni, to);
      Files.writeString(pointer, to.toString(), StandardCharsets.UTF_8);
      startMysql(proc.get(), ini);
      if (!waitPort(port, true, 90)) throw new IOException("MySQL 在新目录启动后 90 秒内没有监听端口 " + port);
      if (!settings.reinitMysql()) throw new IOException("MySQL 在新目录启动后无法连接：" + mysql.getLastError());
      Path live = liveMysqlDatadir();
      if (live == null || !live.equals(to)) throw new IOException("MySQL 启动后的数据目录不是新目录：" + live);
      settings.setMysqlPath(to.toString());
      log.info("mysql datadir moved {} -> {} (previous target kept at {})", from, to, aside);
      Map<String, Object> ok = result(true, true, from.toString(), to.toString(), null);
      ok.put("previousCopy", from.toString());
      if (aside != null) ok.put("targetBackup", aside.toString());
      return ok;
    } catch (Exception e) {
      String reason = e.getMessage() == null ? e.toString() : e.getMessage();
      String rollback =
          stopped
              ? rollbackMysql(proc.get(), bin, ini, oldIni, pointer, oldPointer, port, to, aside)
              : "";
      settings.reinitMysql();
      return result(
          false, false, from.toString(), to.toString(), "MySQL 迁移失败，已继续使用原目录：" + reason + rollback);
    }
  }

  private String rollbackMysql(
      ProcInfo proc,
      Path bin,
      Path ini,
      String oldIni,
      Path pointer,
      String oldPointer,
      int port,
      Path to,
      Path aside) {
    try {
      mysql.close();
      if (portOpen(port)) stopMysql(bin, port);
      Files.writeString(ini, oldIni, Charset.defaultCharset());
      restorePointer(pointer, oldPointer);
      if (!portOpen(port)) startMysql(proc, ini);
      boolean up = waitPort(port, true, 90);
      // 只删除本次复制出来的新目录，原目录不动；若目标原来有旧数据，改回原名。
      deleteDirectoryQuietly(to);
      if (aside != null && !Files.exists(to)) Files.move(aside, to);
      return up ? "" : "；回退到原目录后 MySQL 未能启动，请检查";
    } catch (Exception e) {
      return "；回退原目录时出错：" + e.getMessage();
    }
  }

  private boolean stopMysql(Path bin, int port) throws Exception {
    Path admin = bin.resolve("mysqladmin.exe");
    if (!Files.isRegularFile(admin)) admin = bin.resolve("mariadb-admin.exe");
    ScadaProperties.Mysql m = props.getMysql();
    List<String> cmd = new ArrayList<>();
    cmd.add(admin.toString());
    cmd.add("-u" + m.getUser());
    cmd.add("-h");
    cmd.add("127.0.0.1");
    cmd.add("-P");
    cmd.add(String.valueOf(port));
    if (m.getPassword() != null && !m.getPassword().isEmpty()) cmd.add("-p" + m.getPassword());
    cmd.add("shutdown");
    Process p = new ProcessBuilder(cmd).redirectErrorStream(true).start();
    p.getInputStream().readAllBytes();
    p.waitFor(60, TimeUnit.SECONDS);
    return waitPort(port, false, 60);
  }

  private void startMysql(ProcInfo proc, Path ini) throws IOException {
    new ProcessBuilder(proc.exe(), "--defaults-file=" + ini)
        .directory(Paths.get(proc.exe()).getParent().getParent().toFile())
        .redirectOutput(ProcessBuilder.Redirect.DISCARD)
        .redirectError(ProcessBuilder.Redirect.DISCARD)
        .start();
  }

  private static void writeDatadir(Path ini, String oldIni, Path to) throws IOException {
    String value = to.toString().replace('\\', '/');
    String[] lines = oldIni.split("\r?\n", -1);
    boolean replaced = false;
    StringBuilder sb = new StringBuilder();
    for (int i = 0; i < lines.length; i++) {
      String line = lines[i];
      if (line.trim().toLowerCase(Locale.ROOT).matches("^datadir\\s*=.*")) {
        line = "datadir=" + value;
        replaced = true;
      }
      sb.append(line);
      if (i < lines.length - 1) sb.append("\r\n");
    }
    if (!replaced) sb.append("\r\ndatadir=").append(value).append("\r\n");
    Files.writeString(ini, sb.toString(), Charset.defaultCharset());
  }

  // ---- InfluxDB

  private Map<String, Object> moveInflux(String raw) {
    Optional<ProcInfo> proc = findProcess("influxd.exe");
    if (proc.isEmpty()) return result(false, false, null, raw, "没有找到本机正在运行的 InfluxDB 进程，不能自动迁移");
    String engine = arg(ENGINE_PATH, proc.get().cmd());
    if (engine == null) {
      return result(false, false, null, raw, "InfluxDB 进程没有 --engine-path 参数，不能确定当前数据目录");
    }
    Path from = Paths.get(engine).toAbsolutePath().normalize().getParent();
    Path to;
    try {
      to = parseTarget(raw);
    } catch (IOException e) {
      return result(false, false, from.toString(), raw, e.getMessage());
    }
    if (to.equals(from)) return result(true, false, from.toString(), to.toString(), null);
    String bad = checkTarget(from, to, "history");
    if (bad != null) return result(false, false, from.toString(), to.toString(), bad);
    int port = 8086;
    Matcher bm = BIND_PORT.matcher(proc.get().cmd());
    if (bm.find()) port = Integer.parseInt(bm.group(1));
    Path installDir = Paths.get(proc.get().exe()).getParent();
    Path pointer = installDir.resolve("storage-data-dir.txt");
    String oldPointer = readTextOrNull(pointer);
    Path aside = null;
    try {
      stopProcess(proc.get().pid(), port);
      waitProcessExit(proc.get().pid(), 60);
      aside = setAsideIfPresent(to);
      copyDirectory(from, to);
      Files.writeString(pointer, to.toString(), StandardCharsets.UTF_8);
      startInflux(proc.get(), to, port);
      if (!waitPort(port, true, 120)) throw new IOException("InfluxDB 在新目录启动后 120 秒内没有监听端口 " + port);
      if (!waitInfluxHealth(port, 60)) throw new IOException("InfluxDB 在新目录启动后健康检查未通过");
      if (!settings.reinitInflux()) throw new IOException("InfluxDB 在新目录启动后无法连接");
      settings.setHistoryPath(to.toString());
      log.info("influx data dir moved {} -> {} (previous target kept at {})", from, to, aside);
      Map<String, Object> ok = result(true, true, from.toString(), to.toString(), null);
      ok.put("previousCopy", from.toString());
      if (aside != null) ok.put("targetBackup", aside.toString());
      return ok;
    } catch (Exception e) {
      String reason = e.getMessage() == null ? e.toString() : e.getMessage();
      String rollback = "";
      try {
        Optional<ProcInfo> now = findProcess("influxd.exe");
        if (now.isPresent()) stopProcess(now.get().pid(), port);
        else waitPort(port, false, 10);
        restorePointer(pointer, oldPointer);
        startInflux(proc.get(), from, port);
        boolean up = waitPort(port, true, 120) && waitInfluxHealth(port, 60);
        settings.reinitInflux();
        deleteDirectoryQuietly(to);
        if (aside != null && !Files.exists(to)) Files.move(aside, to);
        if (!up) rollback = "；回退到原目录后 InfluxDB 未能启动，请检查";
      } catch (Exception re) {
        rollback = "；回退原目录时出错：" + re.getMessage();
      }
      return result(
          false, false, from.toString(), to.toString(), "历史数据迁移失败，已继续使用原目录：" + reason + rollback);
    }
  }

  private void startInflux(ProcInfo proc, Path dataDir, int port) throws IOException {
    Path bolt = dataDir.resolve("influxd.bolt");
    Path engine = dataDir.resolve("engine");
    new ProcessBuilder(
            proc.exe(),
            "--bolt-path=" + bolt,
            "--engine-path=" + engine,
            "--http-bind-address=127.0.0.1:" + port,
            "--log-level=error")
        .directory(Paths.get(proc.exe()).getParent().toFile())
        .redirectOutput(ProcessBuilder.Redirect.DISCARD)
        .redirectError(ProcessBuilder.Redirect.DISCARD)
        .start();
  }

  private boolean waitInfluxHealth(int port, int seconds) throws InterruptedException {
    long deadline = System.currentTimeMillis() + seconds * 1000L;
    while (System.currentTimeMillis() < deadline) {
      try {
        HttpResponse<String> r =
            http.send(
                HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/health"))
                    .timeout(Duration.ofSeconds(5))
                    .GET()
                    .build(),
                HttpResponse.BodyHandlers.ofString());
        if (r.statusCode() == 200 && r.body().contains("pass")) return true;
      } catch (Exception ignored) {
      }
      Thread.sleep(1000);
    }
    return false;
  }

  private static void waitProcessExit(long pid, int seconds) throws InterruptedException {
    Optional<ProcessHandle> h = ProcessHandle.of(pid);
    if (h.isEmpty()) return;
    try {
      h.get().onExit().get(seconds, TimeUnit.SECONDS);
    } catch (Exception ignored) {
    }
    Thread.sleep(500);
  }

  private void stopProcess(long pid, int port) throws Exception {
    ProcessHandle.of(pid).ifPresent(ProcessHandle::destroy);
    if (!waitPort(port, false, 30)) {
      ProcessHandle.of(pid).ifPresent(ProcessHandle::destroyForcibly);
      if (!waitPort(port, false, 30)) throw new IOException("停止进程 " + pid + " 超时");
    }
    Thread.sleep(500);
  }

  // ---- helpers

  private record ProcInfo(long pid, String exe, String cmd) {}

  private static Optional<ProcInfo> findProcess(String exeName) {
    Optional<ProcInfo> direct =
        ProcessHandle.allProcesses()
        .filter(
            h -> {
              ProcessHandle.Info i = h.info();
              String exe = i.command().orElse("");
              return !exe.isBlank()
                  && Paths.get(exe).getFileName().toString().equalsIgnoreCase(exeName);
            })
        .map(h -> new ProcInfo(h.pid(), h.info().command().get(), h.info().commandLine().orElse(h.info().command().get())))
        .findFirst();
    if (direct.isPresent()) {
      ProcInfo d = direct.get();
      if (d.cmd() != null && d.cmd().contains("--")) return direct;
      // Java 读不到命令行参数时，用 PowerShell 查询参数。
      Optional<ProcInfo> cim = findProcessViaCim(exeName);
      return cim.isPresent() ? cim : direct;
    }
    // Java 读不到其他进程时，用 PowerShell 查询。
    return findProcessViaCim(exeName);
  }

  private static Optional<ProcInfo> findProcessViaCim(String exeName) {
    if (!System.getProperty("os.name", "").toLowerCase(Locale.ROOT).contains("win")) return Optional.empty();
    try {
      String script =
          "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Process -Filter \"name='"
              + exeName
              + "'\" | ForEach-Object { [string]$_.ProcessId + [char]9 + [string]$_.ExecutablePath + [char]9 + [string]$_.CommandLine }";
      // -Command 经 ProcessBuilder 传参时双引号会被去掉，改用 -EncodedCommand。
      String encoded =
          java.util.Base64.getEncoder().encodeToString(script.getBytes(StandardCharsets.UTF_16LE));
      Process p =
          new ProcessBuilder("powershell", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded)
              .redirectErrorStream(true)
              .start();
      String out = new String(p.getInputStream().readAllBytes(), StandardCharsets.UTF_8);
      p.waitFor(20, TimeUnit.SECONDS);
      for (String line : out.split("\r?\n")) {
        String[] parts = line.split("\t", 3);
        if (parts.length < 3 || parts[1].isBlank() || parts[2].isBlank()) continue;
        return Optional.of(new ProcInfo(Long.parseLong(parts[0].trim()), parts[1].trim(), parts[2].trim()));
      }
    } catch (Exception e) {
      log.warn("query process {} failed: {}", exeName, e.toString());
    }
    return Optional.empty();
  }

  private static String arg(Pattern p, String cmd) {
    Matcher m = p.matcher(cmd);
    if (!m.find()) return null;
    return m.group(1) != null ? m.group(1) : m.group(2);
  }

  private static boolean isLocalHost(String host) {
    if (host == null) return false;
    String h = host.trim().toLowerCase(Locale.ROOT);
    return h.equals("127.0.0.1") || h.equals("localhost") || h.equals("::1");
  }

  private static boolean portOpen(int port) {
    try (java.net.Socket s = new java.net.Socket()) {
      s.connect(new java.net.InetSocketAddress("127.0.0.1", port), 500);
      return true;
    } catch (Exception e) {
      return false;
    }
  }

  private static boolean waitPort(int port, boolean open, int seconds) throws InterruptedException {
    long deadline = System.currentTimeMillis() + seconds * 1000L;
    while (System.currentTimeMillis() < deadline) {
      if (portOpen(port) == open) return true;
      Thread.sleep(500);
    }
    return portOpen(port) == open;
  }

  static void copyDirectory(Path from, Path to) throws IOException {
    Files.walkFileTree(
        from,
        new SimpleFileVisitor<Path>() {
          @Override
          public FileVisitResult preVisitDirectory(Path dir, BasicFileAttributes attrs)
              throws IOException {
            Files.createDirectories(to.resolve(from.relativize(dir).toString()));
            return FileVisitResult.CONTINUE;
          }

          @Override
          public FileVisitResult visitFile(Path f, BasicFileAttributes attrs) throws IOException {
            Path dst = to.resolve(from.relativize(f).toString());
            IOException last = null;
            for (int attempt = 0; attempt < 20; attempt++) {
              try {
                Files.copy(f, dst, StandardCopyOption.COPY_ATTRIBUTES, StandardCopyOption.REPLACE_EXISTING);
                last = null;
                break;
              } catch (IOException e) {
                last = e;
                try {
                  Thread.sleep(500);
                } catch (InterruptedException ie) {
                  Thread.currentThread().interrupt();
                  throw e;
                }
              }
            }
            if (last != null) {
              throw new IOException("复制 " + f + " 失败：" + last.getClass().getSimpleName() + " " + last.getMessage());
            }
            return FileVisitResult.CONTINUE;
          }
        });
  }

  private static void deleteDirectoryQuietly(Path dir) {
    if (dir == null || !Files.exists(dir)) return;
    try (var walk = Files.walk(dir)) {
      walk.sorted(java.util.Comparator.reverseOrder())
          .forEach(
              p -> {
                try {
                  Files.deleteIfExists(p);
                } catch (IOException ignored) {
                }
              });
    } catch (IOException ignored) {
    }
  }

  private static Path readPointer(Path pointer, Path fallback) {
    String t = readTextOrNull(pointer);
    if (t != null && !t.isBlank()) return Paths.get(t.trim()).toAbsolutePath().normalize();
    return fallback.toAbsolutePath().normalize();
  }

  private static String readTextOrNull(Path p) {
    try {
      if (!Files.isRegularFile(p)) return null;
      String s = Files.readString(p, StandardCharsets.UTF_8);
      return s.startsWith("\uFEFF") ? s.substring(1) : s;
    } catch (IOException e) {
      return null;
    }
  }

  private static void restorePointer(Path pointer, String old) throws IOException {
    if (old == null) Files.deleteIfExists(pointer);
    else Files.writeString(pointer, old, StandardCharsets.UTF_8);
  }
}
