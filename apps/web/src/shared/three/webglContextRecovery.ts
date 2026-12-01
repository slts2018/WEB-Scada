/**
 * 运行/设计共用：浏览器把后台页的 WebGL 上下文丢掉后，自动把 3D 画面恢复回来。
 * Three.WebGLRenderer 会 preventDefault 并在 restored 时重建内部状态，但不会重做
 * 环境贴图 / 阴影贴图，也不会唤醒本项目的按需 RAF。
 */
import type { WebGLRenderer } from 'three'

export type WebglContextRecovery = {
  dispose: () => void
  /** 页面再次可见时：唤醒渲染，或在上下文仍丢失时等待 restored / 超时提示 */
  handleBecameVisible: () => void
}

export type WebglContextRecoveryOptions = {
  renderer: WebGLRenderer
  container: HTMLElement
  isDisposed: () => boolean
  invalidate: () => void
  /** Three 已完成内部 restored 之后调用：重建 PMREM、标记贴图、重设尺寸 */
  afterRestored: () => void
  /** 回到前台后若上下文一直没恢复，等待多久再提示。默认 5000ms */
  restoreWaitMs?: number
}

export function isWebGlContextLost(renderer: WebGLRenderer): boolean {
  try {
    const gl = renderer.getContext()
    return !gl || gl.isContextLost()
  } catch {
    return true
  }
}

function ensureOverlay(container: HTMLElement): HTMLElement {
  const existing = container.querySelector('.scada-webgl-restore-failed') as HTMLElement | null
  if (existing) return existing
  const el = document.createElement('div')
  el.className = 'scada-webgl-restore-failed'
  el.setAttribute('role', 'alert')
  el.style.cssText = [
    'display:none',
    'position:absolute',
    'inset:0',
    'z-index:6',
    'box-sizing:border-box',
    'padding:24px',
    'background:rgba(8,10,16,0.78)',
    'color:#e8edf7',
    'font:14px/1.55 "Segoe UI","PingFang SC","Microsoft YaHei",sans-serif',
    'display:none',
    'align-items:center',
    'justify-content:center',
    'text-align:center',
    'pointer-events:auto',
  ].join(';')
  const text = document.createElement('div')
  text.className = 'scada-webgl-restore-failed__text'
  text.style.maxWidth = '28em'
  text.textContent =
    '3D 画面已中断，无法自动恢复。请重新进入本页；若有未保存修改，请先保存再刷新。'
  el.appendChild(text)
  container.appendChild(el)
  return el
}

export function installWebglContextRecovery(
  opts: WebglContextRecoveryOptions,
): WebglContextRecovery {
  const canvas = opts.renderer.domElement
  const waitMs = opts.restoreWaitMs ?? 5000
  let watchdog: ReturnType<typeof setTimeout> | null = null
  let overlay: HTMLElement | null = null

  const clearWatchdog = () => {
    if (watchdog != null) {
      clearTimeout(watchdog)
      watchdog = null
    }
  }

  const hideOverlay = () => {
    if (overlay) overlay.style.display = 'none'
  }

  const showOverlay = () => {
    if (opts.isDisposed()) return
    overlay = ensureOverlay(opts.container)
    overlay.style.display = 'flex'
  }

  const startWatchdog = () => {
    clearWatchdog()
    watchdog = setTimeout(() => {
      watchdog = null
      if (opts.isDisposed()) return
      if (isWebGlContextLost(opts.renderer)) showOverlay()
    }, waitMs)
  }

  const onLost = () => {
    if (opts.isDisposed()) return
    hideOverlay()
  }

  const onRestored = () => {
    if (opts.isDisposed()) return
    clearWatchdog()
    try {
      opts.afterRestored()
      hideOverlay()
      opts.invalidate()
    } catch (err) {
      console.error('[webglContextRecovery] afterRestored failed', err)
      showOverlay()
    }
  }

  const handleBecameVisible = () => {
    if (opts.isDisposed()) return
    if (isWebGlContextLost(opts.renderer)) {
      startWatchdog()
      return
    }
    hideOverlay()
    opts.invalidate()
  }

  canvas.addEventListener('webglcontextlost', onLost)
  canvas.addEventListener('webglcontextrestored', onRestored)

  const onVisibilityChange = () => {
    if (!document.hidden) handleBecameVisible()
  }
  const onPageShow = () => handleBecameVisible()

  document.addEventListener('visibilitychange', onVisibilityChange)
  window.addEventListener('pageshow', onPageShow)

  return {
    handleBecameVisible,
    dispose: () => {
      clearWatchdog()
      canvas.removeEventListener('webglcontextlost', onLost)
      canvas.removeEventListener('webglcontextrestored', onRestored)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('pageshow', onPageShow)
      overlay?.remove()
      overlay = null
    },
  }
}