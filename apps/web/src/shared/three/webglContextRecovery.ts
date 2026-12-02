/**
 * 运行/设计共用：浏览器把后台页的 WebGL 上下文丢掉后，自动把 3D 画面恢复回来。
 * Three.WebGLRenderer 会 preventDefault 并在 restored 时重建内部状态，但不会重做
 * 环境贴图 / 阴影贴图，也不会唤醒本项目的按需 RAF。
 *
 * 恢复工作必须让出主线程：长时间后台后再打开时，visibilitychange、pageshow、
 * webglcontextrestored 可能连着触发，若同步重建 PMREM / 遍历大场景 / 编译着色器，
 * 会卡到浏览器弹出「此页面没有响应」。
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
  afterRestored: () => void | Promise<void>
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

/** 把控制权交还浏览器，避免一次同步任务过长触发「页面没有响应」 */
export function yieldToMain(ms = 0): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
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
  let restoreQueued = false
  let becameVisibleQueued = false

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

  const runAfterRestored = () => {
    if (restoreQueued) return
    restoreQueued = true
    clearWatchdog()
    // 先结束事件回调，再在下一轮任务里做重活，让页面保持可响应
    void yieldToMain(0).then(async () => {
      if (opts.isDisposed()) {
        restoreQueued = false
        return
      }
      try {
        await opts.afterRestored()
        if (opts.isDisposed()) return
        hideOverlay()
        opts.invalidate()
      } catch (err) {
        console.error('[webglContextRecovery] afterRestored failed', err)
        showOverlay()
      } finally {
        restoreQueued = false
      }
    })
  }

  const onRestored = () => {
    if (opts.isDisposed()) return
    runAfterRestored()
  }

  const handleBecameVisible = () => {
    if (opts.isDisposed()) return
    if (becameVisibleQueued) return
    becameVisibleQueued = true
    void yieldToMain(0).then(() => {
      becameVisibleQueued = false
      if (opts.isDisposed()) return
      if (isWebGlContextLost(opts.renderer)) {
        startWatchdog()
        return
      }
      hideOverlay()
      // 正在走 restored 恢复时不要再踢一脚同步渲染
      if (!restoreQueued) opts.invalidate()
    })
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
      restoreQueued = false
      becameVisibleQueued = false
      canvas.removeEventListener('webglcontextlost', onLost)
      canvas.removeEventListener('webglcontextrestored', onRestored)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('pageshow', onPageShow)
      overlay?.remove()
      overlay = null
    },
  }
}