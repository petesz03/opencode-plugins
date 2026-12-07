import type { TuiPluginApi } from "@opencode-ai/plugin/tui"
import { RGBA, StyledText, TextAttributes, type TextChunk } from "@opentui/core"
import type { Line, Tone } from "./render.ts"

type Theme = TuiPluginApi["theme"]["current"]

function mix(a: RGBA, b: RGBA): RGBA {
  return RGBA.fromValues((a.r + b.r) / 2, (a.g + b.g) / 2, (a.b + b.b) / 2, 1)
}

/** A semantic tone as a colour of the active opencode theme. */
export function toneColor(theme: Theme, tone: Tone | undefined): RGBA {
  switch (tone) {
    case "muted":
      return theme.textMuted
    case "faint":
      return theme.border
    case "primary":
      return theme.primary
    case "accent":
      return theme.accent
    case "success":
      return theme.success
    case "warning":
      return theme.warning
    case "hot":
      return mix(theme.warning, theme.error)
    case "danger":
      return theme.error
    default:
      return theme.text
  }
}

/** A hex code ("#f80", "#ff8800") or the name of a theme colour; anything else is plain text. */
function namedColor(theme: Theme, color: string): RGBA {
  const hex = color.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i)?.[1]
  if (hex) return RGBA.fromHex("#" + (hex.length === 3 ? [...hex].map((digit) => digit + digit).join("") : hex))
  const named = (theme as unknown as Record<string, unknown>)[color]
  return named instanceof RGBA ? named : theme.text
}

/** A line of segments as styled text for a `<text>` element's `content`. */
export function styledLine(theme: Theme, line: Line): StyledText {
  return new StyledText(
    line.map((item): TextChunk => {
      const chunk: TextChunk = {
        __isChunk: true,
        text: item.text,
        fg: item.cursor ? theme.selectedListItemText : item.color ? namedColor(theme, item.color) : toneColor(theme, item.tone),
        attributes: item.bold ? TextAttributes.BOLD : TextAttributes.NONE,
      }
      if (item.cursor) chunk.bg = theme.primary
      return chunk
    }),
  )
}
