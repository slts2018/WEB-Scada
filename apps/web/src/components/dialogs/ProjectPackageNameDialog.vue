<script setup lang="ts">
import { reactive, ref, watch } from 'vue'
import { suggestPackageFileName } from '@/shared/project/projectPackageName'

const props = defineProps<{
  modelValue: boolean
  title: string
  confirmLabel?: string
  hint?: string
  defaultName: string
  showFileName?: boolean
  defaultFileName?: string
}>()

const emit = defineEmits<{
  'update:modelValue': [boolean]
  confirm: [payload: { name: string; fileName?: string }]
}>()

const form = reactive({
  name: props.defaultName,
  fileName: props.defaultFileName || '',
})
const fileDirty = ref(false)

function syncFileNameFromProject(name: string) {
  if (!props.showFileName || fileDirty.value) return
  form.fileName = suggestPackageFileName(name)
}

watch(
  () => props.modelValue,
  (open) => {
    if (!open) return
    fileDirty.value = false
    form.name = props.defaultName
    form.fileName = props.defaultFileName || suggestPackageFileName(props.defaultName)
  },
)

watch(
  () => props.defaultName,
  (name) => {
    if (!props.modelValue) return
    form.name = name
    syncFileNameFromProject(name)
  },
)

watch(
  () => form.name,
  (name) => {
    syncFileNameFromProject(name)
  },
)

function close() {
  emit('update:modelValue', false)
}

function onFileInput() {
  fileDirty.value = true
}

function ok() {
  const name = form.name.trim()
  if (!name) return
  if (props.showFileName) {
    const fileName = suggestPackageFileName(form.fileName.trim() || name)
    emit('confirm', { name, fileName })
  } else {
    emit('confirm', { name })
  }
  close()
}
</script>

<template>
  <el-dialog
    :model-value="modelValue"
    :title="title"
    width="520px"
    align-center
    :close-on-click-modal="false"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div class="form">
      <label>
        <span>工程名：</span>
        <el-input v-model="form.name" maxlength="99" @keyup.enter="ok" />
      </label>
      <label v-if="showFileName">
        <span>文件名：</span>
        <el-input v-model="form.fileName" maxlength="120" @input="onFileInput" @keyup.enter="ok" />
      </label>
      <p v-if="hint" class="hint">{{ hint }}</p>
    </div>
    <template #footer>
      <el-button @click="close">取消</el-button>
      <el-button type="primary" :disabled="!form.name.trim()" @click="ok">
        {{ confirmLabel || '确定' }}
      </el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.form {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
label {
  display: grid;
  grid-template-columns: 64px 1fr;
  gap: 10px;
  align-items: center;
  font-size: 13px;
  color: var(--scada-muted);
}
.hint {
  margin: 0;
  font-size: 12px;
  color: var(--scada-muted);
  line-height: 1.5;
}
</style>
