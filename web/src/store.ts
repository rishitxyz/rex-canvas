import { useSyncExternalStore } from 'react'
import type { Component, Doc, Selection, SourceRef, UI } from './types.ts'

export type Interaction = {
  id: string
  kind: 'ask' | 'approve' | 'review' | 'run'
  title?: string
  body?: string
  caller?: string
  questions?: { prompt: string; choices?: string[] }[]
  log: string
  status?: string
}

export type State = {
  requests: Interaction[]
  canvas: string
  revision: number
  doc: Doc | null
  ui: UI
  agent: string
  /** Components the latest change touched, so they can be pointed out. */
  changed: string[]
  live: boolean
  colors: { foreground?: string; background?: string }
}

type Patch = { [K in keyof UI]?: unknown }

let state: State = { requests: [], canvas: '', revision: 0, doc: null, ui: {}, agent: '', changed: [], live: false, colors: {} }
const listeners = new Set<() => void>()

export function set(next: Partial<State>) {
  state = { ...state, ...next }
  for (const f of listeners) f()
}
export const get = () => state
const subscribe = (f: () => void) => { listeners.add(f); return () => { listeners.delete(f) } }
export const useStore = <T>(pick: (s: State) => T): T => useSyncExternalStore(subscribe, () => pick(state))

const plain = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** JSON Merge Patch: null deletes and lists replace. */
export function applyPatch<T extends object>(to: T, patch: object): T {
  const out = { ...to } as Record<string, unknown>
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete out[k]
    else out[k] = plain(v) ? applyPatch(plain(out[k]) ? out[k] : {}, v) : v
  }
  return out as T
}

/** Joins two patches into one. Unlike applying, this keeps the nulls. */
export function joinPatch(a: object, b: object): Record<string, unknown> {
  const out = { ...a } as Record<string, unknown>
  for (const [k, v] of Object.entries(b)) out[k] = plain(v) && plain(out[k]) ? joinPatch(out[k], v) : v
  return out
}

// A new selection replaces the old one. Merged, it would keep facts about the last thing.
const patchUI = (ui: UI, patch: Patch) => applyPatch(patch.selection ? { ...ui, selection: undefined } : ui, patch)
const joinUI = (a: Patch, b: Patch): Patch => joinPatch(b.selection ? { ...a, selection: undefined } : a, b)

/** Reuses the old value wherever nothing changed, so React redraws only what did. */
export function share<T>(before: unknown, after: T): T {
  if (Object.is(before, after)) return after
  if (Array.isArray(before) && Array.isArray(after)) {
    const out = after.map((v, i) => share(before[i], v))
    return (before.length === after.length && out.every((v, i) => v === before[i]) ? before : out) as T
  }
  if (plain(before) && plain(after)) {
    const keys = Object.keys(after)
    const out = Object.fromEntries(keys.map(k => [k, share(before[k], after[k])]))
    return (keys.length === Object.keys(before).length && keys.every(k => out[k] === before[k]) ? before : out) as T
  }
  return after
}

type Host = { webkit?: { messageHandlers?: { canvas?: { postMessage(line: string): void } } }; canvasSend?: (line: string) => void }
const host = window as unknown as Host
const post = (line: string) => (host.webkit?.messageHandlers?.canvas ? host.webkit.messageHandlers.canvas.postMessage(line) : host.canvasSend?.(line))

let nextID = 10
type Reply = { error?: { code: string; message: string }; result?: unknown }
const waiting = new Map<number, (r: Reply) => void>()

export function request(method: string, params: object): Promise<Reply> {
  const id = ++nextID
  post(JSON.stringify({ v: 1, id, method, params }))
  return new Promise(resolve => waiting.set(id, resolve))
}

// What the user did is applied here at once and sent on shortly after. A patch
// stays in flight until the runtime confirms it, so a restart can't lose it.
let unsent: Patch = {}
let flying: { canvas: string; patch: Patch } | null = null
let timer = 0

export function act(patch: Patch, soon = false) {
  set({ ui: patchUI(state.ui, patch) })
  if (!state.live) return
  unsent = joinUI(unsent, patch)
  clearTimeout(timer)
  timer = window.setTimeout(flush, soon ? 0 : 120)
}

