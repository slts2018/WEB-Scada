package com.webscada.server.device.modbus;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.webscada.server.comm.driver.modbus.FakeModbusServer;
import com.webscada.server.config.ScadaProperties;
import com.webscada.server.model.DeviceMeta;
import com.webscada.server.model.TagMeta;
import java.util.List;
import org.junit.jupiter.api.Test;

class ModbusMergedReadQualityTest {

  @Test
  void successStillUsesOneMergedRead() throws Exception {
    try (FakeModbusServer server = new FakeModbusServer()) {
      ModbusTagIo io = newIo(400);
      DeviceMeta dev = device(server.port());
      List<TagMeta> due = List.of(floatTag("a", "holding:0"), floatTag("b", "holding:2"));

      ModbusTagIo.BatchRead batch = io.readBatch(dev, due);

      assertEquals("Good", quality(due, batch, "a"));
      assertEquals("Good", quality(due, batch, "b"));
      assertEquals(List.of(call(3, 0, 4)), reads(server));
    }
  }

  @Test
  void answeredMergedFailureSplitsAndSeparatesGoodFromBad() throws Exception {
    try (FakeModbusServer server = new FakeModbusServer()) {
      server.addBadReadRange(0, 2);
      ModbusTagIo io = newIo(400);
      DeviceMeta dev = device(server.port());
      List<TagMeta> due = List.of(floatTag("a", "holding:0"), floatTag("b", "holding:2"));

      ModbusTagIo.BatchRead batch = io.readBatch(dev, due);

      assertEquals("Bad", quality(due, batch, "a"));
      assertEquals("Good", quality(due, batch, "b"));
      assertEquals(List.of(call(3, 0, 4), call(3, 0, 2), call(3, 2, 2)), reads(server));
    }
  }

  @Test
  void rememberedBadPointIsReadAloneAndHealthyNeighborsStayMerged() throws Exception {
    try (FakeModbusServer server = new FakeModbusServer()) {
      server.addBadReadRange(0, 2);
      ModbusTagIo io = newIo(400);
      DeviceMeta dev = device(server.port());
      List<TagMeta> due =
          List.of(floatTag("a", "holding:0"), floatTag("b", "holding:2"), floatTag("c", "holding:4"));

      ModbusTagIo.BatchRead first = io.readBatch(dev, due);
      assertEquals("Bad", quality(due, first, "a"));
      assertEquals("Good", quality(due, first, "b"));
      assertEquals("Good", quality(due, first, "c"));

      server.clearCalls();
      ModbusTagIo.BatchRead second = io.readBatch(dev, due);
      assertEquals("Bad", quality(due, second, "a"));
      assertEquals("Good", quality(due, second, "b"));
      assertEquals("Good", quality(due, second, "c"));
      assertEquals(List.of(call(3, 0, 2), call(3, 2, 4)), reads(server));
    }
  }

  @Test
  void recoveredBadPointClearsMemoryAndMergesAgain() throws Exception {
    try (FakeModbusServer server = new FakeModbusServer()) {
      server.addBadReadRange(0, 2);
      ModbusTagIo io = newIo(400);
      DeviceMeta dev = device(server.port());
      List<TagMeta> due =
          List.of(floatTag("a", "holding:0"), floatTag("b", "holding:2"), floatTag("c", "holding:4"));

      io.readBatch(dev, due);

      server.clearBadReadRanges();
      server.clearCalls();
      ModbusTagIo.BatchRead recovered = io.readBatch(dev, due);
      assertEquals("Good", quality(due, recovered, "a"));
      assertEquals("Good", quality(due, recovered, "b"));
      assertEquals("Good", quality(due, recovered, "c"));
      assertEquals(List.of(call(3, 0, 2), call(3, 2, 4)), reads(server));

      server.clearCalls();
      ModbusTagIo.BatchRead mergedAgain = io.readBatch(dev, due);
      assertEquals("Good", quality(due, mergedAgain, "a"));
      assertEquals("Good", quality(due, mergedAgain, "b"));
      assertEquals("Good", quality(due, mergedAgain, "c"));
      assertEquals(List.of(call(3, 0, 6)), reads(server));
    }
  }

  @Test
  void timeoutDoesNotSplitMergedGroup() throws Exception {
    try (FakeModbusServer server = new FakeModbusServer()) {
      server.setMode(FakeModbusServer.Mode.SILENT);
      ModbusTagIo io = newIo(250);
      DeviceMeta dev = device(server.port());
      List<TagMeta> due = List.of(floatTag("a", "holding:0"), floatTag("b", "holding:2"));

      long t0 = System.nanoTime();
      ModbusTagIo.BatchRead batch = io.readBatch(dev, due);
      long ms = (System.nanoTime() - t0) / 1_000_000L;

      assertEquals("Bad", quality(due, batch, "a"));
      assertEquals("Bad", quality(due, batch, "b"));
      assertEquals(List.of(call(3, 0, 4)), reads(server));
      assertTrue(ms < 1500, "timeout path should not multiply waits, elapsedMs=" + ms);
    }
  }

