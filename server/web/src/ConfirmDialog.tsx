import { useEffect, useState, useSyncExternalStore, type CSSProperties } from 'react'
import { installConfirmDialogHistoryGuard } from './appHistory'
import { M3eButton } from '@m3e/react/button'
import { M3eDialog } from '@m3e/react/dialog'
import { M3eTextField } from '@m3e/react/text-field'

export interface ConfirmDialogOptions {
  title?: string
  message: string
  confirmLabel?: string
  cancelLabel?: string
  tone?: 'primary' | 'danger'
}

export interface PromptDialogOptions {
  title?: string
  message?: string
  label?: string
  placeholder?: string
  defaultValue?: string
  confirmLabel?: string
  cancelLabel?: string
}

type ConfirmRequest = {
  id: number
  kind: 'confirm'
  title: string
  message: string
  confirmLabel: string
  cancelLabel: string
  tone: 'primary' | 'danger'
  returnFocusEl: HTMLElement | null
  resolve: (result: boolean) => void
  settled: boolean
}

type PromptRequest = {
  id: number
  kind: 'prompt'
  title: string
  message?: string
  label?: string
  placeholder?: string
  defaultValue: string
  confirmLabel: string
  cancelLabel: string
  returnFocusEl: HTMLElement | null
  resolve: (result: string | null) => void
  settled: boolean
}

type DialogRequest = ConfirmRequest | PromptRequest

let nextId = 0
let activeRequest: DialogRequest | null = null
const queue: DialogRequest[] = []
const listeners = new Set<() => void>()

