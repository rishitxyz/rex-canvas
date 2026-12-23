import { BarChart, LineChart } from 'echarts/charts'
import { GridComponent, LegendComponent, TooltipComponent } from 'echarts/components'
import * as echarts from 'echarts/core'
import { SVGRenderer } from 'echarts/renderers'
import MarkdownIt from 'markdown-it'
import { memo, useEffect, useMemo, useRef, type KeyboardEvent } from 'react'
import { act, select, useStore } from './store.ts'
import { tokens } from './theme.ts'
import type { Chart as ChartDoc, Sequence as SequenceDoc, Slider as SliderDoc, Table as TableDoc } from './types.ts'

echarts.use([BarChart, LineChart, GridComponent, LegendComponent, TooltipComponent, SVGRenderer])

// Raw HTML in a document stays text, and links to scripts are dropped.
const markdown = new MarkdownIt({ html: false, linkify: false })
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const html = useMemo(() => markdown.render(text), [text])
  return <div className="prose" dangerouslySetInnerHTML={{ __html: html }} />
})

export const Slider = memo(function Slider({ c }: { c: SliderDoc }) {
  const value = useStore(s => s.ui.inputs?.[c.id] ?? c.value)
  const show = `${value.toLocaleString('en-US')}${c.unit ? ` ${c.unit}` : ''}`
  return (
    <div className="slider">
      <label htmlFor={`input-${c.id}`}>{c.label}</label>
      <input id={`input-${c.id}`} type="range" min={c.min} max={c.max} step={c.step ?? 1} value={value} aria-valuetext={show}
        style={{ '--fill': `${((value - c.min) / (c.max - c.min)) * 100}%` } as React.CSSProperties}
        onChange={e => act({ inputs: { [c.id]: +e.target.value } })} />
      <output htmlFor={`input-${c.id}`}>{show}</output>
      {c.text && <p>{c.text}</p>}
    </div>
  )
})

export const Sequence = memo(function Sequence({ c }: { c: SequenceDoc }) {
  const picked = useStore(s => (s.ui.selection?.component === c.id ? s.ui.selection.item : ''))
  const pointed = useStore(s => (s.ui.highlight?.component === c.id ? s.ui.highlight.item : ''))
  const n = c.actors.length
  const at = (id: string) => c.actors.findIndex(a => a.id === id)
  return (
    <div className="scroller">
      <div className="sequence" style={{ minWidth: n * 104 }}>
        <div className="actors">{c.actors.map(a => <div key={a.id}>{a.label}</div>)}</div>
        <div className="messages">
          {c.actors.map((a, i) => <i key={a.id} className="life" style={{ left: `${((i + 0.5) / n) * 100}%` }} />)}
          {c.messages.map(m => {
            const from = at(m.from), to = at(m.to), self = from === to
            const lo = Math.min(from, to), span = Math.max(1, Math.abs(to - from))
            return (
              <button key={m.id} className="message" data-kind={m.kind ?? 'normal'} aria-pressed={picked === m.id} data-pointed={pointed === m.id}
                onClick={() => select(picked === m.id ? null : { component: c.id, item: m.id, label: m.label })}>
                <span style={{ marginLeft: `${((lo + 0.5) / n) * 100}%`, width: self ? `${Math.min(1, n - lo - 0.5) / n * 100}%` : `${(span / n) * 100}%` }} data-way={self ? 'self' : to > from ? 'right' : 'left'}>
                  <b>{m.label}</b><i className="arrow" />
                </span>
                <span className="sr">, {c.actors[from]?.label} to {c.actors[to]?.label}</span>
              </button>
            )
          })}
        </div>
      </div>
    </div>
  )
})

const numeric = (v: unknown) => typeof v === 'number' || (typeof v === 'string' && /^[-+$€£]?[\d,.]+\s?(%|ms|s|[KMG]?B|x)?$/.test(v))

