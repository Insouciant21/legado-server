import type { M3eMenuTriggerElement } from '@m3e/react/menu'
import type { KeyboardEvent } from 'react'

export function openMenuOnArrowDown(event: KeyboardEvent<HTMLElement>) {
  if (event.key !== 'ArrowDown' || event.defaultPrevented) return
  const button = event.currentTarget
  const menu = button.querySelector<M3eMenuTriggerElement>(':scope > m3e-menu-trigger')?.menu
  if (!menu) return
  event.preventDefault()
  void menu.show(button)
}
