import type { ComponentProps } from 'react'
import { M3eDropdown as Dropdown } from '@m3e/react/dropdown'

export type { M3eDropdownElement } from '@m3e/react/dropdown'

export function M3eDropdown(props: ComponentProps<typeof Dropdown>) {
  // Baseline keeps the selected text and arrow on the same axis as the outline.
  return <Dropdown appearance="baseline" {...props} />
}
