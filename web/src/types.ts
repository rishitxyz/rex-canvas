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
export type Component = Markdown | Graph | Sequence | Source | Tabs | Slider | Simulation | Compare | Chart | Table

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
  draft?: { text: string; open: boolean }
  scroll?: { top: number }
}
