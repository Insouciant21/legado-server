// M3E hides the selected label for empty values. Encode choices that include
// the empty string while keeping group names and IDs intact in app state.
export function encodeDropdownValue(value: string): string {
  return `:${value}`
}

export function decodeDropdownValue(value: string | readonly string[] | null): string {
  return typeof value === 'string' && value.startsWith(':') ? value.slice(1) : ''
}
