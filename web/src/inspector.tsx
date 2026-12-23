import { useEffect, useRef, useState } from 'react'
import { Markdown } from './basics.tsx'
import { Adjust, describe, NoteBox, noteOn, pending, sent, Tray } from './changes.tsx'
import { chooseParent } from './preview.tsx'
import { Code } from './source.tsx'
import { act, find, get, openSource, request, select, useStore } from './store.ts'
import type { Component, Edge, ElementData, Item, Selection, SourceRef } from './types.ts'

type Detail = { kind?: string; text?: string; details?: string; source?: SourceRef; edges?: Edge[]; facts?: [string, string][] }

function look(c: Component | undefined, s: Selection): Detail {
  if (!c) return {}
  const facts = Object.entries(s.data ?? {}).map(([k, v]) => [k, v] as const)
  switch (c.type) {
    case 'graph': {
      const n: Item | Edge | undefined = c.nodes.find(n => n.id === s.item) ?? c.edges.find(e => e.id === s.item)
      return { ...(n as Item), edges: c.edges.filter(e => e.from === s.item || e.to === s.item) }
    }
    case 'html': return { source: (s.data as unknown as ElementData | undefined)?.source }
    case 'sequence': return c.messages.find(m => m.id === s.item) ?? {}
    case 'source': {
      const m = /^(.+):(\d+)(?:-(\d+))?$/.exec(s.item)
      return m ? { source: { path: m[1]!, line: +m[2]!, end: +(m[3] ?? m[2]!) } } : {}
    }
    case 'table': return { facts: c.columns.map((h, i) => [h, String(c.rows[+s.item - 1]?.[i] ?? '–')]) }
    case 'simulation': {
      const names: Record<string, string> = { sentMs: 'Sent', arrivedMs: 'Arrived', releasedMs: 'App got it', usedMs: c.model === 'jitter-buffer' ? 'Played' : 'Read', outOfOrder: 'Out of order', outcome: 'Result' }
      return { facts: facts.map(([k, v]) => [names[k] ?? k, v === null ? 'Never' : typeof v === 'number' ? `${v} ms` : v === true ? 'Yes' : v === false ? 'No' : String(v)]) }
    }
  }
  return {}
}

export const place = (s: SourceRef) => `${s.path}:${s.line}${s.end && s.end > s.line ? `–${s.end}` : ''}`

async function copy(text: string) {
  try { await navigator.clipboard.writeText(text); return true } catch { /* Not available in the pane. */ }
  const box = document.createElement('textarea')
  box.value = text
  document.body.append(box)
  box.select()
  const ok = document.execCommand('copy')
  box.remove()
  return ok
}

/** A message to the agent. Nothing is sent until the user presses a button. */
function Draft() {
  const draft = useStore(s => s.ui.draft)!
  const agent = useStore(s => s.agent)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const box = useRef<HTMLTextAreaElement>(null)
  useEffect(() => { const b = box.current!; b.focus(); b.setSelectionRange(b.value.length, b.value.length) }, [])
  const deliver = async (mode: 'paste' | 'send') => {
    setBusy(true)
    const r = await request('deliver', { canvas: get().canvas, mode, text: draft.text })
    setBusy(false)
    if (r.error) setNote(r.error.message)
    else act({ draft: null, ...(draft.sends ? sent(get().ui) : {}) }, true)
  }
  return (
    <div className="draft">
      <label htmlFor="draft">{agent ? <>Message to <b>{agent}</b>, in the terminal that opened this canvas</> : 'No agent is connected. Copy this message instead.'}</label>
      <textarea id="draft" ref={box} rows={4} value={draft.text} onChange={e => { setNote(''); act({ draft: { text: e.target.value } }) }}
        onKeyDown={e => { if (e.key === 'Enter' && e.metaKey && agent && !busy) void deliver('send'); if (e.key === 'Escape') { e.stopPropagation(); act({ draft: { open: false } }) } }} />
      {note && <p className="note" role="alert">{note}</p>}
      <div className="actions">
        <button className="primary" disabled={!agent || busy} onClick={() => void deliver('send')}>Send</button>
        <button disabled={!agent || busy} onClick={() => void deliver('paste')}>Paste without sending</button>
        <button onClick={() => void copy(draft.text).then(ok => setNote(ok ? 'Copied.' : 'Couldn’t copy. Select the text and press ⌘C.'))}>Copy</button>
        <button onClick={() => act({ draft: null }, true)}>Discard</button>
      </div>
    </div>
  )
}

