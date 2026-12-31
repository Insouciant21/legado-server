import { useEffect, useSyncExternalStore } from 'react'
import { M3eSnackbarElement } from '@m3e/web/snackbar'

export type ToastType = 'success' | 'info' | 'error' | 'warning'

type QueuedToast = {
  id: string
  message: string
  type: ToastType
  duration: number
}

const SNACKBAR_QUEUE_GAP_MS = 120
const SNACKBAR_OVERFLOW_CSS = `
  .supporting-text {
    display: block;
    min-width: 0;
    max-height: 45dvh;
    overflow: auto;
    overscroll-behavior: contain;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    line-clamp: none;
    -webkit-line-clamp: unset;
  }
`
let seq = 0
let activeToast: QueuedToast | null = null
let exitingToastId: string | null = null
let advanceTimer: number | null = null
const queue: QueuedToast[] = []
const listeners = new Set<() => void>()
let overflowStyles: CSSStyleSheet | undefined

function emitChange(): void {
  for (const listener of listeners) listener()
}

function clearAdvanceTimer(): void {
  if (advanceTimer !== null && typeof window !== 'undefined') {
    window.clearTimeout(advanceTimer)
    advanceTimer = null
  }
}

function promoteNextToast(): void {
  clearAdvanceTimer()
  exitingToastId = null
  activeToast = queue.shift() ?? null
  emitChange()
}

