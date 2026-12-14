package com.webscada.server.device.opcua;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.webscada.server.comm.driver.opcua.OpcUaTestServer;
import com.webscada.server.config.ScadaProperties;
import com.webscada.server.model.DeviceMeta;
import com.webscada.server.model.TagMeta;
import com.webscada.server.model.TagValue;
import com.webscada.server.service.TagRuntimeService;
import java.util.List;
import java.util.concurrent.TimeUnit;
import java.util.function.BooleanSupplier;
import org.junit.jupiter.api.Test;

/** 正式采集路径：变量管理设备和 NodeId → OpcUaTagIo → 运行时值/写值/断线重连。 */
class OpcUaFormalAcquisitionTest {
  @Test
  void pollsWritesAndReconnectsUsingVariableManagerDevices() throws Exception {
    try (OpcUaTestServer server = new OpcUaTestServer()) {
      int ns = server.namespaceIndex();
      DeviceMeta device =
          new DeviceMeta(
              "opc.demo", "OPC Demo", "opcua", server.endpointUrl(), true, "formal acquisition");
      OpcUaTagIo io = newIo();
      TagRuntimeService runtime = TagRuntimeService.memory();
      TagMeta temp = tag("opc.temp", "opc.demo", "ns=" + ns + ";s=temp", "double", true);
      TagMeta flow = tag("opc.flow", "opc.demo", "ns=" + ns + ";s=flow", "double", true);
      List<OpcUaTagIo.ReadOkTagged> first = io.readAll(device, List.of(temp, flow));
      assertEquals(2, first.size());
      assertEquals("Good", first.get(0).quality());
      assertEquals(1.25d, ((Number) first.get(0).value()).doubleValue(), 0.0001);
      for (OpcUaTagIo.ReadOkTagged row : first) {
        runtime.setTagValue(row.meta().tagId(), row.value(), row.quality());
      }
      assertEquals(1.25d, ((Number) runtime.getTagValue("opc.temp").value()).doubleValue(), 0.0001);

      io.write(device, temp, 7.5d);
      List<OpcUaTagIo.ReadOkTagged> afterWrite = io.readAll(device, List.of(temp));
      assertEquals(7.5d, ((Number) afterWrite.get(0).value()).doubleValue(), 0.0001);
      TagValue mirrored = runtime.setTagValue(temp.tagId(), 7.5d, "Good");
      assertEquals(7.5d, ((Number) mirrored.value()).doubleValue(), 0.0001);

      server.stop();
      boolean failed = false;
      try {
        io.readAll(device, List.of(temp, flow));
      } catch (Exception e) {
        failed = true;
        io.invalidateOnError(device.deviceId(), e);
      }
      assertTrue(failed, "read should fail while server is down");

      server.start();
      until(
          () -> {
            try {
              List<OpcUaTagIo.ReadOkTagged> rows = io.readAll(device, List.of(temp));
              return !rows.isEmpty() && "Good".equals(rows.get(0).quality());
            } catch (Exception e) {
              io.invalidateOnError(device.deviceId(), e);
              return false;
            }
          });
      List<OpcUaTagIo.ReadOkTagged> recovered = io.readAll(device, List.of(temp));
      assertEquals("Good", recovered.get(0).quality());
      assertEquals(7.5d, ((Number) recovered.get(0).value()).doubleValue(), 0.0001);

      io.write(device, temp, 3.25d);
      assertEquals(3.25d, ((Number) io.readAll(device, List.of(temp)).get(0).value()).doubleValue(), 0.0001);
    }
  }

  private static OpcUaTagIo newIo() {
    ScadaProperties props = new ScadaProperties();
    props.getOpcua().setEnabled(true);
    props.getOpcua().setConnectTimeoutMs(3000);
    props.getOpcua().setResponseTimeoutMs(3000);
    return new OpcUaTagIo(null, props);
  }

  private static TagMeta tag(
      String id, String deviceId, String address, String type, boolean writable) {
    return new TagMeta(
        id, id, "opc", deviceId, address, type, null, null, writable, null, null, null, null, 100, null, null, null);
  }

  private static void until(BooleanSupplier cond) throws InterruptedException {
    long end = System.nanoTime() + TimeUnit.SECONDS.toNanos(15);
    while (!cond.getAsBoolean()) {
      if (System.nanoTime() > end) throw new AssertionError("timeout waiting for opcua recover");
      Thread.sleep(200);
    }
  }
}