export function Inspector() {
  const s = useStore(x => x.ui.selection)
  const doc = useStore(x => x.doc)
  const draft = useStore(x => x.ui.draft)
  const lost = useStore(x => x.ui.lost)
  const live = useStore(x => x.live)
  const [more, setMore] = useState(false)
  const [peek, setPeek] = useState(false)
  const [at, setAt] = useState<SourceRef | null>(null)
  const [noting, setNoting] = useState(false)
  const [adjusting, setAdjusting] = useState(false)
  const note = useStore(x => (x.ui.selection ? noteOn(x.ui, x.ui.selection)?.[1] : undefined))
  const key = s ? `${s.component}/${s.item}` : ''
  useEffect(() => { setMore(false); setPeek(false); setAt(null); setNoting(false) }, [key])

  const waiting = useStore(x => { const n = pending(x.ui); return n.notes + n.edits > 0 })
  if (!s) {
    if (draft?.open) return <aside className="inspector" aria-label="Message"><Draft /></aside>
    if (live && waiting && !lost) return <aside className="inspector" aria-label="Notes"><Tray /></aside>
    if (lost) return <aside className="inspector" role="status"><div className="bar"><p>{lost.label ?? lost.item} {find(doc?.components ?? [], lost.component)?.type === 'html' ? 'isn’t on the page any more' : 'was removed'} in v{lost.revision}, so it’s no longer selected.</p><button className="close" aria-label="Dismiss" onClick={() => act({ lost: null }, true)}>×</button></div></aside>
    return null
  }
  const c = find(doc?.components ?? [], s.component)
  const d = look(c, s)
  const label = s.label ?? s.item
  const page = c?.type === 'html' ? (s.data as unknown as ElementData | undefined) : undefined
  const expandable = !!d.details || !!d.edges?.length
  const ask = () => {
    const about = page ? `About ${describe(s)}, in canvas ${get().canvas} v${get().revision}: ` : `About “${label}” (${s.component}/${s.item} in canvas ${get().canvas}, v${get().revision}): `
    // Keep a draft the user already started, even when they select something else.
    act({ draft: { open: true, text: draft?.text ? draft.text : about } }, true)
  }
  const other = (e: Edge) => (e.from === s.item ? e.to : e.from)
  const name = (id: string) => (c?.type === 'graph' ? c.nodes.find(n => n.id === id)?.label : undefined) ?? id
  const text = d.source && doc?.sources?.[d.source.path]
  return (
    <aside className="inspector" aria-label={`Selected: ${label}`}>
      <div className="bar">
        <h2>{label}</h2>
        <button className="close" aria-label="Clear selection" onClick={() => select(null)}>×</button>
      </div>
      <div className="body">
        {d.text && <p>{d.text}</p>}
        {!!d.facts?.length && <dl className="facts">{d.facts.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>}
        {d.source && c?.type !== 'source' && <button className="cite" onClick={() => { if (!openSource(d.source!)) setPeek(true) }}>{place(d.source)}</button>}
        {page && <>
          <nav className="crumbs" aria-label="Parents">{page.path.map(p => <button key={p.item} onClick={() => chooseParent(s.component, p.item, p.label)}>{p.label}</button>)}<span>{page.element}</span></nav>
          <p className="aside">{page.size.width} × {page.size.height}{page.generated ? '. A script made this, so the line is for the closest part of the file.' : ''}</p>
          {page.rules.some(r => r.source && r.sets) && <p className="styled">Styled by {page.rules.filter(r => r.source && r.sets).slice(-4).map(r => <button key={`${r.selector} ${r.source!.line}`} className="cite" onClick={() => { setPeek(true); setAt(r.source!) }}>{r.selector}, line {r.source!.line}</button>)}</p>}
          {adjusting && <Adjust s={s} />}
        </>}
        {noting && <NoteBox s={s} done={() => setNoting(false)} />}
        {note?.text && !noting && <p><b>Your note:</b> {note.text}</p>}
        {more && d.details && <Markdown text={d.details} />}
        {more && !!d.edges?.length && c?.type === 'graph' && c.nodes.some(n => n.id === s.item) && (
          <ul className="links">{d.edges.map(e => (
            <li key={e.id}><button onClick={() => select({ component: s.component, item: other(e), label: name(other(e)) })}>
              {e.from === s.item ? 'To' : 'From'} <b>{name(other(e))}</b>{e.label ? `: ${e.label}` : ''}</button></li>))}</ul>
        )}
        {peek && text && <Code path={d.source!.path} source={text} range={at ?? d.source} />}
      </div>
      {draft?.open ? <Draft /> : (
        <div className="actions">
          {live && <button className="primary" onClick={ask}>{draft?.text ? 'Continue message' : 'Ask agent'}</button>}
          {live && !noting && <button onClick={() => setNoting(true)}>{note?.text ? 'Edit note' : 'Add note'}</button>}
          {live && page && <button aria-expanded={adjusting} onClick={() => setAdjusting(!adjusting)}>Adjust</button>}
          {d.source && c?.type !== 'source' && <button onClick={() => { setAt(null); if (page || !openSource(d.source!)) setPeek(!peek) }}>View code</button>}
          {expandable && <button aria-expanded={more} onClick={() => setMore(!more)}>{more ? 'Collapse' : 'Expand'}</button>}
        </div>
      )}
      {!draft?.open && <Tray />}
    </aside>
  )
}
