import { defaultTreeAdapter as tree, parse, type DefaultTreeAdapterTypes as T } from 'parse5'

/** An HTML file made ready for the preview: numbered, and with its parts listed. */
export type Page = {
  /** What the frame loads. Every element carries its number in data-rc. */
  html: string
  /** By number. */
  elements: { tag: string; line: number; attrs: Record<string, string> }[]
  styles: Map<number, { text: string; line: number }>
  /** The file without its styles and attributes. While this is the same, a new
   *  version can be applied to the running page without restarting it. */
  shape: string
  problems: string[]
}

const fixed = new Set(['script', 'link', 'meta', 'base', 'template', 'style', 'html', 'head', 'iframe'])
const loaders = new Set(['script', 'img', 'iframe', 'video', 'audio', 'source', 'object', 'embed'])
const inline = /^(data:|blob:|#|about:|javascript:|$)/i

export function prepare(source: string, script: string, path = 'page.html'): Page {
  const found = new Map<number, { node: T.Element; end: number; still: boolean }>()
  const visit = (node: T.ParentNode, still: boolean) => {
    for (const child of node.childNodes) {
      if (!tree.isElementNode(child)) continue
      const at = child.sourceCodeLocation
      // The parser can split one tag into several elements. They share a number.
      if (at && !found.has(at.startOffset)) found.set(at.startOffset, { node: child, end: at.startTag?.endOffset ?? at.endOffset, still })
      visit(child, still)
      if ('content' in child) visit((child as T.Template).content, true)
    }
  }
  visit(parse(source, { sourceCodeLocationInfo: true }), false)

  const page: Page = { html: '', elements: [], styles: new Map(), shape: '', problems: [] }
  const all = [...found].sort((a, b) => a[0] - b[0]).map(([start, f]) => ({ start, ...f }))
  let html = '', shape = '', from = 0
  const keep = (to: number) => { html += source.slice(from, to); shape += source.slice(from, to); from = to }
  const vary = (to: number) => { html += source.slice(from, to); from = to }
  for (const { start, node, end, still } of all) {
    const number = page.elements.length, line = node.sourceCodeLocation!.startLine
    const attrs = Object.fromEntries(node.attrs.map(a => [a.prefix ? `${a.prefix}:${a.name}` : a.name, a.value]))
    page.elements.push({ tag: node.tagName, line, attrs })
    // Splicing keeps the rest of the file, and so its line numbers, exactly as written.
    keep(start + 1 + node.tagName.length)
    html += ` data-rc="${number}"`
    if (!still && !fixed.has(node.tagName)) vary(end)
    if (!still && node.tagName === 'style') {
      const text = node.childNodes[0], at = text?.sourceCodeLocation
      page.styles.set(number, { text: text && tree.isTextNode(text) ? text.value : '', line: at?.startLine ?? line })
      if (at) { keep(at.startOffset); vary(at.endOffset) }
    }
    const loads = node.tagName === 'link' ? (/stylesheet|preload/i.test(attrs.rel ?? '') ? attrs.href : '') : loaders.has(node.tagName) ? attrs.src ?? attrs.data : ''
    if (loads && !inline.test(loads.trim())) page.problems.push(`${path}:${line} loads ${loads.slice(0, 200)}. A preview can't load other files, so put it in the page.`)
  }
  keep(source.length)

  // The script goes first, on the same line as whatever opens the page.
  const head = ['head', 'html'].map(t => all.findIndex(f => f.node.tagName === t)).find(n => n >= 0)
  const tag = `<script>${script}</script>`
  if (head !== undefined) {
    const close = closing(html, html.indexOf(` data-rc="${head}"`))
    html = html.slice(0, close + 1) + tag + html.slice(close + 1)
  } else {
    const doctype = /^(?:\s|<!--[\s\S]*?-->)*<!doctype[^>]*>/i.exec(html)?.[0] ?? ''
    html = doctype + tag + html.slice(doctype.length)
  }
  page.html = html
  page.shape = shape
  return page
}

/** The end of a tag, past any > inside a quoted attribute. */
function closing(html: string, from: number) {
  let quote = ''
  for (let i = from; i < html.length; i++) {
    const c = html[i]!
    if (quote) { if (c === quote) quote = '' } else if (c === '"' || c === "'") quote = c
    else if (c === '>') return i
  }
  return html.length - 1
}

export type Change = { styles: [number, string][]; attrs: [number, Record<string, string>, Record<string, string>][] }

/** What to change in a running page, or null when it has to restart. */
export function difference(a: Page, b: Page): Change | null {
  if (a.shape !== b.shape || a.elements.length !== b.elements.length) return null
  const attrs: Change['attrs'] = []
  for (let i = 0; i < a.elements.length; i++) {
    const x = a.elements[i]!, y = b.elements[i]!
    if (x.tag !== y.tag) return null
    if (JSON.stringify(x.attrs) !== JSON.stringify(y.attrs)) attrs.push([i, x.attrs, y.attrs])
  }
  return { attrs, styles: [...b.styles].filter(([n, s]) => a.styles.get(n)?.text !== s.text).map(([n, s]) => [n, s.text]) }
}

/** Browsers rewrite selectors as they parse them, so compare a plain form. */
export const plain = (selector: string) => selector.toLowerCase().replace(/\/\*[\s\S]*?\*\//g, '').replace(/'/g, '"').replace(/::?(before|after|first-line|first-letter)/g, ':$1').replace(/\s*([>+~,()=])\s*/g, '$1').replace(/\s+/g, ' ').trim()

/** Every style rule in a stylesheet, in order, with the line it starts on. */
export function rules(css: string, line = 1): { selector: string; line: number }[] {
  const out: { selector: string; line: number }[] = []
  let text = '', start = line, skip = 0
  const reset = () => { text = '' }
  for (let i = 0; i < css.length; i++) {
    const c = css[i]!
    if (c === '\n') line++
    if (c === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2)
      const stop = end < 0 ? css.length : end + 1
      line += css.slice(i + 1, stop).split('\n').length - 1
      i = stop
    } else if (c === '"' || c === "'") {
      let end = i + 1
      while (end < css.length && css[end] !== c) end += css[end] === '\\' ? 2 : 1
      text += css.slice(i, end + 1)
      line += css.slice(i + 1, end).split('\n').length - 1
      i = end
    } else if (c === '{') {
      const name = text.trim()
      if (skip || /^@(-\w+-)?(keyframes|font-face|page|property|counter-style)/i.test(name)) skip++
      else if (name && !name.startsWith('@')) out.push({ selector: name, line: start })
      reset()
    } else if (c === '}') { if (skip) skip--; reset() } else if (c === ';') reset()
    else {
      if (!text.trim() && c.trim()) start = line
      text += c
    }
  }
  return out
}
