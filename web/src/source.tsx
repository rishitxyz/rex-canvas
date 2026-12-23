import { memo, useEffect, useMemo, useRef } from 'react'
import { createHighlighterCoreSync } from 'shiki/core'
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript'
import bash from 'shiki/langs/bash.mjs'
import go from 'shiki/langs/go.mjs'
import html from 'shiki/langs/html.mjs'
import json from 'shiki/langs/json.mjs'
import lua from 'shiki/langs/lua.mjs'
import python from 'shiki/langs/python.mjs'
import rust from 'shiki/langs/rust.mjs'
import sql from 'shiki/langs/sql.mjs'
import swift from 'shiki/langs/swift.mjs'
import tsx from 'shiki/langs/tsx.mjs'
import yaml from 'shiki/langs/yaml.mjs'
import dark from 'shiki/themes/github-dark-default.mjs'
import bright from 'shiki/themes/github-light-default.mjs'
import { act, select, useStore } from './store.ts'
import { isDark } from './theme.ts'
import type { Source as SourceDoc, SourceRef, SourceText } from './types.ts'

const shiki = createHighlighterCoreSync({
  themes: [dark, bright], langs: [bash, go, html, json, lua, python, rust, sql, swift, tsx, yaml],
  engine: createJavaScriptRegexEngine({ forgiving: true }),
})
const endings: Record<string, string> = {
  sh: 'bash', bash: 'bash', zsh: 'bash', go: 'go', json: 'json', lua: 'lua', py: 'python', rs: 'rust', sql: 'sql', swift: 'swift',
  html: 'html', htm: 'html', css: 'css', ts: 'tsx', tsx: 'tsx', js: 'tsx', jsx: 'tsx', mjs: 'tsx', yml: 'yaml', yaml: 'yaml',
}

export const Code = memo(function Code({ path, source, range, tall, onLine }: {
  path: string; source: SourceText; range?: SourceRef; tall?: boolean; onLine?: (line: number, extend: boolean) => void
}) {
  const box = useRef<HTMLDivElement>(null)
  const colors = useStore(s => s.colors)
  const first = source.start ?? 1
  const lines = useMemo(() => {
    const text = source.text.replace(/\n$/, '')
    const lang = source.language ?? endings[path.split('.').at(-1) ?? ''] ?? ''
    if (!shiki.getLoadedLanguages().includes(lang)) return text.split('\n').map(l => [{ content: l, color: undefined }])
    return shiki.codeToTokensBase(text, { lang, theme: isDark() ? 'github-dark-default' : 'github-light-default' })
  }, [source, path, colors])
  const from = range?.line ?? 0, to = range?.end ?? from

  // Scroll only this box. Moving the page would lose the reader's place.
  useEffect(() => {
    const row = box.current?.querySelector<HTMLElement>('[data-hit=true]')
    if (row && box.current) box.current.scrollTop = row.offsetTop - box.current.clientHeight / 4
  }, [from, path, tall])

  return (
    <div className="code" ref={box} tabIndex={0} role="region" aria-label={`Source of ${path}`} data-tall={tall}>
      <code>{lines.map((tokens, i) => {
        const n = first + i
        return (
          <div key={n} className="row" data-hit={n >= from && n <= to}>
            {onLine ? <button tabIndex={-1} aria-label={`Select line ${n}`} onClick={e => onLine(n, e.shiftKey)}>{n}</button> : <span className="number">{n}</span>}
            <span>{tokens.length ? tokens.map((t, j) => <span key={j} style={{ color: t.color }}>{t.content}</span>) : ' '}</span>
          </div>
        )
      })}</code>
    </div>
  )
})

export const Source = memo(function Source({ c }: { c: SourceDoc }) {
  const sources = useStore(s => s.doc?.sources) ?? {}
  const chosen = useStore(s => s.ui.code?.[c.id])
  const at: SourceRef = chosen ?? { path: c.path, line: c.line ?? 0, end: c.end }
  const source = sources[at.path]
  const paths = Object.keys(sources).sort()
  if (!source) return <p className="empty">{at.path} isn't included in this canvas.</p>
  const pick = (line: number, extend: boolean) => {
    const from = extend && at.line ? Math.min(at.line, line) : line
    const to = extend && at.line ? Math.max(at.end ?? at.line, line) : line
    act({ code: { [c.id]: { path: at.path, line: from, end: to } } })
    const item = `${at.path}:${from}${to > from ? `-${to}` : ''}`
    select({ component: c.id, item, label: item })
  }
  return (
    <>
      <div className="files">
        {paths.length > 1
          ? <select aria-label="File" value={at.path} onChange={e => act({ code: { [c.id]: { path: e.target.value, line: sources[e.target.value]!.start ?? 1 } } })}>{paths.map(p => <option key={p}>{p}</option>)}</select>
          : <span className="path">{at.path}</span>}
        {at.line > 0 && <span className="aside">{(at.end ?? at.line) > at.line ? `Lines ${at.line}–${at.end}` : `Line ${at.line}`}</span>}
      </div>
      <Code path={at.path} source={source} range={at.line ? at : undefined} tall onLine={pick} />
    </>
  )
})
