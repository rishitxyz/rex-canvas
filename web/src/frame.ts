// Runs inside a previewed page, before the page's own scripts. It finds what
// the user points at and shows changes before they're in the file. The page can
// see and disturb this script, so the canvas treats everything it says as a hint.
import type { FromFrame, Info, Ref, ToFrame } from './types.ts'


document.currentScript?.remove()
const send = (m: FromFrame) => parent.postMessage({ canvas: 1, ...m }, '*')

// A sandboxed page has no storage. Give it some that lasts until it reloads.
for (const name of ['localStorage', 'sessionStorage']) {
  const kept = new Map<string, string>()
  const storage = {
    getItem: (k: string) => kept.get(String(k)) ?? null, setItem: (k: string, v: string) => void kept.set(String(k), String(v)),
    removeItem: (k: string) => void kept.delete(String(k)), clear: () => kept.clear(), key: (i: number) => [...kept.keys()][i] ?? null,
    get length() { return kept.size },
  }
  try { Object.defineProperty(window, name, { value: storage, configurable: true }) } catch { /* Keep the browser's own. */ }
}

const squash = (s: string | null | undefined, max: number) => (s ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
const classes = (e: Element) => [...e.classList].slice(0, 12).map(c => c.slice(0, 80))
const label = (e: Element) => e.localName + (e.id ? `#${e.id}` : e.classList[0] ? `.${e.classList[0]}` : '')
const words = (e: Element) => squash(e.textContent, 80) || squash(e.getAttribute('aria-label') ?? e.getAttribute('alt') ?? e.getAttribute('placeholder'), 80)
const one = (selector: string, e: Element) => { try { const all = document.querySelectorAll(selector); return all.length === 1 && all[0] === e } catch { return false } }

/** A short selector that matches only this element. */
function selectorOf(e: Element): string {
  if (e.id && one(`#${CSS.escape(e.id)}`, e)) return `#${CSS.escape(e.id)}`
  const parts: string[] = []
  for (let at: Element | null = e; at && at !== document.documentElement; at = at.parentElement) {
    if (at !== e && at.id && one(`#${CSS.escape(at.id)}`, at)) { parts.unshift(`#${CSS.escape(at.id)}`); break }
    let name = CSS.escape(at.localName) + [...at.classList].slice(0, 2).map(c => `.${CSS.escape(c)}`).join('')
    if (at === e && one(name, e)) return name
    const same = [...(at.parentElement?.children ?? [])].filter(x => x.localName === at!.localName)
    if (same.length > 1 && same.filter(x => x.matches(name)).length > 1) name += `:nth-of-type(${same.indexOf(at) + 1})`
    parts.unshift(name)
    if (one(parts.join(' > '), e)) return parts.join(' > ')
  }
  return parts.join(' > ') || 'html'
}

const refOf = (e: Element): Ref => ({
  item: selectorOf(e), tag: e.localName, id: e.id.slice(0, 200), classes: classes(e), text: words(e),
  near: squash(e.parentElement?.textContent, 160),
})

/** Finds an element again after the page changed, even if its place moved. */
function locate(ref: Ref): Element | null {
  let direct: Element | null = null
  try { direct = document.querySelector(ref.item) } catch { /* Not a selector any more. */ }
  let best: Element | null = null, most = 0
  for (const e of document.getElementsByTagName(ref.tag)) {
    let score = 0
    if (ref.id && e.id === ref.id) score += 4
    if (ref.text && words(e) === ref.text) score += 3
    const mine = classes(e)
    if (ref.classes.length) score += (2 * ref.classes.filter(c => mine.includes(c)).length) / Math.max(ref.classes.length, mine.length)
    if (ref.near && squash(e.parentElement?.textContent, 160) === ref.near) score += 2
    if (e === direct) score += 2
    if (score > most) { best = e; most = score }
  }
  return most >= 3 || (best === direct && direct && most >= 2) ? best : null
}

const adjustable = ['font-size', 'font-weight', 'color', 'background-color', 'padding-block', 'padding-inline', 'border-radius', 'gap'] as const

/** Reads something about an element as the file has it: without the user's
 *  adjustments, and at the end of any transition. */
function bare<R>(e: Element, read: () => R): R {
  if (!(e instanceof HTMLElement || e instanceof SVGElement)) return read()
  const was = e.getAttribute('style')
  const mine = applied.get(e)
  e.style.setProperty('transition', 'none', 'important')
  if (mine) for (const [prop, old] of mine) old.value ? e.style.setProperty(prop, old.value, old.priority) : e.style.removeProperty(prop)
  const out = read()
  const back = () => (was === null ? e.removeAttribute('style') : e.setAttribute('style', was))
  back()
  // Settle on the old look before transitions come back, or it would animate.
  e.style.setProperty('transition', 'none', 'important')
  void getComputedStyle(e).transitionDuration
  void e.getBoundingClientRect()
  back()
  return out
}

function describe(e: Element): Info {
  const box = e.getBoundingClientRect()
  const styles = bare(e, () => {
    const s = getComputedStyle(e), pair = (a: string, b: string) => (a === b ? a : `${a} ${b}`)
    const out: Record<string, string> = {
      'font-size': s.fontSize, 'font-weight': s.fontWeight, color: s.color, 'background-color': s.backgroundColor,
      'padding-block': pair(s.paddingTop, s.paddingBottom), 'padding-inline': pair(s.paddingLeft, s.paddingRight), 'border-radius': s.borderRadius,
    }
    if (/flex|grid/.test(s.display)) out.gap = s.gap
    return out
  })
  const path: Info['path'] = []
  for (let at = e.parentElement; at && at !== document.documentElement && path.length < 5; at = at.parentElement) path.unshift({ item: selectorOf(at), label: label(at) })
  let alike = 1
  if (e.classList.length) try { alike = document.querySelectorAll(e.localName + [...e.classList].map(c => `.${CSS.escape(c)}`).join('')).length } catch { /* Keep 1. */ }
  return {
    ref: refOf(e), element: label(e), rc: Number(e.closest('[data-rc]')?.getAttribute('data-rc') ?? -1), own: e.hasAttribute('data-rc'),
    styles, width: Math.round(box.width), height: Math.round(box.height), path, alike, rules: rulesFor(e),
  }
}

/** The page's own rules that style an element, and which properties each sets. */
function rulesFor(e: Element): Info['rules'] {
  const out: Info['rules'] = []
  for (const style of document.querySelectorAll<HTMLStyleElement>('style[data-rc]')) {
    const seen: Record<string, number> = {}
    const visit = (list: CSSRuleList, on: boolean) => {
      for (const rule of list) {
        if (rule instanceof CSSStyleRule) {
          const nth = (seen[rule.selectorText] = (seen[rule.selectorText] ?? -1) + 1)
          let hit = false
          try { hit = on && e.matches(rule.selectorText) } catch { /* A nested selector. */ }
          if (hit) {
            const sets = new Set<string>()
            for (const p of rule.style) {
              const name = /^padding-(top|bottom|block)/.test(p) ? 'padding-block' : /^padding-/.test(p) ? 'padding-inline' : /^border-.*radius$/.test(p) ? 'border-radius' : /^(row|column)-gap$/.test(p) ? 'gap' : p
              if ((adjustable as readonly string[]).includes(name)) sets.add(name)
            }
            out.push({ style: Number(style.dataset.rc), selector: rule.selectorText.slice(0, 200), nth, sets: [...sets] })
          }
        }
        if ('cssRules' in rule && !(rule instanceof CSSKeyframesRule)) visit((rule as CSSGroupingRule).cssRules, on && !(rule instanceof CSSMediaRule && !matchMedia(rule.conditionText).matches))
      }
    }
    try { if (style.sheet) visit(style.sheet.cssRules, true) } catch { /* Unreadable. */ }
  }
  return out.slice(-12)
}

// ---- The user's adjustments, laid over the page as inline styles.

const applied = new Map<HTMLElement | SVGElement, Map<string, { value: string; priority: string }>>()

function adjust(e: Element, changes: Record<string, string>) {
  if (!(e instanceof HTMLElement || e instanceof SVGElement)) return
  const mine = applied.get(e) ?? new Map<string, { value: string; priority: string }>()
  for (const [prop, old] of mine) {
    if (prop in changes) continue
    if (old.value) e.style.setProperty(prop, old.value, old.priority)
    else e.style.removeProperty(prop)
    mine.delete(prop)
  }
  for (const [prop, to] of Object.entries(changes)) {
    if (!(adjustable as readonly string[]).includes(prop)) continue
    if (!mine.has(prop)) mine.set(prop, { value: e.style.getPropertyValue(prop), priority: e.style.getPropertyPriority(prop) })
    e.style.setProperty(prop, to, 'important')
  }
  if (mine.size) applied.set(e, mine)
  else applied.delete(e)
  if (e.getAttribute('style') === '') e.removeAttribute('style')
}

// ---- What's selected, noted and hovered, drawn above the page.

let picking = false
let hover: Element | null = null
let pointer: { x: number; y: number } | null = null
let flash: { e: Element; until: number } | null = null
const held = new Map<string, { ref: Ref; e: Element | null }>()
let marks: { key: string; n: number }[] = []

const host = document.createElement('rex-canvas-overlay')
host.popover = 'manual'
const layer = host.attachShadow({ mode: 'closed' })
layer.innerHTML = `<style>
:host{all:initial!important;position:fixed!important;inset:0!important;width:100%!important;height:100%!important;overflow:hidden!important;pointer-events:none!important;display:block!important}
:host([picking]){pointer-events:auto!important;cursor:crosshair!important}
i{position:absolute;box-sizing:border-box;display:none;border-radius:2px}
#hover{border:calc(1px*var(--z)) solid #257de0;background:#257de01f}#sel{border:calc(2px*var(--z)) solid #257de0;box-shadow:0 0 0 1px #fffc}#flash{border:calc(3px*var(--z)) solid #f2a600;box-shadow:0 0 0 1px #fffc}
b{position:absolute;display:none;transform:scale(var(--z));transform-origin:0 100%;font:600 11px/18px -apple-system,sans-serif;white-space:nowrap;color:#fff;background:#1d66b8;border-radius:4px;padding:0 6px}
#pins b{display:block;min-width:20px;height:20px;line-height:20px;border-radius:10px;text-align:center;background:#191919;box-shadow:0 0 0 1.5px #fff;padding:0 5px;box-sizing:border-box}
</style><i id=hover></i><i id=sel></i><i id=flash></i><b id=tag></b><div id=pins></div>`
const part = (id: string) => layer.getElementById(id)!
let zoom = 1
let shown = ''

function draw() {
  const sel = held.get('selection')?.e ?? null
  if (flash && flash.until < Date.now()) flash = null
  const busy = picking || !!sel || !!flash || marks.length > 0
  if (!busy) { if (host.isConnected) host.remove(); shown = ''; return }
  // Everything outside a modal dialog ignores the pointer, so go inside it.
  const home = [...document.querySelectorAll('dialog')].filter(d => d.matches(':modal')).at(-1) ?? document.documentElement
  if (host.parentNode !== home) {
    home.append(host)
    try { host.showPopover() } catch { /* Still drawn, just not above everything. */ }
  }
  host.style.setProperty('--z', String(1 / zoom))
  host.toggleAttribute('picking', picking)
  const box = (id: string, e: Element | null | undefined) => {
    const r = e?.isConnected ? e.getBoundingClientRect() : null
    const css = r ? `display:block;left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px` : ''
    if (part(id).style.cssText !== css) part(id).style.cssText = css
    return r
  }
  const over = picking && hover !== sel ? hover : null
  const h = box('hover', over)
  box('sel', sel)
  box('flash', flash?.e)
  const tag = part('tag')
  if (h && over) {
    tag.textContent = `${label(over)}  ${Math.round(h.width)} × ${Math.round(h.height)}`
    tag.style.cssText = `display:block;left:${Math.max(0, Math.min(h.left, innerWidth - tag.offsetWidth))}px;top:${h.top >= 22 ? h.top - 21 : Math.min(h.bottom + 3, innerHeight - 20)}px`
  } else tag.style.cssText = ''
  const pins = marks.flatMap(m => {
    const e = held.get(`note:${m.key}`)?.e, r = e?.isConnected ? e.getBoundingClientRect() : null
    return r ? [`<b style="left:${Math.max(0, r.right - 12)}px;top:${Math.max(0, r.top - 8)}px">${m.n}</b>`] : []
  }).join('')
  if (pins !== shown) { part('pins').innerHTML = pins; shown = pins }
}

let queued = false
const soon = () => {
  if (queued) return
  queued = true
  const go = () => { if (queued) { queued = false; draw() } }
  requestAnimationFrame(go)
  setTimeout(go, 120) // A hidden pane gets no animation frames.
}
setInterval(() => { if (host.isConnected) draw() }, 200) // Pages move things on their own.

function under(x: number, y: number): Element | null {
  const e = document.elementsFromPoint(x, y).find(e => e !== host)
  return e?.closest('svg') ?? e ?? null
}

function pick(e: Element) {
  const info = describe(e)
  held.set('selection', { ref: info.ref, e })
  send({ type: 'select', info })
  soon()
}

const stop = (e: Event) => { e.preventDefault(); e.stopImmediatePropagation() }
for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'dblclick', 'auxclick', 'contextmenu', 'touchstart', 'touchend', 'dragstart', 'submit']) {
  addEventListener(type, e => { if (picking && e.isTrusted) stop(e) }, { capture: true, passive: false })
}
addEventListener('click', e => {
  if (!picking || !e.isTrusted) return
  stop(e)
  const hit = under(e.clientX, e.clientY)
  if (hit) pick(hit)
}, true)
addEventListener('pointermove', e => {
  if (!picking) return
  e.stopImmediatePropagation()
  pointer = { x: e.clientX, y: e.clientY }
  hover = under(e.clientX, e.clientY)
  soon()
}, true)
document.addEventListener('pointerleave', () => { hover = pointer = null; soon() })
// The overlay takes the wheel, so hand it to whatever would have scrolled.
addEventListener('wheel', e => {
  if (!picking || e.ctrlKey || e.metaKey) return
  for (let at = under(e.clientX, e.clientY); at && at !== document.documentElement && at !== document.body; at = at.parentElement) {
    const s = getComputedStyle(at)
    const down = /auto|scroll/.test(s.overflowY) && at.scrollHeight > at.clientHeight && (e.deltaY < 0 ? at.scrollTop > 0 : at.scrollTop + at.clientHeight < at.scrollHeight - 1)
    const across = /auto|scroll/.test(s.overflowX) && at.scrollWidth > at.clientWidth && e.deltaX !== 0
    if (down || across) { e.preventDefault(); at.scrollBy(across ? e.deltaX : 0, down ? e.deltaY : 0); return }
  }
}, { capture: true, passive: false })

