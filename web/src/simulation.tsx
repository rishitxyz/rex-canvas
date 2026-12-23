import { memo, useEffect, useId, useMemo, useRef, useState } from 'react'
import { defaults, measure, simulate, type Model, type Packet, type Params, type Run } from './model.ts'
import { find, select, useStore } from './store.ts'
import type { Compare as CompareDoc, LiveParams, Simulation as SimulationDoc } from './types.ts'

/** Replaces each {"$ref": slider} with the slider's current value. */
function resolve(params: LiveParams, inputs: Record<string, number>): Partial<Params> {
  return Object.fromEntries(Object.entries(params).map(([k, v]) => [k, typeof v === 'object' ? inputs[v.$ref] : v]))
}

function useInputs(): Record<string, number> {
  const doc = useStore(s => s.doc)
  const set = useStore(s => s.ui.inputs)
  return useMemo(() => {
    const out: Record<string, number> = {}
    const visit = (list: NonNullable<typeof doc>['components']) => {
      for (const c of list) {
        if (c.type === 'slider') out[c.id] = set?.[c.id] ?? c.value
        if (c.type === 'tabs') c.tabs.forEach(t => visit(t.components))
      }
    }
    visit(doc?.components ?? [])
    return out
  }, [doc, set])
}

export function useWidth() {
  const ref = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(560)
  useEffect(() => {
    const watch = new ResizeObserver(([e]) => setWidth(Math.max(240, Math.round(e!.contentRect.width))))
    watch.observe(ref.current!)
    return () => watch.disconnect()
  }, [])
  return [ref, width] as const
}

const ms = (n: number) => (n >= 10_000 ? `${(n / 1000).toFixed(1)} s` : `${Math.round(n).toLocaleString('en-US')} ms`)
export const amount = (n: number, unit: 'ms' | 'packets') => (unit === 'ms' ? ms(n) : Math.round(n).toLocaleString('en-US'))
const words: Record<Packet['outcome'], string> = { ok: 'On time', late: 'Too late', lost: 'Lost in the network', dropped: 'Dropped by the full queue' }

function ticks(end: number, room: number) {
  const step = [5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10_000].find(s => end / s <= room / 64) ?? 20_000
  return Array.from({ length: Math.floor(end / step) + 1 }, (_, i) => i * step)
}

const describe = (k: Packet) => ({
  sentMs: Math.round(k.sent), arrivedMs: k.arrived === null ? null : Math.round(k.arrived),
  ...(k.released === null ? {} : { releasedMs: Math.round(k.released) }),
  usedMs: k.used === null ? null : Math.round(k.used), outOfOrder: k.overtaken, outcome: words[k.outcome],
})

