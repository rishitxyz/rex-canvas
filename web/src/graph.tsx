import dagre from '@dagrejs/dagre'
import { BaseEdge, EdgeLabelRenderer, Handle, Position, ReactFlow, ReactFlowProvider, useReactFlow, type EdgeProps, type NodeProps, type Viewport } from '@xyflow/react'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { act, get, motion, select, useStore } from './store.ts'
import type { Edge, Graph as GraphDoc, Item, View } from './types.ts'

type Point = { x: number; y: number }
type NodeData = { item: Item; selected: boolean; pointed: boolean; fresh: boolean }
type EdgeData = { edge: Edge; points: Point[]; label: Point; selected: boolean }

const width = 168
// Leaves room for the buttons in the corner.
const margin = { padding: { x: '16px', top: '16px', bottom: '48px' }, maxZoom: 1.1 } as const
const wrap = (s: string, chars: number) => Math.max(1, Math.ceil(s.length / chars))
const height = (n: Item) => 24 + 18 * wrap(n.label, 19)

function layout(c: GraphDoc) {
  const g = new dagre.graphlib.Graph({ multigraph: true })
  g.setGraph({ rankdir: c.direction === 'right' ? 'LR' : 'TB', nodesep: 34, ranksep: 38, edgesep: 22, marginx: 12, marginy: 12 })
  g.setDefaultEdgeLabel(() => ({}))
  for (const n of c.nodes) g.setNode(n.id, { width, height: height(n) })
  for (const e of c.edges) {
    const text = e.label ?? ''
    g.setEdge(e.from, e.to, text ? { width: Math.min(130, text.length * 6.4 + 12), height: 15 * wrap(text, 19) + 4, labelpos: 'c' } : { width: 0, height: 0 }, e.id)
  }
  dagre.layout(g)
  const at = new Map(c.nodes.map(n => { const p = g.node(n.id); return [n.id, { x: p.x - p.width / 2, y: p.y - p.height / 2 }] as const }))
  const routes = new Map(c.edges.map(e => {
    const r = g.edge(e.from, e.to, e.id) as { points: Point[]; x?: number; y?: number }
    const mid = r.points[Math.floor(r.points.length / 2)]!
    return [e.id, { points: r.points, label: { x: r.x ?? mid.x, y: r.y ?? mid.y } }] as const
  }))
  return { at, routes }
}

const Node = memo(function Node({ data }: NodeProps & { data: NodeData }) {
  const { item, selected, pointed, fresh } = data
  return (
    <div className="node" data-kind={item.kind ?? 'service'} data-selected={selected} data-pointed={pointed} data-fresh={fresh}>
      <Handle type="target" position={Position.Top} isConnectable={false} />
      {item.label}
      <Handle type="source" position={Position.Bottom} isConnectable={false} />
    </div>
  )
})

/** Follows the route the layout chose, which goes around nodes. */
function curve(points: Point[]) {
  const [a, ...rest] = points
  let d = `M${a!.x},${a!.y}`
  for (let i = 0; i < rest.length - 1; i++) {
    const p = rest[i]!, q = rest[i + 1]!
    const end = i === rest.length - 2 ? q : { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 }
    d += ` Q${p.x},${p.y} ${end.x},${end.y}`
  }
  if (rest.length === 1) d += ` L${rest[0]!.x},${rest[0]!.y}`
  return d
}

const Route = memo(function Route({ id, data }: EdgeProps & { data: EdgeData }) {
  const { edge, points, label, selected } = data
  const kind = edge.kind ?? 'normal'
  return (
    <>
      <BaseEdge id={id} path={curve(points)} className="route" data-kind={kind} data-selected={selected} markerEnd={`url(#arrow-${kind})`} interactionWidth={18} />
      {edge.label && (
        <EdgeLabelRenderer>
          <div className="route-label" data-kind={kind} data-selected={selected} style={{ transform: `translate(-50%,-50%) translate(${label.x}px,${label.y}px)` }}>{edge.label}</div>
        </EdgeLabelRenderer>
      )}
    </>
  )
})

const nodeTypes = { item: Node }
const edgeTypes = { route: Route }