function scheduleAfterClose(closedId: string): void {
  if (activeToast?.id !== closedId || exitingToastId === closedId) return
  exitingToastId = closedId
  clearAdvanceTimer()
  const delay = queue.length > 0 ? SNACKBAR_QUEUE_GAP_MS : 220
  advanceTimer = window.setTimeout(() => {
    advanceTimer = null
    if (activeToast?.id === closedId) promoteNextToast()
  }, delay)
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function getSnapshot(): QueuedToast | null {
  return activeToast
}

function getServerSnapshot(): QueuedToast | null {
  return null
}

function findTopmostModalDialog(): HTMLDialogElement | null {
  if (typeof document === 'undefined') return null
  let topmost: HTMLDialogElement | null = null
  const visit = (root: Document | ShadowRoot) => {
    for (const node of root.querySelectorAll('*')) {
      if (node instanceof HTMLDialogElement && node.open) {
        try {
          if (node.matches(':modal')) topmost = node
        } catch {
          topmost = node
        }
      }
      if ((node as HTMLElement).shadowRoot) {
        visit((node as HTMLElement).shadowRoot!)
      }
    }
  }
  visit(document)
  return topmost
}

function applySnackbarTone(host: M3eSnackbarElement, type: ToastType): void {
  host.setAttribute('role', type === 'error' ? 'alert' : 'status')
  host.ariaLive = type === 'error' ? 'assertive' : 'polite'
  if (type === 'error') {
    host.style.setProperty('--m3e-snackbar-container-color', 'var(--md-sys-color-error-container)')
    host.style.setProperty('--m3e-snackbar-supporting-text-color', 'var(--md-sys-color-on-error-container)')
    host.style.setProperty('--m3e-snackbar-action-text-color', 'var(--md-sys-color-on-error-container)')
  } else if (type === 'warning') {
    host.style.setProperty('--m3e-snackbar-container-color', 'var(--md-sys-color-warning-container)')
    host.style.setProperty('--m3e-snackbar-supporting-text-color', 'var(--md-sys-color-on-warning-container)')
    host.style.setProperty('--m3e-snackbar-action-text-color', 'var(--md-sys-color-on-warning-container)')
  } else if (type === 'success') {
    host.style.setProperty('--m3e-snackbar-container-color', 'var(--md-sys-color-success-container)')
    host.style.setProperty('--m3e-snackbar-supporting-text-color', 'var(--md-sys-color-on-success-container)')
    host.style.setProperty('--m3e-snackbar-action-text-color', 'var(--md-sys-color-on-success-container)')
  }
}

export const toast = {
  show(message: string, type: ToastType = 'info', duration = 3000): string {
    if (typeof document === 'undefined' || !message) return ''
    const id = `toast-${++seq}`
    const item: QueuedToast = { id, message, type, duration }
    if (activeToast === null) {
      clearAdvanceTimer()
      exitingToastId = null
      activeToast = item
      emitChange()
    } else if (exitingToastId === activeToast.id && queue.length === 0) {
      clearAdvanceTimer()
      exitingToastId = null
      activeToast = item
      emitChange()
    } else {
      queue.push(item)
    }
    return id
  },
  dismiss(id?: string): void {
    if (id === undefined || activeToast?.id === id) {
      if (activeToast) {
        scheduleAfterClose(activeToast.id)
        window.dispatchEvent(new CustomEvent('legado-toast-hide', { detail: { id: activeToast.id } }))
      } else {
        promoteNextToast()
      }
      return
    }
    const idx = queue.findIndex(q => q.id === id)
    if (idx !== -1) queue.splice(idx, 1)
  },
  success(message: string, duration = 2600): string {
    return this.show(message, 'success', duration)
  },
  info(message: string, duration = 2600): string {
    return this.show(message, 'info', duration)
  },
  error(message: string, duration = 4000): string {
    return this.show(message, 'error', duration)
  },
  warning(message: string, duration = 3200): string {
    return this.show(message, 'warning', duration)
  },
}

export function ToastContainer() {
  const active = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)

  useEffect(() => {
    if (!active || exitingToastId === active.id) return
    const host = new M3eSnackbarElement()
    host.className = 'm3-snackbar'
    host.dismissible = true
    host.closeLabel = '关闭'
    host.duration = active.duration
    host.textContent = active.message

    // Keep snackbar above open modal dialogs (and above batch bars on mobile).
    const modal = findTopmostModalDialog()
    const parent: Node = modal ?? document.body
    parent.appendChild(host)
    applySnackbarTone(host, active.type)
    if (host.shadowRoot) {
      // M3E clamps its supporting text to two lines. Keep full server errors scrollable.
      if (!overflowStyles) {
        overflowStyles = new CSSStyleSheet()
        overflowStyles.replaceSync(SNACKBAR_OVERFLOW_CSS)
      }
      host.shadowRoot.adoptedStyleSheets = [...host.shadowRoot.adoptedStyleSheets, overflowStyles]
    }

    const onToggle = (event: Event) => {
      const te = event as ToggleEvent
      if (te.newState === 'closed' && !host.open) {
        scheduleAfterClose(active.id)
      }
    }
    host.addEventListener('toggle', onToggle)

    // Ensure Escape inside snackbar does not dismiss an enclosing modal dialog.
    const onKeyDownCapture = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && host.open) {
        event.preventDefault()
        host.open = false
      }
    }
    host.addEventListener('keydown', onKeyDownCapture, true)

    const onForceHide = (event: Event) => {
      const detail = (event as CustomEvent<{ id?: string }>).detail
      if (detail?.id === active.id) host.open = false
    }
    window.addEventListener('legado-toast-hide', onForceHide)

    // Keep snackbar in the active top layer when modal dialogs open/close while visible.
    const syncLayer = () => {
      if (!host.open) return
      if (!host.isConnected) {
        scheduleAfterClose(active.id)
        return
      }
      const desiredParent: Node = findTopmostModalDialog() ?? document.body
      if (host.parentNode !== desiredParent) {
        if (host.matches(':popover-open')) host.hidePopover()
        desiredParent.appendChild(host)
        applySnackbarTone(host, active.type)
        host.showPopover()
      }
    }
    document.addEventListener('opened', syncLayer, true)
    document.addEventListener('closed', syncLayer, true)
    window.addEventListener('resize', syncLayer)

    host.open = true

    return () => {
      document.removeEventListener('opened', syncLayer, true)
      document.removeEventListener('closed', syncLayer, true)
      window.removeEventListener('resize', syncLayer)
      clearAdvanceTimer()
      host.removeEventListener('toggle', onToggle)
      host.removeEventListener('keydown', onKeyDownCapture, true)
      window.removeEventListener('legado-toast-hide', onForceHide)
      host.open = false
      if (host.matches(':popover-open')) host.hidePopover()
      host.remove()
    }
  }, [active?.id])

  return null
}