addEventListener('keydown', e => {
  const sel = held.get('selection')?.e
  if (e.key === 'Escape' && (picking || sel)) { if (picking) stop(e); send({ type: 'escape' }); return }
  if (!picking) return
  const skip = (x: Element | null | undefined) => (x && x !== host && x !== document.documentElement && !['script', 'style', 'head'].includes(x.localName) ? x : null)
  const to = !sel ? (/^Arrow/.test(e.key) ? document.body.firstElementChild ?? document.body : null)
    : e.key === 'ArrowUp' ? sel.parentElement : e.key === 'ArrowDown' ? sel.firstElementChild
    : e.key === 'ArrowRight' ? sel.nextElementSibling : e.key === 'ArrowLeft' ? sel.previousElementSibling : null
  if (/^Arrow/.test(e.key)) stop(e)
  const next = skip(to)
  if (next) { next.scrollIntoView({ block: 'nearest' }); pick(next) }
}, true)

// ---- Things a preview can't do.

addEventListener('click', e => {
  const link = (e.target as Element | null)?.closest?.('a[href], area[href]')
  if (!link || e.defaultPrevented) return
  e.preventDefault()
  const href = link.getAttribute('href')!
  if (!href.startsWith('#')) return
  const id = decodeURIComponent(href.slice(1))
  const to = id ? document.getElementById(id) ?? document.getElementsByName(id)[0] : document.documentElement
  to?.scrollIntoView({ behavior: getComputedStyle(document.documentElement).scrollBehavior as ScrollBehavior })
})
addEventListener('submit', e => { if (!e.defaultPrevented) e.preventDefault() })
let told = 0
const problem = (text: string) => { if (told++ < 8) send({ type: 'problem', text: text.slice(0, 400) }) }
addEventListener('error', e => { if (e instanceof ErrorEvent) problem(e.lineno ? `Script error on line ${e.lineno}: ${e.message}` : 'A script in this page failed. WebKit hides the details here, so open the file in a browser to see them.') })
addEventListener('unhandledrejection', e => problem(`Script error: ${String((e.reason as Error)?.message ?? e.reason)}`))
document.addEventListener('securitypolicyviolation', e => { if (/^https?:|^wss?:/.test(e.blockedURI)) problem(`Tried to load ${e.blockedURI}. A preview has no network, so put it in the page.`) })