function Flow({ c }: { c: GraphDoc }) {
  const flow = useReactFlow()
  const selection = useStore(s => (s.ui.selection?.component === c.id ? s.ui.selection.item : ''))
  const pointed = useStore(s => (s.ui.highlight?.component === c.id ? s.ui.highlight : undefined))
  const saved = useStore(s => s.ui.views?.[c.id])
  const placed = useMemo(() => layout(c), [c])

  // A new node moves the others in the layout. Shift everything so the selected
  // node, or failing that the first one still here, stays where it was.
  const before = useRef<Map<string, Point> | null>(null)
  const known = useRef(new Set(c.nodes.map(n => n.id)))
  const shift = useMemo(() => {
    const view = get().ui.views?.[c.id]
    const base = { x: view?.dx ?? 0, y: view?.dy ?? 0 }
    const old = before.current
    if (!old) return base
    const anchor = [selection, ...c.nodes.map(n => n.id)].find(id => old.has(id) && placed.at.has(id))
    if (!anchor) return base
    return { x: old.get(anchor)!.x - placed.at.get(anchor)!.x, y: old.get(anchor)!.y - placed.at.get(anchor)!.y }
    // Selecting a node must not move the graph, so selection isn't a dependency.
  }, [placed])

  const move = useCallback((p: Point) => ({ x: p.x + shift.x, y: p.y + shift.y }), [shift])
  const nodes = useMemo(() => c.nodes.map(item => ({
    id: item.id, type: 'item', position: move(placed.at.get(item.id)!), width, height: height(item),
    ariaLabel: item.label,
    data: { item, selected: selection === item.id, pointed: pointed?.item === item.id, fresh: !known.current.has(item.id) },
  })), [c, placed, move, selection, pointed])
  const edges = useMemo(() => c.edges.map(edge => {
    const r = placed.routes.get(edge.id)!
    return { id: edge.id, source: edge.from, target: edge.to, type: 'route', ariaLabel: `${edge.from} to ${edge.to}${edge.label ? `, ${edge.label}` : ''}`,
      data: { edge, points: r.points.map(move), label: move(r.label), selected: selection === edge.id } }
  }), [c, placed, move, selection])

  const save = useCallback((v: Viewport) => {
    const view: View = { x: v.x, y: v.y, zoom: v.zoom, dx: shift.x, dy: shift.y }
    act({ views: { [c.id]: view } })
  }, [c.id, shift])

  const frame = useRef<HTMLDivElement>(null)
  const [hidden, setHidden] = useState(0)
  useLayoutEffect(() => {
    const first = before.current === null
    before.current = new Map([...placed.at].map(([id, p]) => [id, move(p)]))
    if (!first && saved && (saved.dx !== shift.x || saved.dy !== shift.y)) save(flow.getViewport())
    if (first) return
    // The view stays put, so say when some of what's new is outside it.
    const v = flow.getViewport(), box = frame.current!.getBoundingClientRect()
    setHidden(c.nodes.filter(n => {
      if (known.current.has(n.id)) return false
      const p = move(placed.at.get(n.id)!), x = p.x * v.zoom + v.x, y = p.y * v.zoom + v.y
      return x < 0 || y < 0 || x + width * v.zoom > box.width || y + height(n) * v.zoom > box.height
    }).length)
    known.current = new Set(c.nodes.map(n => n.id))
  }, [placed, move])

  // Until the user moves the graph, keep it fitted as the pane changes size.
  useEffect(() => {
    const watch = new ResizeObserver(() => requestAnimationFrame(() => { if (!get().ui.views?.[c.id]) void flow.fitView(margin) }))
    watch.observe(frame.current!)
    return () => watch.disconnect()
  }, [c.id])

  // An agent can point at a node that's out of view. Move only as far as needed.
  useEffect(() => {
    if (!pointed?.item || !placed.at.has(pointed.item)) return
    const p = move(placed.at.get(pointed.item)!)
    void flow.setCenter(p.x + width / 2, p.y + 20, { zoom: flow.getZoom(), duration: motion() === 'smooth' ? 350 : 0 })
  }, [pointed?.nonce])

  const label = (id: string) => c.nodes.find(n => n.id === id)?.label ?? id
  const pick = (item: string, text: string) => select(selection === item ? null : { component: c.id, item, label: text })

  const fit = () => { setHidden(0); act({ views: { [c.id]: null } }); void flow.fitView(margin) }

  return (
    <ReactFlow
      ref={frame}
      nodes={nodes} edges={edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes}
      defaultViewport={saved} fitView={!saved} fitViewOptions={margin}
      minZoom={0.25} maxZoom={2.5} nodesDraggable={false} nodesConnectable={false} elementsSelectable
      zoomOnScroll={false} preventScrolling={false} zoomOnDoubleClick={false} zoomActivationKeyCode="Meta"
      proOptions={{ hideAttribution: true }}
      onKeyDown={e => {
        // React Flow only runs its click handlers for the mouse.
        if (e.key !== 'Enter' && e.key !== ' ') return
        const part = (e.target as HTMLElement).closest<HTMLElement>('.react-flow__node, .react-flow__edge')
        const edge = c.edges.find(x => x.id === part?.dataset.id)
        if (!part) return
        e.preventDefault()
        if (edge) pick(edge.id, edge.label ?? `${label(edge.from)} → ${label(edge.to)}`)
        else pick(part.dataset.id!, label(part.dataset.id!))
      }}
      onNodeClick={(_, n) => pick(n.id, label(n.id))}
      onEdgeClick={(_, e) => pick(e.id, (e.data as EdgeData).edge.label ?? `${label(e.source)} → ${label(e.target)}`)}
      onMoveEnd={(event, v) => { if (event) save(v) }}
    >
      <svg width="0" height="0" aria-hidden>
        <defs>
          {['normal', 'retry', 'failure'].map(k => (
            <marker key={k} id={`arrow-${k}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M0,1 L9,5 L0,9 Z" className={`arrow-${k}`} />
            </marker>
          ))}
        </defs>
      </svg>
      <div className="graph-tools nodrag nopan" role="group" aria-label="Zoom">
        <button onClick={() => void flow.zoomOut().then(() => save(flow.getViewport()))} aria-label="Zoom out">−</button>
        <button onClick={() => void flow.zoomIn().then(() => save(flow.getViewport()))} aria-label="Zoom in">+</button>
        <button className={hidden ? 'primary' : undefined} onClick={fit}>{hidden ? `Fit ${hidden} new` : 'Fit'}</button>
      </div>
    </ReactFlow>
  )
}

export const Graph = memo(function Graph({ c }: { c: GraphDoc }) {
  if (!c.nodes.length) return <p className="empty">This graph has no nodes yet.</p>
  const kinds = new Set(c.edges.map(e => e.kind ?? 'normal'))
  return (
    <>
      <div className="graph"><ReactFlowProvider><Flow c={c} /></ReactFlowProvider></div>
      {(kinds.has('retry') || kinds.has('failure')) && (
        <div className="legend">
          <span><i className="key" data-kind="normal" />Normal</span>
          {kinds.has('retry') && <span><i className="key" data-kind="retry" />Retry</span>}
          {kinds.has('failure') && <span><i className="key" data-kind="failure" />Failure</span>}
        </div>
      )}
    </>
  )
})
