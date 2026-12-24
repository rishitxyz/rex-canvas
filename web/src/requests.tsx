import { Fragment, memo, useEffect, useRef, useState } from 'react'
import { get, request, set, useStore, type Interaction } from './store.ts'

const names = { ask: 'Question', approve: 'Approval', review: 'Review', run: 'Command' }
type Send = (status: string, fields?: object) => void

export function Requests() {
  const items = useStore(s => s.requests)
  const [selected, choose] = useState('')
  const [folded, fold] = useState(false)
  const active = items.find(r => r.id === selected) ?? items.find(r => !r.status) ?? items[0]
  useEffect(() => { fold(false) }, [items.at(-1)?.id])
  if (!active) return null
  return <aside className="requests" aria-label="Agent requests" data-folded={folded}>
    <div className="request-bar">
      <span className="request-mark" />
      {items.length === 1 ? <strong aria-live="polite">{names[active.kind]}</strong> :
        <select aria-label="Agent request" value={active.id} onChange={e => { choose(e.target.value); fold(false) }}>
          {items.map((r, i) => <option key={r.id} value={r.id}>{i+1}. {r.caller} · {names[r.kind]} · {r.title ?? r.questions?.[0]?.prompt}</option>)}
        </select>}
      <span className="aside">{items.length > 1 ? items.length + ' requests' : active.caller || active.id.slice(0, 6)}</span>
      <button onClick={() => fold(!folded)}>{folded ? 'Show' : 'Hide'}</button>
    </div>
    {items.map(r => <div className="request-content" key={r.id} hidden={r !== active || folded}>
      <Card r={r} />
    </div>)}
  </aside>
}

const Card = memo(function Card({ r }: { r: Interaction }) {
  const [error, report] = useState('')
  const [sending, busy] = useState(false)
  const [note, edit] = useState('')
  const [comments, comment] = useState<Record<number, string>>({})
  const send: Send = async (status, fields) => {
    busy(true)
    const reply = await request('respond', { id: r.id, status, ...fields })
    if (reply.error) { report(reply.error.message); busy(false) }
  }
  const review = r.kind === 'review'
  const feedback = { note, comments: Object.fromEntries(Object.entries(comments).filter(([, text]) => text.trim())) }
  return <fieldset disabled={sending && !r.status}>
    {r.title && <h2>{r.title}</h2>}
    {r.kind === 'run' ? <Run r={r} send={send} /> :
      r.kind === 'ask' ? <Ask r={r} send={send} /> : <>
        {review ? <div className="review-lines">{r.body!.split('\n').map((line, i) => {
          const n = i + 1
          return <Fragment key={n}>
            <button className="review-line" data-sign={line[0]} aria-label={'Comment on line ' + n}
              aria-expanded={n in comments} onClick={() => {
                const next = { ...comments }
                if (comments[n] === '') delete next[n]
                else next[n] ??= ''
                comment(next)
              }}><span>{n}</span><code>{line || ' '}</code></button>
            {n in comments && <textarea autoFocus aria-label={'Line ' + n} placeholder="Add a comment" maxLength={4096}
              value={comments[n]} onChange={e => comment({ ...comments, [n]: e.target.value })} />}
          </Fragment>
        })}</div> : r.body && <pre>{r.body}</pre>}
        <p className="aside">{review ? 'Select a line to comment.' : 'Approval sends a decision to the agent. It runs nothing here.'}</p>
        <textarea aria-label="Feedback" placeholder="Optional feedback" maxLength={4096} value={note} onChange={e => edit(e.target.value)} />
        <div className="request-actions">
          <button onClick={() => send('cancelled')}>Cancel</button>
          <button onClick={() => send(review ? 'changes_requested' : 'denied', feedback)}>{review ? 'Request changes' : 'Deny'}</button>
          <button className="primary" onClick={() => send('approved', feedback)}>Approve</button>
        </div>
      </>}
    {error && <p role="alert">{error}</p>}
  </fieldset>
})

function Ask({ r, send }: { r: Interaction; send: Send }) {
  const questions = r.questions!
  const [step, go] = useState(0)
  const [answers, update] = useState(() => questions.map(() => ''))
  const answer = (v: string) => update(answers.with(step, v))
  const q = questions[step]!
  const last = step + 1 === questions.length
  return <>
    {questions.length > 1 && <span className="aside">Step {step+1} of {questions.length}</span>}
    <h2>{q.prompt}</h2>
    {q.choices?.length ? q.choices.map(c => <button key={c} className="choice" aria-pressed={answers[step] === c} onClick={() => answer(c)}>
      <span />{c}</button>) : <>
      <textarea aria-label="Answer" maxLength={4096} placeholder="Type your answer" value={answers[step]} onChange={e => answer(e.target.value)} />
      <p className="aside">Your agent sees this answer. Keep passwords and tokens out.</p>
    </>}
    <div className="request-actions">
      <button onClick={() => send('cancelled')}>Cancel</button>
      {step > 0 && <button onClick={() => go(step-1)}>Back</button>}
      <button className="primary" disabled={!answers[step]?.trim()} onClick={() => last ? send('answered', { answers }) : go(step+1)}>{last ? 'Send answer' : 'Next'}</button>
    </div>
  </>
}

function Run({ r, send }: { r: Interaction; send: Send }) {
  const log = useRef<HTMLPreElement>(null)
  const follow = useRef(true)
  useEffect(() => { if (log.current && follow.current) log.current.scrollTop = log.current.scrollHeight }, [r.log])
  const percent = r.log.match(/\b(100|\d{1,2})%/g)?.at(-1)
  return <>
    <details><summary>Arguments</summary><pre>{r.body}</pre></details>
    <pre ref={log} onScroll={e => {
      const el = e.currentTarget
      follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 20
    }}>{r.log || 'No output yet'}</pre>
    {!r.status && <progress aria-label="Progress" max={100} value={percent ? parseInt(percent) : undefined} />}
    <div className="request-actions">
      <strong role="status">{r.status ?? 'Running'}</strong>
      {r.status ? <button onClick={() => set({ requests: get().requests.filter(item => item.id !== r.id) })}>Dismiss</button> :
        <button onClick={() => send('cancelled')}>Stop command</button>}
    </div>
  </>
}