/** Each packet's trip, drawn left to right in time across three stages. */
function Packets({ id, model, run }: { id: string; model: Model; run: Run }) {
  const [ref, width] = useWidth()
  const picked = useStore(s => (s.ui.selection?.component === id ? s.ui.selection.item : ''))
  const shown = run.packets.slice(0, 40)
  const end = Math.max(...shown.map(k => Math.max(k.used ?? 0, k.released ?? 0, k.arrived ?? 0, k.sent)))
  const [clock, setClock] = useState<number | null>(null)
  const [playing, setPlaying] = useState(false)
  useEffect(() => {
    if (!playing) return
    let last = performance.now(), frame = 0
    const tick = (now: number) => {
      const step = ((now - last) / 5000) * end
      last = now
      setClock(t => {
        const next = (t ?? 0) + step
        if (next < end) return next
        setPlaying(false)
        return null
      })
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [playing, end])

  const names = model === 'jitter-buffer' ? ['Sent', 'Arrives', 'Plays'] : ['Sent', 'Arrives', 'App gets it']
  const left = 74, right = 12, lanes = [22, 98, 174], bottom = 204
  const x = (t: number) => left + (t / (end || 1)) * (width - left - right)
  const now = clock ?? Infinity
  const pick = (k: Packet) => select({ component: id, item: `packet-${k.seq}`, label: `Packet ${k.seq}`, data: describe(k) })
  const chosen = shown.find(k => `packet-${k.seq}` === picked)

  return (
    <div ref={ref}>
      <svg className="packets" width={width} height={bottom + 18} role="group" tabIndex={0}
        aria-label={`Paths of the first ${shown.length} packets. Use the left and right arrow keys to step through them.`}
        onKeyDown={e => {
          const by = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0
          if (!by) return
          e.preventDefault()
          pick(shown[Math.max(0, Math.min(shown.length - 1, chosen ? shown.indexOf(chosen) + by : 0))]!)
        }}>
        {ticks(end, width).map(t => (
          <g key={t}><line x1={x(t)} x2={x(t)} y1={lanes[0]} y2={bottom - 8} className="grid" /><text x={x(t)} y={bottom + 10} className="tick" textAnchor="middle">{t}</text></g>
        ))}
        {names.map((n, i) => <g key={n}><line x1={left} x2={width - right} y1={lanes[i]} y2={lanes[i]} className="lane" /><text x={0} y={lanes[i]! + 4} className="lane-name">{n}</text></g>)}
        {shown.map(k => {
          const second = k.arrived, third = model === 'jitter-buffer' ? k.used : k.released
          const look = k.outcome === 'lost' ? 'lost' : k.outcome === 'late' && model === 'jitter-buffer' ? 'late' : k.overtaken ? 'overtaken' : 'ok'
          const on = k === chosen
          const at = (t: number | null) => t !== null && t <= now
          return (
            <g key={k.seq} className="packet" data-look={look} data-on={on} data-waiting={!at(k.sent)} onClick={() => pick(k)}>
              <title>{`Packet ${k.seq}: ${words[look === 'late' ? 'late' : k.outcome]}${k.overtaken ? ', out of order' : ''}`}</title>
              {second !== null && at(second) && <line x1={x(k.sent)} y1={lanes[0]} x2={x(second)} y2={lanes[1]} />}
              {second !== null && third !== null && at(third) && <line x1={x(second)} y1={lanes[1]} x2={x(third)} y2={lanes[2]} />}
              {second !== null && <line className="hit" x1={x(k.sent)} y1={lanes[0]} x2={x(second)} y2={lanes[1]} />}
              {second !== null && third !== null && <line className="hit" x1={x(second)} y1={lanes[1]} x2={x(third)} y2={lanes[2]} />}
              <circle cx={x(k.sent)} cy={lanes[0]} r={3} />
              {second === null && at(k.sent) && <Cross x={x(k.sent)} y={lanes[0]! + 14} />}
              {second !== null && at(second) && (look === 'late' ? <Cross x={x(second)} y={lanes[1]!} /> : <circle cx={x(second)} cy={lanes[1]} r={look === 'overtaken' ? 4.5 : 3} />)}
              {third !== null && at(third) && <circle cx={x(third)} cy={lanes[2]} r={3} />}
              {clock !== null && [[k.sent, second, 0], [second, third, 1]].map(([a, b, i]) => a != null && b != null && now > a && now < b &&
                <circle key={i} className="moving" r={4} cx={x(now)} cy={lanes[i!]! + (lanes[i! + 1]! - lanes[i!]!) * ((now - a) / (b - a))} />)}
            </g>
          )
        })}
        {clock !== null && <line x1={x(clock)} x2={x(clock)} y1={8} y2={bottom - 8} className="now" />}
        <text x={0} y={bottom + 10} className="tick">ms</text>
      </svg>
      <div className="player">
        <button onClick={() => { if (!playing && clock === null) setClock(0); setPlaying(!playing) }}>{playing ? 'Pause' : 'Play'}</button>
        <input type="range" min={0} max={end} step={1} value={clock ?? end} aria-label="Time" aria-valuetext={ms(clock ?? end)}
          onChange={e => { setPlaying(false); setClock(+e.target.value >= end ? null : +e.target.value) }} />
        <output>{ms(clock ?? end)}</output>
      </div>
      <div className="legend">
        <span><i className="dot" data-look="ok" />In order</span>
        {shown.some(k => k.overtaken) && <span><i className="dot" data-look="overtaken" />Out of order</span>}
        {model === 'jitter-buffer' && shown.some(k => k.outcome === 'late') && <span><i className="x" data-look="late" />Too late to play</span>}
        {shown.some(k => k.outcome === 'lost') && <span><i className="x" data-look="lost" />Lost</span>}
        {run.packets.length > shown.length && <span className="aside">First {shown.length} of {run.packets.length}</span>}
      </div>
    </div>
  )
}

const Cross = ({ x, y }: { x: number; y: number }) => <path className="cross" d={`M${x - 4},${y - 4} l8,8 m0,-8 l-8,8`} />

/** How full the queue is over time, against what it can hold. */
function Queue({ run, params, top, end, name }: { run: Run; params: Params; top: number; end: number; name: string }) {
  const [ref, width] = useWidth()
  const [hover, setHover] = useState<number | null>(null)
  const clip = useId()
  const left = 40, right = 10, high = 14, low = 132
  const x = (t: number) => left + (t / (end || 1)) * (width - left - right)
  const y = (n: number) => low - (n / top) * (low - high)
  const line = useMemo(() => {
    // One point per pixel is all that shows. Keep the highest in each.
    const best = new Map<number, number>()
    for (const d of run.depth) { const px = Math.round(x(d.t)); best.set(px, Math.max(best.get(px) ?? 0, d.n)) }
    return [...best].sort((a, b) => a[0] - b[0])
  }, [run, width, top, end])
  const path = line.map(([px, n], i) => `${i ? 'L' : 'M'}${px},${y(n)}`).join('')
  const near = hover === null ? null : line.reduce((a, b) => (Math.abs(b[0] - hover) < Math.abs(a[0] - hover) ? b : a), line[0]!)
  const time = near ? ((near[0] - left) / (width - left - right)) * end : 0
  const drops = run.packets.filter(k => k.outcome === 'dropped')
  const steps = [0, 0.5, 1].map(f => Math.round(f * top))
  return (
    <div ref={ref} className="plot">
      <svg width={width} height={low + 24} role="img" aria-label={`${name}: queue depth over time. Holds ${params.capacity}. ${drops.length} chunks dropped.`}
        onPointerMove={e => setHover(e.nativeEvent.offsetX)} onPointerLeave={() => setHover(null)}>
        <clipPath id={clip}><rect x={left} y={0} width={width - left - right} height={low} /></clipPath>
        {params.stall > 0 && <g clipPath={`url(#${clip})`}><rect className="stall" x={x(params.stallAt)} width={x(params.stallAt + params.stall) - x(params.stallAt)} y={high} height={low - high} />
          <text x={x(params.stallAt) + 5} y={high + 12} className="tick">Consumer stalled</text></g>}
        {steps.map(n => <g key={n}><line x1={left} x2={width - right} y1={y(n)} y2={y(n)} className="grid" /><text x={left - 6} y={y(n) + 4} textAnchor="end" className="tick">{n}</text></g>)}
        {ticks(end, width).map(t => <text key={t} x={x(t)} y={low + 15} className="tick" textAnchor="middle">{t >= 1000 ? `${t / 1000} s` : t}</text>)}
        <path d={`${path} L${line.at(-1)![0]},${low} L${line[0]![0]},${low} Z`} className="area" />
        <path d={path} className="line" />
        <line x1={left} x2={width - right} y1={y(params.capacity)} y2={y(params.capacity)} className="limit" />
        <text x={width - right} y={y(params.capacity) - 5} textAnchor="end" className="limit-name">Holds {params.capacity}</text>
        {near && <g><line x1={near[0]} x2={near[0]} y1={high} y2={low} className="now" /><circle cx={near[0]} cy={y(near[1])} r={4} className="end" /></g>}
      </svg>
      {near && <div className="tip" style={{ left: Math.min(near[0] + 10, width - 130) }}><b>{near[1]} waiting</b>{ms(time)}</div>}
    </div>
  )
}

/** Each packet's extra delay against how long playback was willing to wait. */
function Lateness({ run, params, top, name }: { run: Run; params: Params; top: number; name: string }) {
  const [ref, width] = useWidth()
  const [hover, setHover] = useState<Packet | null>(null)
  const left = 40, right = 78, high = 12, low = 112
  const x = (seq: number) => left + ((seq + 0.5) / run.packets.length) * (width - left - right)
  const y = (n: number) => low - (n / top) * (low - high)
  return (
    <div ref={ref} className="plot">
      <svg width={width} height={low + 24} role="img" aria-label={`${name}: each packet's extra delay against a ${params.buffer} ms buffer`}
        onPointerMove={e => setHover(run.packets[Math.max(0, Math.min(run.packets.length - 1, Math.floor(((e.nativeEvent.offsetX - left) / (width - left - right)) * run.packets.length)))]!)}
        onPointerLeave={() => setHover(null)}>
        {[0, top / 2, top].map(n => <g key={n}><line x1={left} x2={width - right} y1={y(n)} y2={y(n)} className="grid" /><text x={left - 6} y={y(n) + 4} textAnchor="end" className="tick">{Math.round(n)}</text></g>)}
        <line x1={left} x2={width - right} y1={y(params.buffer)} y2={y(params.buffer)} className="limit" />
        <text x={width - right + 6} y={y(params.buffer) + 4} className="limit-name">Buffer {Math.round(params.buffer)} ms</text>
        {run.packets.map(k => k.outcome === 'lost' ? null : k.outcome === 'late'
          ? <g key={k.seq} className="packet" data-look="late"><Cross x={x(k.seq)} y={y(k.extra)} /></g>
          : <circle key={k.seq} cx={x(k.seq)} cy={y(k.extra)} r={3.5} className="end" />)}
        {hover && <line x1={x(hover.seq)} x2={x(hover.seq)} y1={high} y2={low} className="now" />}
        <text x={left} y={low + 16} className="tick">Packet 0</text>
        <text x={width - right} y={low + 16} textAnchor="end" className="tick">{run.packets.length - 1}</text>
      </svg>
      {hover && <div className="tip" style={{ left: Math.min(x(hover.seq) + 10, width - 150) }}><b>+{ms(hover.extra)}</b>Packet {hover.seq}: {words[hover.outcome].toLowerCase()}</div>}
    </div>
  )
}

const depthTop = (all: { run: Run; params: Params }[]) => {
  const most = Math.max(...all.map(v => Math.max(v.params.capacity, ...v.run.depth.map(d => d.n))))
  const step = [10, 20, 40, 50, 100, 200, 400, 500, 1000, 2000].find(s => most * 1.08 <= s * 4) ?? 4000
  return Math.ceil((most * 1.08) / step) * step
}

export const Simulation = memo(function Simulation({ c }: { c: SimulationDoc }) {
  const inputs = useInputs()
  const params = useMemo(() => ({ ...defaults, ...resolve(c.params, inputs) }), [c.params, inputs])
  const run = useMemo(() => simulate(c.model, params), [c.model, params])
  const queue = c.view === 'queue'
  return (
    <>
      {c.text && <p>{c.text}</p>}
      <dl className="metrics">
        {measure(c.model, run, params.interval).map(m => <div key={m.id} data-metric={m.id}><dt>{m.label}</dt><dd>{amount(m.value, m.unit)}</dd></div>)}
      </dl>
      {queue ? <Queue run={run} params={params} top={depthTop([{ run, params }])} end={run.end} name="Simulation" /> : <Packets id={c.id} model={c.model} run={run} />}
    </>
  )
})

export const Compare = memo(function Compare({ c }: { c: CompareDoc }) {
  const base = useStore(s => find(s.doc?.components ?? [], c.of)) as SimulationDoc
  const inputs = useInputs()
  const all = useMemo(() => c.variants.map(v => {
    const params = { ...defaults, ...resolve(base.params, inputs), ...resolve(v.params, inputs) }
    const run = simulate(base.model, params)
    return { ...v, params, run, metrics: measure(base.model, run, params.interval) }
  }), [c.variants, base, inputs])
  const names = [...new Map(all.flatMap(v => v.metrics.map(m => [m.id, m]))).values()]
  const first = all[0]!, last = all.at(-1)!
  const end = Math.max(...all.map(v => v.run.end))
  const slowest = Math.max(20, ...all.flatMap(v => [v.params.buffer, ...v.run.packets.map(k => k.extra)]))
  const top = Math.ceil((slowest * 1.12) / 20) * 20
  const value = (v: (typeof all)[number], id: string) => v.metrics.find(m => m.id === id)?.value ?? 0
  return (
    <>
      {c.text && <p>{c.text}</p>}
      <table className="compare">
        <thead><tr><th scope="col"><span className="sr">Measure</span></th>{all.map(v => <th key={v.id} scope="col">{v.label}</th>)}<th scope="col">Change</th></tr></thead>
        <tbody>{names.map(m => {
          const d = value(last, m.id) - value(first, m.id)
          return <tr key={m.id} data-metric={m.id}><th scope="row">{m.label}</th>{all.map(v => <td key={v.id}>{amount(value(v, m.id), m.unit)}</td>)}
            <td data-good={d === 0 ? undefined : d < 0}>{Math.round(d) === 0 ? 'Same' : `${d > 0 ? '+' : '−'}${amount(Math.abs(d), m.unit)} ${d < 0 ? 'better' : 'worse'}`}</td></tr>
        })}</tbody>
      </table>
      {all.map(v => (
        <figure key={v.id}><figcaption>{v.label}</figcaption>
          {base.model === 'ordered-queue'
            ? <Queue run={v.run} params={v.params} top={depthTop(all)} end={end} name={v.label} />
            : <Lateness run={v.run} params={v.params} top={top} name={v.label} />}
        </figure>
      ))}
      {!!c.assumptions?.length && <div className="assumptions"><h3>What this assumes</h3><ul>{c.assumptions.map(a => <li key={a}>{a}</li>)}</ul></div>}
    </>
  )
})
