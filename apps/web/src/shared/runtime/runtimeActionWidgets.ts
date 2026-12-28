/** 画面上的「回放」「日志」按钮控件：点击后执行的固定动作，不依赖图元事件。 */
export const RUNTIME_PLAYBACK_TOGGLE_EVENT = 'web-scada:playback-toggle'

export function isRuntimeActionWidget(type: string | undefined): boolean {
  return type === 'playback' || type === 'log'
}

export function runRuntimeActionWidget(type: string): void {
  if (type === 'playback') {
    window.dispatchEvent(new CustomEvent(RUNTIME_PLAYBACK_TOGGLE_EVENT))
    return
  }
  if (type === 'log') {
    window.open('/logs', 'scada-logs')
  }
}