export function flush() {
  if (flying || !Object.keys(unsent).length) return
  const sending = (flying = { canvas: state.canvas, patch: unsent })
  unsent = {}
  void request('ui', { canvas: sending.canvas, patch: sending.patch }).then(() => {
    if (flying === sending) flying = null
    flush()
  })
}

/** Resolves once the runtime has everything the user did. */
export async function settled() {
  clearTimeout(timer)
  flush()
  for (let i = 0; i < 40 && state.live && (flying || Object.keys(unsent).length); i++) await new Promise(r => setTimeout(r, 20))
}

type Push = { event: string; data: any; id?: number }

export function receive(line: string) {
  const f = JSON.parse(line) as Push & Reply
  if (f.id) {
    waiting.get(f.id)?.(f)
    waiting.delete(f.id)
    return
  }
  const d = f.data
  if (f.event === 'document') {
    const same = d.canvas === state.canvas
    let ui: UI = same ? patchUI(state.ui, d.patch ?? {}) : d.ui
    if (d.attached) ui = same ? patchUI(d.ui, unsent) : d.ui
    if (!same) { unsent = {}; flying = null }
    set({
      requests: same ? state.requests : [], canvas: d.canvas, revision: d.revision, agent: d.agent, ui, live: true,
      doc: share(same ? state.doc : null, d.doc), changed: same ? (d.changed ?? []) : [],
    })
  } else if (f.event === 'request' && d.canvas === state.canvas) {
    const rest = state.requests.filter(r => !r.status && r.id !== d.request.id)
    set({ requests: [...rest, { ...d.request, log: d.log }] })
  } else if (f.event === 'progress') {
    set({ requests: state.requests.map(r => r.id === d.id ? { ...r, log: d.log } : r) })
  } else if (f.event === 'resolved') {
    set({ requests: state.requests.flatMap(r => r.id !== d.id ? [r] :
      r.kind === 'run' ? [{ ...r, status: d.status }] : []) })
  } else if (f.event === 'ui' && d.canvas === state.canvas) {
    set({ ui: patchUI(state.ui, d.patch) })
  }
}

export function connected() {
  // Replies to anything sent before the connection dropped won't come.
  if (flying && flying.canvas === state.canvas) unsent = joinUI(flying.patch, unsent)
  flying = null
  waiting.clear()
  set({ requests: [] })
  if (state.canvas) flush()
  void request('attach', {})
}

export const select = (selection: Selection | null) => act({ selection, lost: null }, true)

/** True while an exported file is open: there's no agent and nothing is saved. */
export const exported = () => state.canvas === 'export'

export function find(components: Component[], id: string): Component | undefined {
  for (const c of components) {
    if (c.id === id) return c
    if (c.type === 'tabs') {
      for (const t of c.tabs) {
        const inner = find(t.components, id)
        if (inner) return inner
      }
    }
  }
}

/** The tabs that must be active for a component to show. */
export function tabsAround(components: Component[], id: string): Record<string, string> | null {
  for (const c of components) {
    if (c.id === id) return {}
    if (c.type === 'tabs') {
      for (const t of c.tabs) {
        const inner = tabsAround(t.components, id)
        if (inner) return { [c.id]: t.id, ...inner }
      }
    }
  }
  return null
}

function viewers(components: Component[]): Component[] {
  return components.flatMap(c => (c.type === 'source' ? [c] : c.type === 'tabs' ? c.tabs.flatMap(t => viewers(t.components)) : []))
}

/** Shows a source line in the canvas's source viewer. False if it has none. */
export function openSource(ref: SourceRef): boolean {
  const all = viewers(state.doc?.components ?? [])
  const viewer = all.find(v => v.type === 'source' && v.path === ref.path) ?? all[0]
  if (!viewer) return false
  act({ code: { [viewer.id]: ref }, tabs: tabsAround(state.doc!.components, viewer.id) ?? {} }, true)
  requestAnimationFrame(() => document.getElementById(`c-${viewer.id}`)?.scrollIntoView({ block: 'nearest', behavior: motion() }))
  return true
}

export const motion = (): ScrollBehavior => (matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth')