function emitChange(): void {
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getSnapshot(): DialogRequest | null {
  return activeRequest
}

function getServerSnapshot(): DialogRequest | null {
  return null
}

const FOCUSABLE_CONTROL_SELECTOR =
  'm3e-icon-button:not([disabled]), m3e-button:not([disabled]), button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

function isElementVisibleForFocus(el: HTMLElement): boolean {
  if (!el.isConnected) return false
  if ((el as HTMLButtonElement).disabled || el.hasAttribute('disabled') || el.hasAttribute('inert')) {
    return false
  }
  if (el.closest('[inert], [aria-hidden="true"]')) return false
  const style = window.getComputedStyle(el)
  if (style.display === 'none' || style.visibility === 'hidden') return false
  return el.getClientRects().length > 0
}

function focusElement(el: HTMLElement): boolean {
  if (!isElementVisibleForFocus(el)) return false
  el.focus()
  const active = document.activeElement
  if (active === el || (active instanceof HTMLElement && el.contains(active))) {
    return true
  }
  const inner = el.shadowRoot?.querySelector<HTMLElement>(FOCUSABLE_CONTROL_SELECTOR)
  if (inner && isElementVisibleForFocus(inner)) {
    inner.focus()
    const after = document.activeElement
    return after === el || after === inner || (after instanceof HTMLElement && el.contains(after))
  }
  return false
}

function findFocusableIn(container: HTMLElement | null): HTMLElement | null {
  if (!container) return null
  if (container.matches(FOCUSABLE_CONTROL_SELECTOR)) return container
  return container.querySelector<HTMLElement>(FOCUSABLE_CONTROL_SELECTOR)
}

function findEnclosingMenuHost(start: HTMLElement): HTMLElement | null {
  let node: Node | null = start
  while (node) {
    if (node instanceof HTMLElement) {
      if (node.tagName === 'M3E-MENU') return node
      const role = node.getAttribute('role')
      if (role === 'menu') {
        const root = node.getRootNode()
        if (root instanceof ShadowRoot && root.host instanceof HTMLElement && root.host.tagName === 'M3E-MENU') {
          return root.host
        }
        return node
      }
    }
    if (node.parentNode) {
      node = node.parentNode
    } else {
      const root = node.getRootNode()
      node = root instanceof ShadowRoot ? root.host : null
    }
  }
  return null
}

function resolveMenuTrigger(menuHost: HTMLElement): HTMLElement | null {
  const dropdownTrigger = menuHost.closest('.m3-dropdown-root')?.querySelector<HTMLElement>('.m3-dropdown-trigger') ?? null
  if (dropdownTrigger) {
    const control = findFocusableIn(dropdownTrigger)
    if (control) return control
  }
  return null
}

function captureReturnFocusTarget(): HTMLElement | null {
  if (typeof document === 'undefined') return null
  let active = document.activeElement
  while (active && active instanceof HTMLElement && active.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement
  }
  if (!(active instanceof HTMLElement) || active === document.body || active === document.documentElement) {
    return null
  }
  const menuHost = findEnclosingMenuHost(active)
  if (menuHost) {
    const trigger = resolveMenuTrigger(menuHost)
    if (trigger) return trigger
  }
  return active
}

function isFocusLost(): boolean {
  const current = document.activeElement
  if (!current || current === document.body || current === document.documentElement) return true
  if (!(current instanceof HTMLElement)) return true
  if (current.tagName === 'M3E-MENU') return true
  return !isElementVisibleForFocus(current)
}

function restoreFocusIfLost(target: HTMLElement | null): void {
  if (!target || typeof window === 'undefined') return
  window.requestAnimationFrame(() => {
    if (!target.isConnected) return
    if (isFocusLost()) {
      focusElement(target)
    }
  })
}

function enqueue(request: DialogRequest): void {
  if (!activeRequest) {
    activeRequest = request
    emitChange()
  } else {
    queue.push(request)
  }
}

function settleActive(value: boolean | string | null): void {
  const current = activeRequest
  if (!current || current.settled) return
  current.settled = true
  const returnFocusEl = current.returnFocusEl
  activeRequest = queue.shift() ?? null
  emitChange()
  if (current.kind === 'confirm') {
    current.resolve(Boolean(value))
  } else {
    current.resolve(typeof value === 'string' ? value : null)
  }
  if (!activeRequest) {
    restoreFocusIfLost(returnFocusEl)
  }
}

function cancelAllPending(restoreFocus = false): void {
  const current = activeRequest
  const remaining = queue.splice(0, queue.length)
  activeRequest = null
  emitChange()
  if (current && !current.settled) {
    current.settled = true
    if (current.kind === 'confirm') current.resolve(false)
    else current.resolve(null)
    if (restoreFocus) {
      restoreFocusIfLost(current.returnFocusEl)
    }
  }
  for (const item of remaining) {
    if (!item.settled) {
      item.settled = true
      if (item.kind === 'confirm') item.resolve(false)
      else item.resolve(null)
    }
  }
}

export function isConfirmDialogOpen(): boolean {
  return activeRequest !== null
}

export function cancelAllConfirmDialogs(restoreFocus = true): void {
  if (!activeRequest && queue.length === 0) return
  cancelAllPending(restoreFocus)
}

export function confirmDialog(optionsOrMessage: string | ConfirmDialogOptions): Promise<boolean> {
  if (typeof document === 'undefined') return Promise.resolve(false)
  const opts: ConfirmDialogOptions = typeof optionsOrMessage === 'string'
    ? { message: optionsOrMessage }
    : optionsOrMessage
  return new Promise<boolean>(resolve => {
    enqueue({
      id: ++nextId,
      kind: 'confirm',
      title: opts.title ?? '确认操作',
      message: opts.message,
      confirmLabel: opts.confirmLabel ?? '确定',
      cancelLabel: opts.cancelLabel ?? '取消',
      tone: opts.tone ?? 'primary',
      returnFocusEl: captureReturnFocusTarget(),
      resolve,
      settled: false,
    })
  })
}

export function promptDialog(options: PromptDialogOptions): Promise<string | null> {
  if (typeof document === 'undefined') return Promise.resolve(null)
  return new Promise<string | null>(resolve => {
    enqueue({
      id: ++nextId,
      kind: 'prompt',
      title: options.title ?? '输入内容',
      message: options.message,
      label: options.label,
      placeholder: options.placeholder,
      defaultValue: options.defaultValue ?? '',
      confirmLabel: options.confirmLabel ?? '确定',
      cancelLabel: options.cancelLabel ?? '取消',
      returnFocusEl: captureReturnFocusTarget(),
      resolve,
      settled: false,
    })
  })
}

const DIALOG_MAX_WIDTH: CSSProperties = {
  '--m3e-dialog-max-width': 'min(420px, calc(100vw - 32px))',
} as CSSProperties

function PromptDialogView({ active }: { active: PromptRequest }) {
  const [inputValue, setInputValue] = useState(active.defaultValue)
  const [open, setOpen] = useState(true)

  const closeWith = (value: string | null) => {
    setOpen(false)
    settleActive(value)
  }

  return (
    <M3eDialog open={open} closeLabel="关闭" style={DIALOG_MAX_WIDTH} onClosed={() => settleActive(null)}>
      <span slot="header" className="m3-dialog-headline-text">
        {active.title}
      </span>
      <div className="m3-stack m3-gap-3">
        {active.message && (
          <div
            className="m3-body-md"
            style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', wordBreak: 'break-word' }}
          >
            {active.message}
          </div>
        )}
        <M3eTextField
          label={active.label}
          placeholder={active.placeholder}
          value={inputValue}
          onInput={e => setInputValue((e.currentTarget as unknown as { value: string }).value)}
          ref={el => {
            if (el) window.setTimeout(() => el.focus(), 80)
          }}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
              event.preventDefault()
              closeWith(inputValue)
            }
          }}
        />
      </div>
      <div slot="actions" className="m3-dialog-actions m3-dialog-actions-end">
        <M3eButton variant="text" onClick={() => closeWith(null)}>
          {active.cancelLabel}
        </M3eButton>
        <M3eButton variant="filled" onClick={() => closeWith(inputValue)}>
          {active.confirmLabel}
        </M3eButton>
      </div>
    </M3eDialog>
  )
}

