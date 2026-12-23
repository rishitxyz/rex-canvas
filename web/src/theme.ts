const css = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim()

export function tokens() {
  const probe = document.createElement('span')
  document.body.append(probe)
  // Charts need plain colors, so let the browser work out the mixed ones.
  const solid = (name: string) => { probe.style.color = `var(${name})`; return getComputedStyle(probe).color }
  const out = {
    ink: solid('--ink'), muted: solid('--muted'), line: solid('--line'), raised: solid('--raised'),
    series: ['--s1', '--s2', '--s3', '--s4', '--s5', '--s6', '--s7', '--s8'].map(css), font: css('--font'),
  }
  probe.remove()
  return out
}

const hex = /^#[0-9a-f]{6}$/i
const light = (c: string) => [1, 3, 5].reduce((sum, i, n) => {
  const v = parseInt(c.slice(i, i + 2), 16) / 255
  return sum + [0.2126, 0.7152, 0.0722][n]! * (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
}, 0)

/** Takes the terminal's own colors, so the canvas looks like part of the pane. */
export function applyTheme(c: { foreground?: string; background?: string }) {
  const root = document.documentElement
  const { foreground: fg = '', background: bg = '' } = c
  if (!hex.test(fg) || !hex.test(bg)) {
    root.dataset.theme = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
    return
  }
  root.dataset.theme = light(bg) < 0.2 ? 'dark' : 'light'
  root.style.setProperty('--paper', bg)
  root.style.setProperty('--ink', fg)
}
export const isDark = () => document.documentElement.dataset.theme === 'dark'
