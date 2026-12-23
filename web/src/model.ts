// Packet simulations. Every function here is pure, and the same seed always
// gives the same network, so two settings can be compared on equal terms.

export type Params = {
  count: number; interval: number; latency: number; jitter: number; loss: number; seed: number
  buffer: number // jitter-buffer
  capacity: number; stallAt: number; stall: number; drain: number; deadline: number // ordered-queue
}
export type Model = 'jitter-buffer' | 'ordered-queue'
export type Outcome = 'ok' | 'late' | 'lost' | 'dropped'

export type Packet = {
  seq: number
  sent: number
  /** When the network delivered it, or null if it never did. */
  arrived: number | null
  /** ordered-queue: when TCP released it to the app, in order. */
  released: number | null
  /** When it was played or read, or null if it wasn't. */
  used: number | null
  /** Delay beyond the fastest possible trip. */
  extra: number
  /** A packet sent after this one got there first. */
  overtaken: boolean
  outcome: Outcome
}
export type Run = { packets: Packet[]; depth: { t: number; n: number }[]; end: number }

export const defaults: Params = {
  count: 60, interval: 20, latency: 80, jitter: 120, loss: 0, seed: 7,
  buffer: 60, capacity: 256, stallAt: 1000, stall: 0, drain: 4, deadline: 1000,
}

function random(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function simulate(model: Model, given: Partial<Params>): Run {
  const p = { ...defaults, ...given }
  const count = Math.max(1, Math.min(4000, Math.round(p.count)))
  const next = random(p.seed)
  const packets: Packet[] = []
  for (let seq = 0; seq < count; seq++) {
    // Always draw both numbers, so changing one setting never reshuffles another.
    const spread = next() ** 3 // Most packets are quick. A few are very slow.
    const lost = next() * 100 < p.loss
    const sent = seq * p.interval
    const extra = spread * p.jitter
    const base = { seq, sent, released: null, used: null, overtaken: false }
    if (model === 'jitter-buffer') {
      packets.push({ ...base, extra, arrived: lost ? null : sent + p.latency + extra, outcome: lost ? 'lost' : 'ok' })
    } else {
      // TCP resends what the network loses, which costs about another round trip.
      const resend = lost ? 2 * p.latency + p.interval : 0
      packets.push({ ...base, extra: extra + resend, arrived: sent + p.latency + extra + resend, outcome: 'ok' })
    }
  }
  let soonest = Infinity
  for (let i = count - 1; i >= 0; i--) {
    const at = packets[i]!.arrived
    if (at === null) continue
    packets[i]!.overtaken = soonest < at
    soonest = Math.min(soonest, at)
  }
  return model === 'jitter-buffer' ? play(packets, p) : queue(packets, p)
}

/** Each packet has a fixed slot: its send time, plus latency, plus the buffer. */
function play(packets: Packet[], p: Params): Run {
  for (const k of packets) {
    if (k.arrived === null) continue
    const slot = k.sent + p.latency + p.buffer
    if (k.arrived > slot) k.outcome = 'late'
    else k.used = slot
  }
  const last = packets.at(-1)!
  return { packets, depth: [], end: Math.max(last.sent + p.latency + p.buffer, ...packets.map(k => k.arrived ?? 0)) }
}

/** TCP releases packets in order. A bounded queue then drops its oldest when full. */
function queue(packets: Packet[], p: Params): Run {
  const waiting: Packet[] = []
  const depth = [{ t: 0, n: 0 }]
  const capacity = Math.max(1, Math.round(p.capacity))
  const service = p.interval / Math.max(p.drain, 0.01)
  const resumes = p.stallAt + p.stall
  let free = 0
  let released = 0
  const read = (until: number) => {
    while (waiting.length) {
      let at = Math.max(free, waiting[0]!.released!)
      if (at >= p.stallAt && at < resumes) at = resumes
      if (at > until) return
      const k = waiting.shift()!
      k.used = at
      free = at + service
      if (at - k.sent > p.deadline) k.outcome = 'late'
      depth.push({ t: at, n: waiting.length })
    }
  }
  for (const k of packets) {
    released = k.released = Math.max(released, k.arrived!)
    read(released)
    if (waiting.length >= capacity) waiting.shift()!.outcome = 'dropped'
    waiting.push(k)
    depth.push({ t: released, n: waiting.length })
  }
  read(Infinity)
  return { packets, depth, end: Math.max(free, released) }
}

export type Metric = { id: string; label: string; value: number; unit: 'ms' | 'packets'; better: 'lower' }

export function measure(model: Model, run: Run, interval: number): Metric[] {
  const delays = run.packets.filter(k => k.used !== null).map(k => k.used! - k.sent).sort((a, b) => a - b)
  const count = (o: Outcome) => run.packets.filter(k => k.outcome === o).length
  const metric = (id: string, label: string, value: number, unit: 'ms' | 'packets'): Metric => ({ id, label, value, unit, better: 'lower' })
  const typical = delays[Math.floor(delays.length / 2)] ?? 0
  if (model === 'jitter-buffer') {
    const missing = count('late') + count('lost')
    return [
      metric('delay', 'Delay before playback', typical, 'ms'),
      metric('late', 'Late packets', count('late'), 'packets'),
      ...(count('lost') ? [metric('lost', 'Lost in the network', count('lost'), 'packets')] : []),
      metric('missing', 'Audio missing', missing * interval, 'ms'),
    ]
  }
  return [
    metric('worst', 'Longest delay', delays.at(-1) ?? 0, 'ms'),
    metric('late', 'Late chunks', count('late'), 'packets'),
    metric('dropped', 'Dropped chunks', count('dropped'), 'packets'),
    metric('missing', 'Audio missing', count('dropped') * interval, 'ms'),
  ]
}
