import { nameOf, toHex } from './preview.tsx'
import { act, exported, get, select, useStore } from './store.ts'
import type { Edit, ElementData, Selection, SourceRef, UI } from './types.ts'

const at = (s?: SourceRef) => (s ? `${s.path}:${s.line}${s.end && s.end > s.line ? `-${s.end}` : ''}` : '')
const props: Record<string, string> = { 'padding-block': 'padding-block (top and bottom)', 'padding-inline': 'padding-inline (left and right)' }

/** How a part of the canvas is named in a message, precisely enough to find it. */
export function describe(s: Selection): string {
  const d = s.data as ElementData | undefined
  if (d?.element) return `${nameOf(d)}${d.source ? ` (${d.generated ? 'made by a script, inside ' : ''}${at(d.source)})` : ''}`
  return `“${s.label ?? s.item}” (${s.component}/${s.item})`
}

/** One message with every note and adjustment that hasn't been sent. */
export function compose(ui: UI): string {
  const out: string[] = []
  let adjusted = false
  for (const [, n] of Object.entries(ui.notes ?? {}).sort(([a], [b]) => (a < b ? -1 : 1))) if (n.text.trim()) out.push(`${describe(n)}: ${n.text.trim()}`)
  for (const [component, items] of Object.entries(ui.edits ?? {})) {
    for (const [item, e] of Object.entries(items)) {
      if (e.sent) continue
      adjusted = true
      const list = Object.entries(e.changes)
      const set = e.data.rules.flatMap(r => { const mine = (r.sets ?? []).filter(p => p in e.changes); return mine.length ? [`${r.selector}${r.source ? ` (${at(r.source)})` : ''} sets ${mine.join(' and ')}`] : [] })
      out.push(`${describe({ component, item, data: e.data as never })}: change ${list.map(([p, v]) => `${props[p] ?? p} from ${v.from} to ${v.to}`).join(', ')}.${set.length ? ` ${set.join('; ')}.` : ''}${e.data.alike ? ` ${e.data.alike} elements share its classes. I adjusted this one.` : ''}`)
    }
  }
  const { canvas, revision } = get()
  return `Changes from canvas ${canvas}, v${revision}:\n${out.map((line, i) => `${i + 1}. ${line}`).join('\n')}${adjusted ? '\nThe adjustments are only in the preview. Put them in the file.' : ''}`
}

export const pending = (ui: UI) => ({
  notes: Object.values(ui.notes ?? {}).filter(n => n.text.trim()).length,
  edits: Object.values(ui.edits ?? {}).reduce((n, items) => n + Object.values(items).filter(e => !e.sent).length, 0),
})

/** What to clear once a message has gone. Sent adjustments stay on show until
 *  the file changes, so the page doesn't jump back while the agent works. */
export function sent(ui: UI) {
  const edits: Record<string, unknown> = {}
  for (const [id, items] of Object.entries(ui.edits ?? {})) edits[id] = Object.fromEntries(Object.entries(items).filter(([, e]) => !e.sent).map(([item]) => [item, { sent: get().revision }]))
  return { notes: Object.fromEntries(Object.entries(ui.notes ?? {}).filter(([, n]) => n.text.trim()).map(([id]) => [id, null])), edits }
}

export const noteOn = (ui: UI, s: Selection) => Object.entries(ui.notes ?? {}).find(([, n]) => n.component === s.component && n.item === s.item)

export function NoteBox({ s, done }: { s: Selection; done: () => void }) {
  const ui = useStore(x => x.ui)
  const [id, note] = noteOn(ui, s) ?? []
  return (
    <div className="note-box">
      <label htmlFor="note">Note on {s.label ?? s.item}</label>
      <textarea id="note" rows={2} autoFocus value={note?.text ?? ''} placeholder="Bigger, and less loud"
        onChange={e => act({ notes: { [id ?? `n${Date.now().toString(36)}`]: id ? { text: e.target.value } : { ...s, text: e.target.value } } })}
        onKeyDown={e => { if ((e.key === 'Enter' && e.metaKey) || e.key === 'Escape') { e.stopPropagation(); done() } }}
        onBlur={() => { if (note && !note.text.trim()) act({ notes: { [id!]: null } }) }} />
      <div className="actions">
        <button className="primary" onClick={done}>Done</button>
        {id && <button onClick={() => { act({ notes: { [id]: null } }, true); done() }}>Remove note</button>}
      </div>
    </div>
  )
}

