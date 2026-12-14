package com.webscada.server.device.opcua;

import java.net.URI;
import java.util.Locale;

/** 变量管理里 OPC UA 设备的 channel：完整 Endpoint，如 opc.tcp://host:4840。 */
public record OpcUaChannel(String endpointUrl, String host, int port) {
  public static OpcUaChannel parse(String channel) {
    if (channel == null || channel.isBlank()) return null;
    String s = channel.trim();
    try {
      if (s.toLowerCase(Locale.ROOT).startsWith("opc.tcp://") || s.contains("://")) {
        URI uri = URI.create(s);
        String host = uri.getHost();
        int port = uri.getPort() > 0 ? uri.getPort() : 4840;
        if (host == null || host.isBlank()) return null;
        String url = s;
        if (!s.toLowerCase(Locale.ROOT).startsWith("opc.tcp://")) {
          url = "opc.tcp://" + host + ":" + port;
        }
        return new OpcUaChannel(url, host, port);
      }
      int colon = s.lastIndexOf(':');
      if (colon <= 0) return null;
      String host = s.substring(0, colon).trim();
      int port = Integer.parseInt(s.substring(colon + 1).trim());
      if (host.isBlank() || port <= 0) return null;
      return new OpcUaChannel("opc.tcp://" + host + ":" + port, host, port);
    } catch (Exception e) {
      return null;
    }
  }
}
