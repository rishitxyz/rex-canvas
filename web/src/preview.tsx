import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { difference, plain, prepare, rules, type Page } from './page.ts'
import { busy, problems } from './report.ts'
import { act, get, select, useStore } from './store.ts'
import type { Edit, ElementData, FromFrame, Html, Info, Note, Place, Ref, Selection, ToFrame } from './types.ts'

declare const FRAME_SCRIPT: string

// ---- What pages say is checked here, because the page can say anything.

const str = (v: unknown, max = 200) => (typeof v === 'string' ? v.replace(/[\0-\x1f\x7f-\x9f]+/g, ' ').slice(0, max) : '')
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
const arr = (v: unknown, max: number): any[] => (Array.isArray(v) ? v.slice(0, max) : [])
const cleanRef = (r: any): Ref => ({ item: str(r?.item, 500), tag: str(r?.tag, 60), id: str(r?.id), classes: arr(r?.classes, 12).map(c => str(c, 80)), text: str(r?.text, 80), near: str(r?.near, 160) })
const clean = (i: any): Info => ({
  ref: cleanRef(i?.ref), element: str(i?.element, 120), rc: num(i?.rc), own: i?.own === true, width: num(i?.width), height: num(i?.height), alike: num(i?.alike),
  styles: Object.fromEntries(Object.entries(i?.styles ?? {}).slice(0, 12).map(([k, v]) => [str(k, 40), str(v, 100)])),
  path: arr(i?.path, 5).map(p => ({ item: str(p?.item, 500), label: str(p?.label, 120) })),
  rules: arr(i?.rules, 12).map(r => ({ style: num(r?.style), selector: str(r?.selector), nth: num(r?.nth), sets: arr(r?.sets, 12).map(x => str(x, 40)) })),
})

const lines = new WeakMap<Page, Map<number, ReturnType<typeof rules>>>()
function ruleLine(page: Page, r: Info['rules'][number]) {
  const known = lines.get(page) ?? new Map<number, ReturnType<typeof rules>>()
  lines.set(page, known)
  const style = page.styles.get(r.style)
  if (style && !known.has(r.style)) known.set(r.style, rules(style.text, style.line))
  return known.get(r.style)?.filter(x => plain(x.selector) === plain(r.selector))[r.nth]?.line
}

function known(info: Info, page: Page, path: string): ElementData {
  const at = page.elements[info.rc]
  return {
    element: info.element, text: info.ref.text, ...(at ? { source: { path, line: at.line } } : {}), ...(info.own ? {} : { generated: true as const }),
    size: { width: info.width, height: info.height }, styles: info.styles, ...(info.alike > 1 ? { alike: info.alike } : {}),
    rules: info.rules.map(r => { const line = ruleLine(page, r); return { selector: r.selector, ...(line ? { source: { path, line } } : {}), ...(r.sets.length ? { sets: r.sets } : {}) } }),
    ref: info.ref, path: info.path,
  }
}

export const nameOf = (d: ElementData) => (d.text ? `${d.element} “${d.text.length > 40 ? `${d.text.slice(0, 39)}…` : d.text}”` : d.element)
export const toHex = (color: string) => {
  const m = /^rgba?\((\d+)[, ]+(\d+)[, ]+(\d+)(?:[,/ ]+([\d.]+))?\)$/.exec(color)
  if (!m) return color
  const alpha = m[4] === undefined ? 1 : +m[4]
  return alpha === 0 ? 'transparent' : `#${[+m[1]!, +m[2]!, +m[3]!, ...(alpha < 1 ? [Math.round(alpha * 255)] : [])].map(n => n.toString(16).padStart(2, '0')).join('')}`
}

type Listener = { event(m: FromFrame, page: Page): void; settled(): void }
type Sync = Omit<Extract<ToFrame, { type: 'sync' }>, 'fresh' | 'type'>
type Slot = { frame: HTMLIFrameElement; page: Page; ready: boolean; loaded: boolean; found: boolean; timers: number[] }

/** Runs a page in a sandboxed frame. A new version loads behind the old one and
 *  takes its place once it's ready, so the pane never flashes. */