/** The notes and adjustments waiting to be sent, whatever is selected. */
export function Tray() {
  const ui = useStore(s => s.ui)
  const count = pending(ui)
  if (exported() || !count.notes && !count.edits) return null
  const say = [count.notes && `${count.notes} ${count.notes === 1 ? 'note' : 'notes'}`, count.edits && `${count.edits} ${count.edits === 1 ? 'adjustment' : 'adjustments'}`].filter(Boolean).join(' and ')
  const write = () => {
    // A message the user already started stays, above the list.
    const before = ui.draft?.text && !ui.draft.sends ? `${ui.draft.text.trim()}\n\n` : ''
    act({ draft: { open: true, sends: true, text: before + compose(ui) } }, true)
  }
  const list = Object.entries(ui.notes ?? {}).sort(([a], [b]) => (a < b ? -1 : 1))
  return (
    <div className="tray">
      <details>
        <summary>{say} not sent</summary>
        <ol>
          {list.map(([id, n]) => n.text.trim() && <li key={id}><button onClick={() => select({ component: n.component, item: n.item, label: n.label, data: n.data })}><b>{n.label ?? n.item}</b> {n.text}</button><button className="close" aria-label={`Remove note on ${n.label ?? n.item}`} onClick={() => act({ notes: { [id]: null } }, true)}>×</button></li>)}
          {Object.entries(ui.edits ?? {}).flatMap(([c, items]) => Object.entries(items).filter(([, e]) => !e.sent).map(([item, e]) => <li key={`${c} ${item}`}><button onClick={() => select({ component: c, item, label: e.label, data: e.data as never })}><b>{e.label ?? item}</b> {Object.entries(e.changes).map(([p, v]) => `${p} ${v.to}`).join(', ')}</button><button className="close" aria-label={`Undo adjustments to ${e.label ?? item}`} onClick={() => act({ edits: { [c]: { [item]: null } } }, true)}>×</button></li>))}
        </ol>
      </details>
      <button className="primary" onClick={write}>Write message</button>
    </div>
  )
}

// ---- Adjusting an element by hand

/** What a color name or function comes to, as hex. */
function resolve(color: string) {
  const e = document.body.appendChild(document.createElement('i'))
  e.style.color = color
  const out = toHex(getComputedStyle(e).color)
  e.remove()
  return out
}

const px = (s: string | undefined) => { const n = parseFloat(s ?? ''); return Number.isFinite(n) ? n : 0 }

export function Adjust({ s }: { s: Selection }) {
  const data = s.data as unknown as ElementData
  const edit = useStore(x => x.ui.edits?.[s.component]?.[s.item]) as Edit | undefined
  // A sent adjustment is still showing, so keep working from it.
  const now = (prop: string) => edit?.changes[prop]?.to ?? toHex(data.styles[prop] ?? '')
  const set = (prop: string, to: string) => {
    const from = edit?.changes[prop]?.from ?? toHex(data.styles[prop] ?? '')
    if (to === from) {
      const others = Object.keys(edit?.changes ?? {}).filter(p => p !== prop)
      return act({ edits: { [s.component]: { [s.item]: others.length ? { changes: { [prop]: null }, sent: null } : null } } })
    }
    act({ edits: { [s.component]: { [s.item]: { label: s.label, data, changes: { [prop]: { from, to } }, sent: null } } } })
  }
  const slide = (prop: string, label: string, max: number) => {
    const value = px(now(prop)), top = Math.max(max, Math.ceil(px(data.styles[prop]) * 1.5))
    return (
      <label key={prop}>
        <span>{label}</span>
        <input type="range" min={0} max={top} value={value} aria-valuetext={`${value} px`} style={{ '--fill': `${(value / top) * 100}%` } as React.CSSProperties} onChange={e => set(prop, `${e.target.value}px`)} />
        <input type="number" min={0} max={999} value={value} aria-label={`${label} in pixels`} onChange={e => set(prop, `${Math.max(0, Math.min(999, +e.target.value))}px`)} />
      </label>
    )
  }
  const color = (prop: string, label: string) => {
    const value = now(prop), hex = /^#[0-9a-f]{6}$/i.test(value) ? value : '#ffffff'
    return (
      <label key={prop}>
        <span>{label}</span>
        <input type="color" value={hex} onChange={e => set(prop, e.target.value)} />
        <input type="text" key={value} defaultValue={value} aria-label={`${label} as text`} spellCheck={false}
          onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur() }}
          onBlur={e => { const v = e.target.value.trim(); if (v !== value && CSS.supports('color', v)) set(prop, resolve(v)); else e.target.value = value }} />
      </label>
    )
  }
  return (
    <div className="adjust">
      {slide('font-size', 'Text size', 72)}
      <label><span>Weight</span><select value={now('font-weight')} onChange={e => set('font-weight', e.target.value)}>{[...new Set(['400', '500', '600', '700', '800', now('font-weight')])].sort().map(w => <option key={w}>{w}</option>)}</select></label>
      {slide('padding-block', 'Padding, top and bottom', 80)}
      {slide('padding-inline', 'Padding, left and right', 120)}
      {slide('border-radius', 'Corners', 48)}
      {'gap' in data.styles && slide('gap', 'Gap', 80)}
      {color('color', 'Text color')}
      {color('background-color', 'Background')}
      {edit && <button onClick={() => act({ edits: { [s.component]: { [s.item]: null } } }, true)}>Undo adjustments</button>}
    </div>
  )
}
