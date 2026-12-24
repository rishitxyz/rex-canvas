import { Component as ReactComponent, memo, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { Chart, Markdown, Sequence, Slider, Table, tabKeys } from './basics.tsx'
import { Graph } from './graph.tsx'
import { Requests } from './requests.tsx'
import { Inspector } from './inspector.tsx'
import { Preview } from './preview.tsx'
import { problems, report } from './report.ts'
import { Compare, Simulation } from './simulation.tsx'
import { Source } from './source.tsx'
import { act, connected, flush, get, motion, receive, select, set, useStore } from './store.ts'
import { applyTheme } from './theme.ts'
import type { Component, Tabs as TabsDoc } from './types.ts'


/** One broken component shouldn't take the canvas down. The agent hears about it. */
class Guard extends ReactComponent<{ c: Component; children: ReactNode }, { error?: Error }> {
  state: { error?: Error } = {}
  static getDerivedStateFromError(error: Error) { return { error } }
  componentDidCatch(error: Error) { problems(this.props.c.id, [error.message]) }
  componentDidUpdate(before: { c: Component }) {
    if (before.c !== this.props.c && this.state.error) { problems(this.props.c.id, []); this.setState({ error: undefined }) }
  }
  render() {
    return this.state.error ? <p className="empty" role="alert">Couldn’t draw {this.props.c.id}: {this.state.error.message}</p> : this.props.children
  }
}

const Tabs = memo(function Tabs({ c }: { c: TabsDoc }) {
  const wanted = useStore(s => s.ui.tabs?.[c.id])
  const active = c.tabs.find(t => t.id === wanted) ?? c.tabs[0]!
  const go = (id: string) => act({ tabs: { [c.id]: id } }, true)
  return (
    <>
      <div role="tablist" className="tabs" onKeyDown={e => tabKeys(e, c.tabs.map(t => t.id), active.id, go)}>
        {c.tabs.map(t => <button key={t.id} id={`tab-${t.id}`} role="tab" aria-selected={t === active} aria-controls={`panel-${c.id}`} tabIndex={t === active ? 0 : -1} onClick={() => go(t.id)}>{t.label}</button>)}
      </div>
      <div role="tabpanel" id={`panel-${c.id}`} aria-labelledby={`tab-${active.id}`} className="stack"><List components={active.components} key={active.id} /></div>
    </>
  )
})

function Body({ c }: { c: Component }) {
  switch (c.type) {
    case 'html': return <Preview c={c} />
    case 'markdown': return <Markdown text={c.text} />
    case 'graph': return <Graph c={c} />
    case 'sequence': return <Sequence c={c} />
    case 'source': return <Source c={c} />
    case 'tabs': return <Tabs c={c} />
    case 'slider': return <Slider c={c} />
    case 'simulation': return <Simulation c={c} />
    case 'compare': return <Compare c={c} />
    case 'chart': return <Chart c={c} />
    case 'table': return <Table c={c} />
  }
}

const Block = memo(function Block({ c }: { c: Component }) {
  const pointed = useStore(s => s.ui.highlight?.component === c.id && !s.ui.highlight.item)
  return (
    <section id={`c-${c.id}`} data-type={c.type} data-pointed={pointed} aria-label={c.title}>
      {c.title && <h2>{c.title}</h2>}
      <Guard c={c}><Body c={c} /></Guard>
    </section>
  )
})

const List = ({ components }: { components: Component[] }) => components.map(c => <Block key={c.id} c={c} />)

/** Points to a change out of view, rather than scrolling there. Once seen, it's done. */
function Below() {
  const changed = useStore(s => s.changed)
  const revision = useStore(s => s.revision)
  const [target, setTarget] = useState<HTMLElement | null>(null)
  useEffect(() => {
    const scroller = document.getElementById('page')!
    let unseen = changed
    const check = () => {
      const edge = scroller.getBoundingClientRect()
      const found = unseen.flatMap(id => document.getElementById(`c-${id}`) ?? [])
      const below = found.filter(e => e.getBoundingClientRect().top > edge.bottom - 60)
      unseen = below.map(e => e.id.slice(2))
      setTarget(below.find(e => e.ariaLabel) ?? below[0] ?? null)
    }
    check()
    scroller.addEventListener('scroll', check, { passive: true })
    return () => scroller.removeEventListener('scroll', check)
  }, [changed, revision])
  if (!target) return null
  return <button className="below" onClick={() => target.scrollIntoView({ block: 'start', behavior: motion() })}>{target.ariaLabel ? `Changed below: ${target.ariaLabel}` : 'Changed below'} ↓</button>
}

function App() {
  const doc = useStore(s => s.doc)
  const canvas = useStore(s => s.canvas)
  const revision = useStore(s => s.revision)
  const highlight = useStore(s => s.ui.highlight)
  const live = useStore(s => s.live)
  const page = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => { if (page.current) page.current.scrollTop = get().ui.scroll?.top ?? 0 }, [canvas])
  useEffect(() => {
    if (!doc) return
    document.title = doc.title
    // Report after drawing, so "rendered" means it's really there.
    if (live) void report(canvas, revision)
  }, [doc, canvas, revision, live])
  useEffect(() => {
    if (!highlight) return
    const e = document.getElementById(`c-${highlight.component}`)
    e?.scrollIntoView({ block: e.offsetHeight > innerHeight ? 'start' : 'nearest', behavior: motion() })
  }, [highlight?.nonce])
  useEffect(() => {
    const keys = (e: KeyboardEvent) => { if (e.key === 'Escape' && get().ui.selection) select(null) }
    addEventListener('keydown', keys)
    return () => removeEventListener('keydown', keys)
  }, [])

  // Pages get the whole pane when that's all there is, or all each tab has.
  const alone = (list: Component[]) => list.length === 1 && list[0]!.type === 'html'
  const c = doc?.components[0]
  const fill = !!doc && doc.components.length === 1 && (c!.type === 'html' || (c!.type === 'tabs' && c!.tabs.every(t => alone(t.components))))

  if (!doc) return <p className="empty waiting">Opening canvas…</p>
  return (
    <>
      <div id="page" data-fill={fill} ref={page} onScroll={e => act({ scroll: { top: e.currentTarget.scrollTop } })}>
        <header><h1>{doc.title}</h1>{live && <span className="aside">v{revision}</span>}{doc.notice && <p>{doc.notice}</p>}</header>
        <main className="stack">{doc.components.length ? <List components={doc.components} key={canvas} /> : <p className="empty">This canvas is empty.</p>}</main>
      </div>
      <Below />
      <Inspector />
      <Requests />
    </>
  )
}

const embedded = document.getElementById('document')
applyTheme({})
if (embedded) set({ canvas: 'export', revision: 1, doc: JSON.parse(embedded.textContent!) })
Object.assign(window, {
  canvasHost: {
    start(colors: { foreground?: string; background?: string } | null) { applyTheme(colors ?? {}); set({ colors: colors ?? {} }); connected() },
    connected, receive,
  },
})
addEventListener('pagehide', flush)
createRoot(document.getElementById('root')!).render(<App />)