// ---- Keeping the user's place across a restart. This stays in the pane's memory.

const place: { scroll: Record<string, [number, number]>; values: Record<string, { value: string; checked: boolean }> } = { scroll: {}, values: {} }
let placing = false
const tellPlace = () => {
  if (placing) return
  placing = true
  setTimeout(() => { placing = false; send({ type: 'place', place }) }, 80)
}
addEventListener('scroll', e => {
  const t = e.target === document ? document.scrollingElement : (e.target as Element)
  if (t instanceof Element) { place.scroll[t === document.scrollingElement ? '' : selectorOf(t)] = [t.scrollLeft, t.scrollTop]; tellPlace() }
  soon()
}, true)
for (const type of ['input', 'change']) {
  addEventListener(type, e => {
    const t = e.target
    if (!(t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement) || (t as HTMLInputElement).type === 'file') return
    place.values[selectorOf(t)] = { value: t.value, checked: (t as HTMLInputElement).checked }
    tellPlace()
    soon()
  }, true)
}
// Selecting opens a panel that makes the page shorter. Don't let it cover what was picked.
let tall = innerHeight
addEventListener('resize', () => {
  const e = held.get('selection')?.e, r = e?.getBoundingClientRect()
  if (e && r && r.top < tall && r.bottom > innerHeight && innerHeight < tall && r.height < innerHeight) e.scrollIntoView({ block: 'nearest', behavior: 'instant' })
  tall = innerHeight
  soon()
})