function ActiveConfirmDialog({ active }: { active: ConfirmRequest }) {
  const [open, setOpen] = useState(true)

  const closeWith = (value: boolean) => {
    setOpen(false)
    settleActive(value)
  }

  return (
    <M3eDialog open={open} closeLabel="关闭" style={DIALOG_MAX_WIDTH} onClosed={() => settleActive(false)}>
      <span slot="header" className="m3-dialog-headline-text">
        {active.title}
      </span>
      <div
        className="m3-body-md"
        style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', wordBreak: 'break-word' }}
      >
        {active.message}
      </div>
      <div slot="actions" className="m3-dialog-actions m3-dialog-actions-end">
        <M3eButton variant="text" onClick={() => closeWith(false)}>
          {active.cancelLabel}
        </M3eButton>
        <M3eButton
          variant="filled"
          data-tone={active.tone === 'danger' ? 'danger' : 'primary'}
          onClick={() => closeWith(true)}
        >
          {active.confirmLabel}
        </M3eButton>
      </div>
    </M3eDialog>
  )
}

export function ConfirmDialogHost() {
  const active = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)

  useEffect(() => {
    if (!active) return undefined
    const blockSaveShortcut = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault()
        event.stopImmediatePropagation()
      }
    }
    window.addEventListener('keydown', blockSaveShortcut, true)
    return () => {
      window.removeEventListener('keydown', blockSaveShortcut, true)
    }
  }, [Boolean(active)])

  useEffect(() => {
    return installConfirmDialogHistoryGuard(isConfirmDialogOpen, () => cancelAllConfirmDialogs(true))
  }, [])

  useEffect(() => {
    return () => {
      cancelAllPending(false)
    }
  }, [])

  if (!active) return null

  if (active.kind === 'confirm') {
    return <ActiveConfirmDialog key={active.id} active={active} />
  }

  return <PromptDialogView key={active.id} active={active} />
}
