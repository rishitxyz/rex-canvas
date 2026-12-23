import { get, request, settled } from './store.ts'

const known = new Map<string, string[]>()
const loading = new Set<string>()
let sent = { canvas: '', revision: 0 }
let timer = 0

/** Notes what's wrong with a component. The agent hears about it. */
export function problems(id: string, list: string[]) {
  if ((known.get(id) ?? []).join('\n') === list.join('\n')) return
  if (list.length) known.set(id, list)
  else known.delete(id)
  // A page can fail long after it was drawn, so tell the runtime again.
  clearTimeout(timer)
  timer = window.setTimeout(() => { if (sent.canvas === get().canvas) void report(sent.canvas, sent.revision) }, 150)
}

/** Pages take a moment to load. Until then the canvas isn't drawn. */
export function busy(id: string, on: boolean) {
  if (on) loading.add(id)
  else loading.delete(id)
}

export async function report(canvas: string, revision: number) {
  for (let i = 0; i < 250 && loading.size; i++) await new Promise(r => setTimeout(r, 20))
  // Say where things ended up first, so an agent that waits for this reads the latest.
  await settled()
  if (get().canvas !== canvas || get().revision !== revision || !get().live) return
  sent = { canvas, revision }
  void request('rendered', { canvas, revision, problems: [...known].flatMap(([id, list]) => list.map(m => `${id}: ${m}`)) })
}