function goBack(to: typeof place) {
  for (const [selector, v] of Object.entries(to.values)) {
    let e: Element | null = null
    try { e = document.querySelector(selector) } catch { continue }
    if (!(e instanceof HTMLInputElement || e instanceof HTMLTextAreaElement || e instanceof HTMLSelectElement)) continue
    if (e.value === v.value && (e as HTMLInputElement).checked === v.checked) continue
    e.value = v.value
    if (e instanceof HTMLInputElement) e.checked = v.checked
    // Pages work things out from these events, such as a yearly price.
    e.dispatchEvent(new Event('input', { bubbles: true }))
    e.dispatchEvent(new Event('change', { bubbles: true }))
  }
  for (const [selector, [x, y]] of Object.entries(to.scroll)) {
    try { (selector ? document.querySelector(selector) : document.scrollingElement)?.scrollTo({ left: x, top: y, behavior: 'instant' }) } catch { /* It's gone. */ }
  }
}

// ---- Messages from the canvas.

function changeAttributes(e: Element, was: Record<string, string>, now: Record<string, string>) {
  for (const name of new Set([...Object.keys(was), ...Object.keys(now)])) {
    if (was[name] === now[name]) continue
    // The page's scripts may have added classes and styles of their own. Keep them.
    if (name === 'class') {
      const old = (was.class ?? '').split(/\s+/), next = (now.class ?? '').split(/\s+/)
      for (const c of old) if (c && !next.includes(c)) e.classList.remove(c)
      for (const c of next) if (c && !old.includes(c)) e.classList.add(c)
    } else if (name === 'style' && (e instanceof HTMLElement || e instanceof SVGElement)) {
      const a = document.createElement('i'), b = document.createElement('i')
      a.style.cssText = was.style ?? ''; b.style.cssText = now.style ?? ''
      for (const p of a.style) if (!b.style.getPropertyValue(p)) e.style.removeProperty(p)
      for (const p of b.style) e.style.setProperty(p, b.style.getPropertyValue(p), b.style.getPropertyPriority(p))
    } else if (name in now) e.setAttribute(name, now[name]!)
    else e.removeAttribute(name)
  }
}

