package com.webscada.server.service;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Base64;
import java.util.Locale;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;

/**
 * 在运行后端的这台 Windows 电脑上弹出系统文件夹选择窗口，返回用户选中的完整路径。
 * 只负责选择，不创建、不移动、不修改任何目录。
 */
@Service
public class FolderPickerService {
  private static final Logger log = LoggerFactory.getLogger(FolderPickerService.class);
  private final AtomicBoolean busy = new AtomicBoolean(false);

  public record PickResult(boolean cancelled, String path) {}

  public static class PickerBusyException extends RuntimeException {}

  public static class PickerUnavailableException extends RuntimeException {
    public PickerUnavailableException(String message) {
      super(message);
    }
  }

  public PickResult pick(String initial, String title) {
    if (!System.getProperty("os.name", "").toLowerCase(Locale.ROOT).contains("win")) {
      throw new PickerUnavailableException("目录选择窗口只支持 Windows");
    }
    if (!busy.compareAndSet(false, true)) {
      throw new PickerBusyException();
    }
    try {
      return run(initial == null ? "" : initial.trim(), title == null || title.isBlank() ? "选择文件夹" : title.trim());
    } finally {
      busy.set(false);
    }
  }

  private PickResult run(String initial, String title) {
    String script =
        String.join(
            "\n",
            "$ErrorActionPreference = 'Stop'",
            "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
            "Add-Type -AssemblyName System.Windows.Forms",
            "Add-Type -AssemblyName System.Drawing",
            "[System.Windows.Forms.Application]::EnableVisualStyles()",
            "$initial = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:WEBSCADA_PICK_INITIAL))",
            "$title = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:WEBSCADA_PICK_TITLE))",
            "$owner = New-Object System.Windows.Forms.Form",
            "$owner.TopMost = $true",
            "$owner.ShowInTaskbar = $false",
            "$owner.StartPosition = 'CenterScreen'",
            "$owner.FormBorderStyle = 'None'",
            "$owner.Size = New-Object System.Drawing.Size(1, 1)",
            "$owner.Opacity = 0",
            "$owner.Show()",
            "$owner.Activate()",
            "$dlg = New-Object System.Windows.Forms.FolderBrowserDialog",
            "$dlg.Description = $title",
            "$dlg.ShowNewFolderButton = $true",
            "if ($initial -and (Test-Path -LiteralPath $initial -PathType Container)) { $dlg.SelectedPath = $initial }",
            "$r = $dlg.ShowDialog($owner)",
            "$owner.Close()",
            "if ($r -eq [System.Windows.Forms.DialogResult]::OK -and $dlg.SelectedPath) {",
            "  Write-Output ('OK' + [char]9 + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($dlg.SelectedPath)))",
            "} else {",
            "  Write-Output 'CANCEL'",
            "}");
    Path scriptFile = null;
    try {
      // 这台电脑上 powershell -EncodedCommand 会直接以 -1 退出且没有输出，改为写临时脚本再用 -File 执行。
      scriptFile = Files.createTempFile("webscada-pick-", ".ps1");
      byte[] bom = {(byte) 0xEF, (byte) 0xBB, (byte) 0xBF};
      byte[] body = script.getBytes(StandardCharsets.UTF_8);
      byte[] all = new byte[bom.length + body.length];
      System.arraycopy(bom, 0, all, 0, bom.length);
      System.arraycopy(body, 0, all, bom.length, body.length);
      Files.write(scriptFile, all);
      ProcessBuilder pb =
          new ProcessBuilder(
              "powershell.exe",
              "-NoProfile",
              "-STA",
              "-ExecutionPolicy",
              "Bypass",
              "-WindowStyle",
              "Hidden",
              "-File",
              scriptFile.toAbsolutePath().toString());
      pb.environment()
          .put("WEBSCADA_PICK_INITIAL", Base64.getEncoder().encodeToString(initial.getBytes(StandardCharsets.UTF_8)));
      pb.environment()
          .put("WEBSCADA_PICK_TITLE", Base64.getEncoder().encodeToString(title.getBytes(StandardCharsets.UTF_8)));
      Process p = pb.start();
      p.getOutputStream().close();
      // 用户可能停留在选择窗口上较久，最多等 30 分钟。
      boolean done = p.waitFor(30, TimeUnit.MINUTES);
      if (!done) {
        p.destroyForcibly();
        throw new PickerUnavailableException("目录选择窗口超时未关闭");
      }
      String out = new String(p.getInputStream().readAllBytes(), StandardCharsets.UTF_8);
      String err = new String(p.getErrorStream().readAllBytes(), StandardCharsets.UTF_8);
      for (String line : out.split("\r?\n")) {
        String t = line.trim();
        if (t.equals("CANCEL")) return new PickResult(true, null);
        if (t.startsWith("OK\t")) {
          String path = new String(Base64.getDecoder().decode(t.substring(3).trim()), StandardCharsets.UTF_8);
          return new PickResult(false, path);
        }
      }
      log.warn("folder picker exited {}: {} {}", p.exitValue(), out, err);
      throw new PickerUnavailableException("无法打开目录选择窗口");
    } catch (PickerUnavailableException e) {
      throw e;
    } catch (Exception e) {
      log.warn("folder picker failed: {}", e.toString());
      throw new PickerUnavailableException("无法打开目录选择窗口：" + e.getMessage());
    } finally {
      if (scriptFile != null) {
        try {
          Files.deleteIfExists(scriptFile);
        } catch (Exception ignored) {
        }
      }
    }
  }
}