class Stage {
  live: Slot | null = null
  next: Slot | null = null
  place: Place
  want: Sync = { picking: false, zoom: 1, notes: [], refs: [], edits: [] }
  constructor(readonly box: HTMLElement, place: Place | undefined, readonly on: Listener) {
    this.place = place ?? { scroll: {}, values: {} }
    addEventListener('message', this.hear)
  }
  close() {
    removeEventListener('message', this.hear)
    this.drop(this.next)
    this.drop(this.live)
    this.live = this.next = null
  }
  drop(slot: Slot | null) { slot?.timers.forEach(clearTimeout); slot?.frame.remove() }
  post(slot: Slot, m: ToFrame) { slot.frame.contentWindow?.postMessage({ canvas: 1, ...m }, '*') }

  show(page: Page, restart = false) {
    const live = this.live
    const change = !restart && !this.next && live?.found ? difference(live.page, page) : null
    if (live && change) {
      live.page = page
      this.post(live, { type: 'change', ...change })
      live.found = false
      return this.post(live, { type: 'sync', fresh: true, ...this.want })
    }
    this.drop(this.next)
    const frame = document.createElement('iframe')
    frame.setAttribute('sandbox', 'allow-scripts allow-forms')
    frame.title = 'Page preview'
    if (live) frame.className = 'waiting'
    const slot: Slot = { frame, page, ready: false, loaded: false, found: false, timers: [] }
    if (restart) this.place = { scroll: {}, values: {} }
    this.next = slot
    slot.timers.push(window.setTimeout(() => this.swap(slot, true), 4000))
    frame.srcdoc = page.html
    this.box.append(frame)
  }
  sync(want: Sync) {
    this.want = want
    if (this.live?.ready) this.post(this.live, { type: 'sync', fresh: false, ...want })
  }
  swap(slot: Slot, late = false) {
    if (this.next !== slot || !(late || (slot.found && slot.loaded))) return
    this.drop(this.live)
    slot.timers.forEach(clearTimeout)
    slot.frame.className = ''
    this.live = slot
    this.next = null
    this.on.settled()
  }
  hear = (e: MessageEvent) => {
    const slot = [this.next, this.live].find(s => s && s.frame.contentWindow === e.source)
    const m = e.data as (FromFrame & { canvas?: number }) | null
    if (!slot || m?.canvas !== 1) return
    if (m.type === 'ready') {
      slot.ready = true
      this.post(slot, { type: 'sync', fresh: true, ...this.want, ...(slot === this.next ? { place: this.place } : {}) })
      // Don't wait long for slow images.
      slot.timers.push(window.setTimeout(() => { slot.loaded = true; this.swap(slot) }, 700))
    } else if (m.type === 'loaded') {
      slot.loaded = true
      this.swap(slot)
    } else if (m.type === 'place') {
      if (slot === this.live) this.place = { scroll: { ...m.place?.scroll }, values: { ...m.place?.values } }
    } else {
      this.on.event(m, slot.page)
      if (m.type === 'found' && m.fresh) {
        slot.found = true
        if (slot === this.next) this.swap(slot)
        else this.on.settled()
      }
    }
  }
}

// Where the user was in each page. It can hold what they typed, so it's never saved.
const places = new Map<string, Place>()

const widths = [390, 820, 1280]

