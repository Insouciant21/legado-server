import type { ComponentProps } from 'react'
import { M3eDropdown as Dropdown } from '@m3e/react/dropdown'

export type { M3eDropdownElement } from '@m3e/react/dropdown'

type DropdownProps = ComponentProps<typeof Dropdown> & { label: string }

export function M3eDropdown(props: DropdownProps) {
  // Keep the label in the outline and the value and arrow centered inside it.
  return <Dropdown appearance="baseline" floatLabel="always" {...props} />
}