addEventListener('message', event => {
  const m = event.data as ToFrame & { canvas?: number }
  if (event.source !== parent || m?.canvas !== 1) return
  event.stopImmediatePropagation()
  if (m.type === 'change') {
    for (const e of [...applied.keys()]) adjust(e, {})
    for (const [n, css] of m.styles) for (const e of document.querySelectorAll(`style[data-rc="${n}"]`)) e.textContent = css
    for (const [n, was, now] of m.attrs) for (const e of document.querySelectorAll(`[data-rc="${n}"]`)) changeAttributes(e, was, now)
    return
  }
  if (m.type === 'flash') {
    let e: Element | null = null
    try { e = document.querySelector(m.selector) } catch { /* Not a selector. */ }
    if (!e) return problem(`Nothing matches ${m.selector}, so there's nothing to highlight.`)
    e.scrollIntoView({ block: 'nearest', behavior: 'instant' })
    flash = { e, until: Date.now() + 2500 }
    return soon()
  }
  if (m.type !== 'sync') return
  if (m.place) goBack(m.place)
  picking = m.picking
  zoom = Math.min(1, Math.max(0.1, m.zoom || 1))
  if (!picking) hover = pointer = null
  else if (pointer) hover = under(pointer.x, pointer.y)
  marks = m.notes
  const found: Record<string, Info | null> = {}
  const wanted = new Set<string>(), looked = new Set<string>()
  for (const { key, ref } of m.refs) {
    wanted.add(key)
    const have = held.get(key)
    if (have && have.ref.item === ref.item && have.e?.isConnected && !m.fresh) continue
    const e = locate(ref)
    looked.add(key)
    held.set(key, { ref: e ? refOf(e) : ref, e })
    if (e && key === 'selection' && !m.fresh) e.scrollIntoView({ block: 'nearest', behavior: 'instant' })
  }
  for (const key of [...held.keys()]) if (!wanted.has(key)) held.delete(key)
  const styled = new Map<Element, Record<string, string>>()
  for (const { key, changes } of m.edits) { const e = held.get(key)?.e; if (e) styled.set(e, changes) }
  for (const e of [...applied.keys()]) if (!styled.has(e)) adjust(e, {})
  for (const [e, changes] of styled) adjust(e, changes)
  for (const { key } of m.refs) {
    const h = held.get(key)!
    if (looked.has(key)) found[key] = h.e ? describe(h.e) : null
  }
  if (m.fresh || Object.keys(found).length) send({ type: 'found', found, fresh: m.fresh })
  soon()
})

addEventListener('DOMContentLoaded', () => setTimeout(() => send({ type: 'ready' }), 0))
addEventListener('load', () => send({ type: 'loaded' }))