export const Preview = memo(function Preview({ c }: { c: Html }) {
  const canvas = useStore(s => s.canvas)
  const text = useStore(s => s.doc?.sources?.[c.path]?.text ?? '')
  const page = useMemo(() => prepare(text, FRAME_SCRIPT, c.path), [text, c.path])
  const selection = useStore(s => (s.ui.selection?.component === c.id ? s.ui.selection : undefined))
  const highlight = useStore(s => (s.ui.highlight?.component === c.id ? s.ui.highlight : undefined))
  const picking = useStore(s => s.ui.picking?.[c.id] ?? false)
  const notes = useStore(s => s.ui.notes)
  const edits = useStore(s => s.ui.edits?.[c.id])
  const chosen = useStore(s => s.ui.sizes?.[c.id])
  const width = chosen ?? c.width ?? 0
  const outer = useRef<HTMLDivElement>(null), box = useRef<HTMLDivElement>(null)
  const stage = useRef<Stage | null>(null)
  const [room, setRoom] = useState({ width: 600, height: 480 })
  const scale = width > room.width ? room.width / width : 1
  const [wrong, setWrong] = useState<string[]>([])
  const place = `${canvas}/${c.id}`
  const toggle = useRef<HTMLButtonElement>(null)
  // Arrow keys are for the page, unless the user is typing.
  const focus = () => { if (!document.activeElement?.matches('textarea, input')) stage.current?.live?.frame.focus({ preventScroll: true }) }

  useEffect(() => {
    const watch = new ResizeObserver(([e]) => setRoom({ width: Math.round(e!.contentRect.width), height: Math.round(e!.contentRect.height) }))
    watch.observe(outer.current!)
    return () => watch.disconnect()
  }, [])

  useEffect(() => {
    const s = (stage.current = new Stage(box.current!, places.get(place), {
      settled: () => busy(c.id, false),
      event: (m, page) => {
        if (m.type === 'problem') return setWrong(w => (w.includes(str(m.text, 400)) ? w : [...w, str(m.text, 400)].slice(0, 12)))
        if (m.type === 'escape') {
          if (get().ui.selection?.component === c.id) return select(null)
          act({ picking: { [c.id]: false } }, true)
          return toggle.current?.focus()
        }
        // Only a click made in Select mode can choose something.
        if (m.type === 'select') {
          if (!get().ui.picking?.[c.id]) return
          choose(c.id, known(clean(m.info), page, c.path))
          focus()
        } else if (m.type === 'found') refresh(c, m.found ?? {}, page)
      },
    }))
    return () => {
      places.set(place, s.place)
      s.close()
      busy(c.id, false)
      problems(c.id, [])
    }
  }, [place, c.path])

  useEffect(() => {
    busy(c.id, true)
    setWrong(page.problems)
    // An adjustment that was sent has had its chance to reach the file.
    const old = Object.entries(get().ui.edits?.[c.id] ?? {}).filter(([, e]) => e.sent && e.sent < get().revision)
    if (old.length) act({ edits: { [c.id]: Object.fromEntries(old.map(([k]) => [k, null])) } })
    stage.current!.show(page)
  }, [page, place])
  useEffect(() => { problems(c.id, wrong) }, [wrong, c.id])

  useEffect(() => {
    const mine = Object.entries(notes ?? {}).filter(([, n]) => n.component === c.id && n.data)
    const all = Object.keys(notes ?? {}).sort()
    stage.current!.sync({
      picking, zoom: scale,
      notes: mine.map(([key]) => ({ key, n: all.indexOf(key) + 1 })),
      refs: [
        ...(selection?.data ? [{ key: 'selection', ref: (selection.data as ElementData).ref }] : []),
        ...mine.map(([key, n]) => ({ key: `note:${key}`, ref: (n.data as ElementData).ref })),
        ...Object.entries(edits ?? {}).map(([item, e]) => ({ key: `edit:${item}`, ref: e.data.ref })),
      ],
      edits: Object.entries(edits ?? {}).map(([item, e]) => ({ key: `edit:${item}`, changes: Object.fromEntries(Object.entries(e.changes).map(([k, v]) => [k, v.to])) })),
    })
  }, [picking, selection, notes, edits, c.id, page, place, scale])

  useEffect(() => {
    if (!highlight?.item) return
    // Wait for a page that's still loading.
    let tries = 0
    const point = () => {
      const live = stage.current?.live
      if (live?.found && !stage.current?.next) stage.current!.post(live, { type: 'flash', selector: highlight.item })
      else if (tries++ < 50) timer = window.setTimeout(point, 60)
    }
    let timer = window.setTimeout(point, 0)
    return () => clearTimeout(timer)
  }, [highlight?.nonce])

  return (
    <div className="preview" style={{ '--height': `${c.height ?? 480}px` } as React.CSSProperties}>
      <div className="preview-tools">
        <button ref={toggle} aria-pressed={picking} onClick={() => { act({ picking: { [c.id]: !picking } }, true); if (!picking) focus() }}>Select</button>
        {picking && <span className="aside">Click part of the page. Arrow keys move around, Esc stops.</span>}
        <select aria-label="Page width" value={width} onChange={e => act({ sizes: { [c.id]: +e.target.value } }, true)}>
          <option value={0}>Fit pane</option>
          {[...new Set([...widths, ...(c.width ? [c.width] : []), ...(width ? [width] : [])])].sort((a, b) => a - b).map(w => <option key={w} value={w}>{w === 390 ? 'Phone, ' : w === 820 ? 'Tablet, ' : w === 1280 ? 'Desktop, ' : ''}{w} px{w === width && scale < 1 ? `, at ${Math.round(scale * 100)}%` : ''}</option>)}
        </select>
        <button onClick={() => { busy(c.id, true); setWrong(page.problems); stage.current!.show(page, true) }}>Restart</button>
      </div>
      {wrong.length > 0 && <details className="wrong"><summary>{wrong.length === 1 ? '1 problem in this page' : `${wrong.length} problems in this page`}</summary><ul>{wrong.map(w => <li key={w}>{w}</li>)}</ul></details>}
      <div className="preview-room" ref={outer}>
        <div className="preview-stage" ref={box} style={{ width: width || '100%', height: scale < 1 ? room.height / scale : '100%', transform: scale < 1 ? `scale(${scale})` : undefined, left: width && scale === 1 ? Math.max(0, (room.width - width) / 2) : 0 }} />
      </div>
    </div>
  )
})

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const choose = (component: string, d: ElementData) => select({ component, item: d.ref.item, label: nameOf(d), data: d as unknown as Record<string, unknown> })

