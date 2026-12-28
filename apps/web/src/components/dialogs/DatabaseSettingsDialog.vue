<script setup lang="ts">
import { reactive, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import {
  apiGetDatabaseSettings,
  apiSaveDatabaseSettings,
  apiTestDatabaseSettings,
  type DbStatusSnapshot,
} from '@/shared/api/client'

const props = defineProps<{
  modelValue: boolean
}>()

const emit = defineEmits<{
  'update:modelValue': [boolean]
}>()

const loading = ref(false)
const saving = ref(false)
const testing = ref(false)
const status = ref<DbStatusSnapshot | null>(null)

const form = reactive({
  mysql: {
    host: '127.0.0.1',
    port: 3306,
    user: 'root',
    password: '',
    database: 'web_scada',
    fallbackToFile: true,
  },
  retention: {
    historyDays: 30,
    alarmDays: 30,
    logDays: 30,
  },
  influx: {
    url: 'http://127.0.0.1:8086',
    token: '',
    org: 'web-scada',
    bucket: 'tags',
    measurement: 'tag_value',
    required: false,
  },
})

const paths = reactive({
  history: '',
  mysql: '',
  logs: '',
})

const loadedPaths = reactive({
  history: '',
  mysql: '',
  logs: '',
})

const pathManaged = reactive({
  history: true,
  mysql: true,
  logs: true,
})

const hints = reactive({
  mysqlPassword: '',
  influxToken: '',
})

async function load() {
  loading.value = true
  try {
    const res = await apiGetDatabaseSettings()
    status.value = res.status
    form.mysql.host = res.settings.mysql.host
    form.mysql.port = res.settings.mysql.port
    form.mysql.user = res.settings.mysql.user
    form.mysql.database = res.settings.mysql.database
    form.mysql.fallbackToFile = res.settings.mysql.fallbackToFile
    form.mysql.password = ''
    form.influx.url = res.settings.influx.url
    form.influx.org = res.settings.influx.org
    form.influx.bucket = res.settings.influx.bucket
    form.influx.measurement = res.settings.influx.measurement
    form.influx.required = res.settings.influx.required
    form.influx.token = ''
    hints.mysqlPassword = res.settings.mysql.passwordSet
      ? `已配置（${res.settings.mysql.passwordMasked}），留空则不修改`
      : '尚未配置'
    form.retention.historyDays = res.settings.retention?.historyDays ?? 30
    form.retention.alarmDays = res.settings.retention?.alarmDays ?? 30
    form.retention.logDays = res.settings.retention?.logDays ?? 30
    for (const key of ['history', 'mysql', 'logs'] as const) {
      const info = res.storagePaths?.[key]
      paths[key] = info?.path ?? ''
      loadedPaths[key] = paths[key]
      pathManaged[key] = info ? info.managed : false
    }
    hints.influxToken = res.settings.influx.tokenSet
      ? `已配置（${res.settings.influx.tokenMasked}），留空则不修改`
      : '尚未配置'
  } catch {
    ElMessage.error('无法读取数据库配置，请确认后端已启动')
  } finally {
    loading.value = false
  }
}

watch(
  () => props.modelValue,
  (open) => {
    if (open) void load()
  },
)

function close() {
  emit('update:modelValue', false)
}

function payload() {
  return {
    mysql: {
      host: form.mysql.host.trim(),
      port: Number(form.mysql.port) || 3306,
      user: form.mysql.user.trim(),
      database: form.mysql.database.trim(),
      fallbackToFile: form.mysql.fallbackToFile,
      ...(form.mysql.password ? { password: form.mysql.password } : {}),
    },
    influx: {
      url: form.influx.url.trim(),
      org: form.influx.org.trim(),
      bucket: form.influx.bucket.trim(),
      measurement: form.influx.measurement.trim(),
      required: form.influx.required,
      ...(form.influx.token ? { token: form.influx.token } : {}),
    },
    retention: {
      historyDays: Number(form.retention.historyDays),
      alarmDays: Number(form.retention.alarmDays),
      logDays: Number(form.retention.logDays),
    },
    storagePaths: changedPaths(),
  }
}

function changedPaths() {
  const out: Partial<Record<'history' | 'mysql' | 'logs', string>> = {}
  for (const key of ['history', 'mysql', 'logs'] as const) {
    const next = paths[key].trim()
    if (next && next !== loadedPaths[key]) out[key] = next
  }
  return out
}

function validDays(v: unknown) {
  const n = Number(v)
  return Number.isInteger(n) && n >= 1 && n <= 36500
}

const PATH_LABELS = { history: '历史数据存储路径', mysql: 'MySQL 数据存储路径', logs: '日志存储路径' } as const

async function onTest() {
  testing.value = true
  try {
    const res = await apiTestDatabaseSettings(payload())
    if (res.mysql.ok) ElMessage.success('MySQL 连接成功')
    else ElMessage.error(`MySQL 失败：${res.mysql.error || 'unknown'}`)
    if (res.influx.ok) ElMessage.success('InfluxDB 连接成功')
    else ElMessage.warning(`InfluxDB 失败：${res.influx.error || 'unknown'}`)
  } catch {
    ElMessage.error('测试请求失败')
  } finally {
    testing.value = false
  }
}

async function onSave() {
  for (const v of [form.retention.historyDays, form.retention.alarmDays, form.retention.logDays]) {
    if (!validDays(v)) {
      ElMessage.error('保存时间必须是 1 到 36500 之间的整数天')
      return
    }
  }
  saving.value = true
  try {
    const res = await apiSaveDatabaseSettings(payload())
    for (const key of ['logs', 'mysql', 'history'] as const) {
      const r = res.pathResults?.[key]
      if (!r) continue
      if (r.ok && r.changed) ElMessage.success(PATH_LABELS[key] + '已改为 ' + r.to)
      else if (!r.ok) ElMessage.error(PATH_LABELS[key] + '修改失败：' + (r.error || '未知原因'))
    }
    status.value = res.status
    if (res.mysqlOk) ElMessage.success('已保存并重连 MySQL')
    else ElMessage.warning(`MySQL 未就绪：${res.status.mysql.error || 'unknown'}`)
    if (res.influxOk) ElMessage.success('已保存并重连 InfluxDB')
    else ElMessage.warning(`InfluxDB 未就绪：${res.status.influx.error || '未配置'}`)
    await load()
  } catch {
    ElMessage.error('保存失败')
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <el-dialog
    :model-value="modelValue"
    title="数据库配置"
    width="720px"
    align-center
    :close-on-click-modal="false"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div v-loading="loading" class="body">
      <div class="status-row">
        <el-tag :type="status?.mysql.ready ? 'success' : 'danger'" size="small">
          MySQL {{ status?.mysql.ready ? '已连接' : '未连接' }}
        </el-tag>
        <el-tag :type="status?.influx.ready ? 'success' : 'warning'" size="small">
          InfluxDB {{ status?.influx.ready ? '已连接' : '未连接' }}
        </el-tag>
        <el-tag size="small" type="info">存储：{{ status?.storage || '-' }}</el-tag>
      </div>

      <el-divider content-position="left">MySQL（配置库）</el-divider>
      <div class="grid">
        <label>
          <span>主机</span>
          <el-input v-model="form.mysql.host" />
        </label>
        <label>
          <span>端口</span>
          <el-input-number v-model="form.mysql.port" :min="1" :max="65535" controls-position="right" />
        </label>
        <label>
          <span>用户</span>
          <el-input v-model="form.mysql.user" />
        </label>
        <label>
          <span>密码</span>
          <el-input
            v-model="form.mysql.password"
            type="password"
            show-password
            :placeholder="hints.mysqlPassword"
          />
        </label>
        <label class="wide">
          <span>数据库</span>
          <el-input v-model="form.mysql.database" />
        </label>
        <label class="wide check">
          <el-checkbox v-model="form.mysql.fallbackToFile">MySQL 不可用时回退本地文件</el-checkbox>
        </label>
      </div>

      <el-divider content-position="left">InfluxDB（时序数据）</el-divider>
      <div class="grid">
        <label class="wide">
          <span>URL</span>
          <el-input v-model="form.influx.url" placeholder="http://127.0.0.1:8086" />
        </label>
        <label class="wide">
          <span>Token</span>
          <el-input
            v-model="form.influx.token"
            type="password"
            show-password
            :placeholder="hints.influxToken"
          />
        </label>
        <label>
          <span>Org</span>
          <el-input v-model="form.influx.org" />
        </label>
        <label>
          <span>Bucket</span>
          <el-input v-model="form.influx.bucket" />
        </label>
        <label>
          <span>Measurement</span>
          <el-input v-model="form.influx.measurement" />
        </label>
        <label class="check">
          <el-checkbox v-model="form.influx.required">启动时强制要求 Influx</el-checkbox>
        </label>
      </div>
      <el-divider content-position="left">数据保存时间</el-divider>
      <div class="grid three">
        <label>
          <span>历史数据保存时间（天）</span>
          <el-input-number
            v-model="form.retention.historyDays"
            :min="1"
            :max="36500"
            :step="1"
            :precision="0"
            controls-position="right"
          />
        </label>
        <label>
          <span>报警保存时间（天）</span>
          <el-input-number
            v-model="form.retention.alarmDays"
            :min="1"
            :max="36500"
            :step="1"
            :precision="0"
            controls-position="right"
          />
        </label>
        <label>
          <span>日志保存时间（天）</span>
          <el-input-number
            v-model="form.retention.logDays"
            :min="1"
            :max="36500"
            :step="1"
            :precision="0"
            controls-position="right"
          />
        </label>
      </div>
      <p class="note">默认各保存 30 天。超过保存时间的历史点、报警事件和应用日志会被删除，每小时检查一次。</p>

      <el-divider content-position="left">存储路径</el-divider>
      <div class="grid">
        <label class="wide">
          <span>历史数据存储路径</span>
          <el-input v-model="paths.history" :disabled="!pathManaged.history" placeholder="当前历史数据目录" />
        </label>
        <label class="wide">
          <span>MySQL 数据存储路径</span>
          <el-input v-model="paths.mysql" :disabled="!pathManaged.mysql" placeholder="当前 MySQL 数据目录" />
        </label>
        <label class="wide">
          <span>日志存储路径</span>
          <el-input v-model="paths.logs" placeholder="当前日志目录" />
        </label>
      </div>
      <p class="note">
        显示的是当前实际使用的目录。修改后保存，会把该目录里已有的数据迁到新目录，再让对应服务改用新目录；迁移失败则继续使用原目录并提示原因。
        修改 MySQL 数据存储路径会一起搬走其中的报警事件、工程、变量、设备和发布数据。迁移期间 MySQL 或 InfluxDB 会短暂停止。
      </p>
    </div>

    <template #footer>
      <el-button @click="close">取消</el-button>
      <el-button :loading="testing" @click="onTest">测试连接</el-button>
      <el-button type="primary" :loading="saving" @click="onSave">保存并重连</el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.body {
  min-height: 240px
}

.status-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 4px;
}

.grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px 16px;
}

.grid.three {
  grid-template-columns: 1fr 1fr 1fr;
}

.note {
  margin: 8px 0 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--scada-muted);
}

label {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 12px;
  color: var(--scada-muted);
}

label.wide {
  grid-column: 1 / -1;
}

label.check {
  justify-content: end;
}

:deep(.el-input-number) {
  width: 100%;
}
</style>
