import type { KeyboardEvent } from 'react'

// Names the recorder understands (parse_key in src/hotkey.cpp).
const SHORT_NAMES: Record<string, string> = {
  ' ': 'Space',
  Escape: 'Esc',
  Delete: 'Del',
  Insert: 'Ins',
  PageUp: 'PgUp',
  PageDown: 'PgDown',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
}

const NOT_A_HOTKEY = [
  'Control',
  'Alt',
  'AltGraph',
  'Shift',
  'Meta',
  'Dead',
  'Process',
  'Unidentified',
]

// The numpad types the same characters as other keys, so go by position there.
function keyName(event: KeyboardEvent): string {
  const numpad = event.code.match(/^Numpad(\d|Add|Subtract|Multiply|Divide|Decimal)$/)
  if (numpad) return `Num${numpad[1]}`
  if (event.key.length === 1 && event.key !== ' ') return event.key.toUpperCase()
  return SHORT_NAMES[event.key] ?? event.key
}

/** What to store for a pressed key combination, or null while only modifiers are down. */
export function hotkeyFromEvent(event: KeyboardEvent): string | null {
  if (NOT_A_HOTKEY.includes(event.key)) return null
  return [
    event.ctrlKey && 'Ctrl',
    event.altKey && 'Alt',
    event.shiftKey && 'Shift',
    event.metaKey && 'Win',
    keyName(event),
  ]
    .filter(Boolean)
    .join('+')
}