/** Picks an element by its selector, such as a parent of the current one. */
export function chooseParent(component: string, item: string, label: string) {
  // The frame fills in the rest when it finds the element.
  const ref: Ref = { item, tag: label.split(/[.#]/)[0]!, id: '', classes: [], text: '', near: '' }
  const data = { element: label, text: '', size: { width: 0, height: 0 }, styles: {}, rules: [], path: [], ref, pending: true }
  select({ component, item, label, data })
}

/** Takes in where things are now, after the page changed. */
function refresh(c: Html, found: Record<string, unknown>, page: Page) {
  const { ui, revision } = get()
  const patch: Record<string, any> = {}
  for (const [key, raw] of Object.entries(found)) {
    const d = raw ? known(clean(raw), page, c.path) : null
    const [kind, id] = [key.split(':', 1)[0], key.slice(key.indexOf(':') + 1)]
    if (kind === 'selection') {
      const s = ui.selection as Selection | undefined
      if (s?.component !== c.id) continue
      if (!d) { patch.selection = null; patch.lost = { component: c.id, item: s.item, label: s.label, revision } }
      else if (!same(s.data, d)) patch.selection = { component: c.id, item: d.ref.item, label: nameOf(d), data: d }
    } else if (kind === 'note') {
      const n = ui.notes?.[id] as Note | undefined
      if (n && d && !same(n.data, d)) (patch.notes ??= {})[id] = { item: d.ref.item, label: nameOf(d), data: whole(n.data, d) }
    } else if (kind === 'edit') {
      const e = ui.edits?.[c.id]?.[id] as Edit | undefined
      if (!e) continue
      const mine = ((patch.edits ??= {})[c.id] ??= {})
      // What the file now has needs no adjusting.
      const left = Object.entries(e.changes).filter(([prop, v]) => toHex(d?.styles[prop] ?? '') !== toHex(v.to))
      if (!d || !left.length) { mine[id] = null; continue }
      const now = { label: nameOf(d), data: whole(e.data, d), changes: whole(e.changes, Object.fromEntries(left.map(([p, v]) => [p, { from: toHex(d.styles[p] ?? v.from), to: v.to }]))), ...(e.sent ? { sent: e.sent } : {}) }
      if (d.ref.item !== id) mine[id] = null
      mine[d.ref.item] = now
    }
  }
  if (Object.keys(patch).length) act(patch)
}

/** A merge patch that turns one object into another, clearing what's gone. */
function whole(from: unknown, to: object): object {
  const gone = Object.keys((from as object) ?? {}).filter(k => !(k in to))
  const out: Record<string, unknown> = Object.fromEntries(gone.map(k => [k, null]))
  for (const [k, v] of Object.entries(to)) out[k] = v && typeof v === 'object' && !Array.isArray(v) ? whole((from as any)?.[k], v) : v
  return out
}