  @Test
  void disconnectDoesNotSplitAndSkipsLaterGroups() throws Exception {
    try (FakeModbusServer server = new FakeModbusServer()) {
      server.setMode(FakeModbusServer.Mode.DROP);
      ModbusTagIo io = newIo(400);
      DeviceMeta dev = device(server.port());
      List<TagMeta> due =
          List.of(
              floatTag("coil", "coil:0"),
              floatTag("a", "holding:0"),
              floatTag("b", "holding:2"));

      ModbusTagIo.BatchRead batch = io.readBatch(dev, due);

      assertEquals("Bad", quality(due, batch, "coil"));
      assertEquals("Bad", quality(due, batch, "a"));
      assertEquals("Bad", quality(due, batch, "b"));
      List<FakeModbusServer.Call> calls = reads(server);
      assertEquals(1, calls.size(), "disconnect should not split or wait for later groups: " + calls);
    }
  }

  @Test
  void connectFailureDoesNotSplitAndSkipsLaterGroups() throws Exception {
    java.net.ServerSocket probe = new java.net.ServerSocket();
    probe.bind(new java.net.InetSocketAddress("127.0.0.1", 0));
    int port = probe.getLocalPort();
    probe.close();

    ModbusTagIo io = newIo(300);
    DeviceMeta dev = device(port);
    List<TagMeta> due =
        List.of(
            floatTag("a", "holding:0"),
            floatTag("b", "holding:2"),
            floatTag("coil", "coil:0"));

    ModbusTagIo.BatchRead batch = io.readBatch(dev, due);

    assertEquals("Bad", quality(due, batch, "a"));
    assertEquals("Bad", quality(due, batch, "b"));
    assertEquals("Bad", quality(due, batch, "coil"));
  }

  @Test
  void lengthMismatchAnswerSplitsMergedGroup() throws Exception {
    try (FakeModbusServer server = new FakeModbusServer()) {
      server.setMode(FakeModbusServer.Mode.BAD_LENGTH);
      ModbusTagIo io = newIo(400);
      DeviceMeta dev = device(server.port());
      List<TagMeta> due = List.of(floatTag("a", "holding:0"), floatTag("b", "holding:2"));

      ModbusTagIo.BatchRead batch = io.readBatch(dev, due);

      assertEquals("Bad", quality(due, batch, "a"));
      assertEquals("Bad", quality(due, batch, "b"));
      // 合并读 length mismatch 属于对端已应答，多点组会拆开再各读一次
      assertEquals(List.of(call(3, 0, 4), call(3, 0, 2), call(3, 2, 2)), reads(server));
    }
  }

  @Test
  void singlePointAnswerFailureDoesNotSplit() throws Exception {
    try (FakeModbusServer server = new FakeModbusServer()) {
      server.addBadReadRange(0, 2);
      ModbusTagIo io = newIo(400);
      DeviceMeta dev = device(server.port());
      List<TagMeta> due = List.of(floatTag("a", "holding:0"));

      ModbusTagIo.BatchRead batch = io.readBatch(dev, due);

      assertEquals("Bad", quality(due, batch, "a"));
      assertEquals(List.of(call(3, 0, 2)), reads(server));
    }
  }

  private static ModbusTagIo newIo(int responseTimeoutMs) {
    ScadaProperties props = new ScadaProperties();
    props.getModbus().setResponseTimeoutMs(responseTimeoutMs);
    props.getModbus().setConnectTimeoutMs(300);
    return new ModbusTagIo(null, null, props);
  }

  private static DeviceMeta device(int port) {
    return new DeviceMeta("dev-t88", "t88", "modbus_tcp", "127.0.0.1:" + port, true, "");
  }

  private static TagMeta floatTag(String id, String address) {
    return new TagMeta(
        id,
        id,
        "",
        "dev-t88",
        address,
        "float",
        "",
        null,
        false,
        "",
        null,
        null,
        null,
        null,
        null,
        null,
        null);
  }

  private static String quality(List<TagMeta> due, ModbusTagIo.BatchRead batch, String tagId) {
    for (int i = 0; i < due.size(); i++) {
      if (tagId.equals(due.get(i).tagId())) {
        return batch.values().get(i).quality();
      }
    }
    throw new AssertionError("tag not in due: " + tagId);
  }

  private static FakeModbusServer.Call call(int fc, int address, int count) {
    return new FakeModbusServer.Call(fc, address, count);
  }

  private static List<FakeModbusServer.Call> reads(FakeModbusServer server) {
    return server.calls();
  }
}