export const Table = memo(function Table({ c }: { c: TableDoc }) {
  const picked = useStore(s => (s.ui.selection?.component === c.id ? s.ui.selection.item : ''))
  const pointed = useStore(s => (s.ui.highlight?.component === c.id ? s.ui.highlight.item : ''))
  if (!c.rows.length) return <p className="empty">This table has no rows.</p>
  const right = c.columns.map((_, i) => c.rows.every(r => r[i] === null || numeric(r[i])))
  const pick = (i: number) => select(picked === String(i + 1) ? null : { component: c.id, item: String(i + 1), label: String(c.rows[i]![0]) })
  const keys = (e: KeyboardEvent<HTMLTableRowElement>, i: number) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(i) }
    const row = e.key === 'ArrowDown' ? e.currentTarget.nextElementSibling : e.key === 'ArrowUp' ? e.currentTarget.previousElementSibling : null
    if (row) { e.preventDefault(); (row as HTMLElement).focus() }
  }
  return (
    <div className="scroller">
      <table className="data">
        <thead><tr>{c.columns.map((h, i) => <th key={i} scope="col" data-right={right[i]}>{h}</th>)}</tr></thead>
        <tbody>{c.rows.map((r, i) => (
          <tr key={i} tabIndex={0} aria-selected={picked === String(i + 1)} data-pointed={pointed === String(i + 1)} onClick={() => pick(i)} onKeyDown={e => keys(e, i)}>
            {r.map((v, j) => <td key={j} data-right={right[j]}>{v === null ? '–' : String(v)}</td>)}
          </tr>))}</tbody>
      </table>
    </div>
  )
})

export const Chart = memo(function Chart({ c }: { c: ChartDoc }) {
  const ref = useRef<HTMLDivElement>(null)
  const colors = useStore(s => s.colors)
  const series = useMemo(() => {
    const named = typeof c.data[0] === 'object' && c.data[0] !== null
    return named ? (c.data as { name: string; values: (number | null)[] }[]) : [{ name: c.title ?? c.id, values: c.data as (number | null)[] }]
  }, [c])
  const count = Math.max(0, ...series.map(s => s.values.length))
  useEffect(() => {
    if (!count) return
    const t = tokens()
    const chart = echarts.init(ref.current!, null, { renderer: 'svg' })
    const text = { color: t.muted, fontFamily: t.font, fontSize: 11 }
    chart.setOption({
      animation: false, color: t.series, textStyle: text,
      grid: { left: 8, right: 14, top: series.length > 1 ? 34 : 14, bottom: 6, containLabel: true },
      legend: series.length > 1 ? { top: 0, left: 0, icon: 'circle', itemWidth: 8, itemHeight: 8, textStyle: text } : undefined,
      tooltip: { trigger: 'axis', backgroundColor: t.raised, borderColor: t.line, textStyle: { ...text, color: t.ink, fontSize: 12 }, valueFormatter: (v: unknown) => (v == null ? '–' : `${Number(v).toLocaleString('en-US')}${c.unit ? ` ${c.unit}` : ''}`) },
      xAxis: { type: 'category', data: c.labels ?? Array.from({ length: count }, (_, i) => String(i + 1)), axisLine: { lineStyle: { color: t.line } }, axisTick: { show: false }, axisLabel: text },
      yAxis: { type: 'value', splitNumber: 4, splitLine: { lineStyle: { color: t.line } }, axisLabel: text },
      series: series.map(s => c.variant === 'bar'
        ? { type: 'bar', name: s.name, data: s.values, barMaxWidth: 24, itemStyle: { borderRadius: [4, 4, 0, 0] } }
        : { type: 'line', name: s.name, data: s.values, symbol: 'circle', symbolSize: 8, lineStyle: { width: 2 } }),
    })
    const watch = new ResizeObserver(() => chart.resize())
    watch.observe(ref.current!)
    return () => { watch.disconnect(); chart.dispose() }
  }, [c, series, count, colors])
  if (!count) return <p className="empty">This chart has no data.</p>
  return <div ref={ref} className="chart" role="img" aria-label={`${c.title ?? 'Chart'}: ${series.map(s => `${s.name} ${s.values.join(', ')}`).join('; ')}`} />
})

/** Arrow keys move between tabs, as in any native tab bar. */
export function tabKeys(e: KeyboardEvent, ids: string[], active: string, go: (id: string) => void) {
  const i = ids.indexOf(active)
  const to = e.key === 'ArrowRight' ? ids[(i + 1) % ids.length] : e.key === 'ArrowLeft' ? ids[(i - 1 + ids.length) % ids.length] : e.key === 'Home' ? ids[0] : e.key === 'End' ? ids.at(-1) : undefined
  if (!to) return
  e.preventDefault()
  go(to)
  requestAnimationFrame(() => document.getElementById(`tab-${to}`)?.focus())
}
