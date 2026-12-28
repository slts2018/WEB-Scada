package com.webscada.server.web;

import com.webscada.server.db.InfluxHolder;
import com.webscada.server.db.MysqlBootstrap;
import com.webscada.server.model.ApiError;
import com.webscada.server.service.DatabaseSettingsService;
import com.webscada.server.service.FolderPickerService;
import com.webscada.server.service.StorageAdminService;
import java.util.LinkedHashMap;
import java.util.Map;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class SettingsController {
  private final DatabaseSettingsService settings;
  private final MysqlBootstrap mysql;
  private final InfluxHolder influx;
  private final StorageAdminService storage;
  private final FolderPickerService folderPicker;

  public SettingsController(
      DatabaseSettingsService settings,
      MysqlBootstrap mysql,
      InfluxHolder influx,
      StorageAdminService storage,
      FolderPickerService folderPicker) {
    this.settings = settings;
    this.mysql = mysql;
    this.influx = influx;
    this.storage = storage;
    this.folderPicker = folderPicker;
  }

  /** 在后端所在电脑上弹出文件夹选择窗口。只返回选中的路径，不改动任何目录。 */
  @PostMapping("/api/settings/database/pick-folder")
  public ResponseEntity<?> pickFolder(@RequestBody(required = false) Map<String, Object> body) {
    String initial = body != null && body.get("initial") instanceof String v ? v : "";
    String title = body != null && body.get("title") instanceof String v ? v : "";
    try {
      FolderPickerService.PickResult r = folderPicker.pick(initial, title);
      Map<String, Object> out = new LinkedHashMap<>();
      out.put("cancelled", r.cancelled());
      out.put("path", r.path());
      return ResponseEntity.ok(out);
    } catch (FolderPickerService.PickerBusyException e) {
      return ResponseEntity.status(409).body(ApiError.of("目录选择窗口已经打开，请先完成或取消"));
    } catch (FolderPickerService.PickerUnavailableException e) {
      return ResponseEntity.status(500).body(ApiError.of(e.getMessage()));
    }
  }

  @GetMapping("/api/settings/database")
  public Map<String, Object> get() {
    Map<String, Object> out = new LinkedHashMap<>();
    out.put("settings", settings.publicSettings());
    out.put("status", settings.status());
    out.put("storagePaths", storage.currentPaths());
    out.put("lastCleanup", storage.lastCleanup());
    return out;
  }

  @PutMapping("/api/settings/database")
  public ResponseEntity<?> put(@RequestBody Map<String, Object> body) throws Exception {
    if (body == null
        || (!body.containsKey("mysql")
            && !body.containsKey("influx")
            && !body.containsKey("retention")
            && !body.containsKey("storagePaths"))) {
      return ResponseEntity.badRequest().body(ApiError.of("invalid_settings_body"));
    }
    String retentionError = DatabaseSettingsService.validateRetention(body);
    if (retentionError != null) {
      return ResponseEntity.badRequest().body(ApiError.of(retentionError));
    }
    settings.applyUpdate(body);
    Map<String, Object> pathResults = Map.of();
    if (body.get("storagePaths") instanceof Map<?, ?> sp) {
      @SuppressWarnings("unchecked")
      Map<String, Object> req = (Map<String, Object>) sp;
      pathResults = storage.applyPathChanges(req);
    }
    settings.savePersisted();
    boolean mysqlOk = settings.reinitMysql();
    boolean influxOk = settings.reinitInflux();
    settings.reloadRuntime();
    Map<String, Object> out = new LinkedHashMap<>();
    out.put("ok", true);
    out.put("mysqlOk", mysqlOk);
    out.put("influxOk", influxOk);
    out.put("settings", settings.publicSettings());
    out.put("status", settings.status());
    out.put("pathResults", pathResults);
    out.put("storagePaths", storage.currentPaths());
    if (body.containsKey("retention")) {
      out.put("cleanup", storage.cleanupNow());
    }
    return ResponseEntity.ok(out);
  }

  @PostMapping("/api/settings/database/test")
  @SuppressWarnings("unchecked")
  public Map<String, Object> test(@RequestBody(required = false) Map<String, Object> body) {
    Map<String, Object> mysqlOpts =
        body != null && body.get("mysql") instanceof Map<?, ?> m
            ? (Map<String, Object>) m
            : null;
    Map<String, Object> influxOpts =
        body != null && body.get("influx") instanceof Map<?, ?> m
            ? (Map<String, Object>) m
            : null;
    return Map.of("mysql", mysql.test(mysqlOpts), "influx", influx.test(influxOpts));
  }
}
