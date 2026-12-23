import type { Model, Params } from './model.ts'

export type SourceRef = { path: string; line: number; end?: number }
export type Kind = 'normal' | 'retry' | 'failure'
export type Item = { id: string; label: string; text?: string; details?: string; kind?: string; source?: SourceRef }
export type Edge = { id: string; from: string; to: string; label?: string; text?: string; kind?: Kind; source?: SourceRef }
export type Live = number | { $ref: string }
export type LiveParams = Partial<Record<keyof Params, Live>>

type Base = { id: string; title?: string }
export type Markdown = Base & { type: 'markdown'; text: string }
export type Graph = Base & { type: 'graph'; direction?: 'down' | 'right'; nodes: Item[]; edges: Edge[] }
export type Message = Item & { from: string; to: string }
export type Sequence = Base & { type: 'sequence'; actors: Item[]; messages: Message[] }
export type Source = Base & { type: 'source'; path: string; line?: number; end?: number }
export type Tabs = Base & { type: 'tabs'; tabs: { id: string; label: string; components: Component[] }[] }
export type Slider = Base & { type: 'slider'; label: string; text?: string; unit?: string; min: number; max: number; step?: number; value: number }
export type Simulation = Base & { type: 'simulation'; text?: string; model: Model; view?: 'packets' | 'queue'; params: LiveParams }
export type Compare = Base & { type: 'compare'; text?: string; of: string; variants: { id: string; label: string; params: LiveParams }[]; assumptions?: string[] }
export type Chart = Base & { type: 'chart'; variant?: 'line' | 'bar'; unit?: string; labels?: string[]; data: (number | null | { name: string; values: (number | null)[] })[] }
export type Table = Base & { type: 'table'; columns: string[]; rows: (string | number | boolean | null)[][] }
export type Html = Base & { type: 'html'; path: string; width?: number; height?: number }
export type Component = Html | Markdown | Graph | Sequence | Source | Tabs | Slider | Simulation | Compare | Chart | Table

export type SourceText = { text: string; start?: number; language?: string }
export type Doc = { title: string; notice?: string; components: Component[]; sources?: Record<string, SourceText> }

export type Selection = { component: string; item: string; label?: string; data?: Record<string, unknown> }
export type View = { x: number; y: number; zoom: number; dx: number; dy: number }
export type UI = {
  selection?: Selection
  lost?: Selection & { revision: number }
  highlight?: { component: string; item: string; nonce: number }
  tabs?: Record<string, string>
  inputs?: Record<string, number>
  views?: Record<string, View>
  code?: Record<string, SourceRef>
  open?: Record<string, boolean>
  draft?: { text: string; open: boolean; sends?: boolean }
  notes?: Record<string, Note>
  edits?: Record<string, Record<string, Edit>>
  picking?: Record<string, boolean>
  sizes?: Record<string, number>
  scroll?: { top: number }
}

// ---- Pages

/** What it takes to find an element again after the file changed. */
export type Ref = { item: string; tag: string; id: string; classes: string[]; text: string; near: string }
export type Info = {
  ref: Ref; element: string
  /** The number of the closest element that's in the file, and whether that's this one. */
  rc: number; own: boolean
  styles: Record<string, string>; width: number; height: number
  path: { item: string; label: string }[]
  alike: number
  rules: { style: number; selector: string; nth: number; sets: string[] }[]
}
export type Place = { scroll: Record<string, [number, number]>; values: Record<string, { value: string; checked: boolean }> }
export type FromFrame =
  | { type: 'ready' } | { type: 'loaded' } | { type: 'escape' }
  | { type: 'select'; info: Info } | { type: 'found'; found: Record<string, Info | null>; fresh: boolean }
  | { type: 'problem'; text: string } | { type: 'place'; place: Place }
export type ToFrame =
  | { type: 'change'; styles: [number, string][]; attrs: [number, Record<string, string>, Record<string, string>][] }
  | { type: 'flash'; selector: string }
  | { type: 'sync'; fresh: boolean; picking: boolean; zoom: number; place?: Place; notes: { key: string; n: number }[]; refs: { key: string; ref: Ref }[]; edits: { key: string; changes: Record<string, string> }[] }

/** What the canvas keeps about an element, and tells the agent. */
export type ElementData = {
  element: string; text: string; source?: SourceRef; generated?: true; size: { width: number; height: number }
  styles: Record<string, string>; rules: { selector: string; source?: SourceRef; sets?: string[] }[]; alike?: number
  ref: Ref; path: { item: string; label: string }[]
}
export type Note = Selection & { text: string }
export type Edit = { label?: string; data: ElementData; changes: Record<string, { from: string; to: string }>; sent?: number }
