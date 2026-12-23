import assert from 'node:assert/strict'
import { test } from 'node:test'
import { measure, simulate } from '../src/model.ts'

const of = (model: any, params: any, id: string) =>
  measure(model, simulate(model, params), params.interval ?? 20).find(m => m.id === id)!.value

test('the same settings give the same run', () => {
  assert.deepEqual(simulate('jitter-buffer', { seed: 3 }), simulate('jitter-buffer', { seed: 3 }))
})

test('doubling a playout buffer trades delay for late packets', () => {
  const small = { buffer: 60 }, large = { buffer: 120 }
  assert.ok(of('jitter-buffer', small, 'late') > 0)
  assert.equal(of('jitter-buffer', large, 'late'), 0)
  assert.equal(of('jitter-buffer', large, 'delay') - of('jitter-buffer', small, 'delay'), 60)
})

test('latency moves every packet equally, so it adds delay and no lateness', () => {
  assert.equal(of('jitter-buffer', { latency: 300 }, 'late'), of('jitter-buffer', { latency: 20 }, 'late'))
  assert.equal(of('jitter-buffer', { latency: 300 }, 'delay') - of('jitter-buffer', { latency: 20 }, 'delay'), 280)
})

test('variants see the same network', () => {
  const arrivals = (buffer: number) => simulate('jitter-buffer', { buffer, loss: 5 }).packets.map(p => p.arrived)
  assert.deepEqual(arrivals(60), arrivals(120))
})

test('no jitter means nothing is overtaken', () => {
  assert.ok(simulate('jitter-buffer', { jitter: 0 }).packets.every(p => !p.overtaken && p.outcome === 'ok'))
  assert.ok(simulate('jitter-buffer', { jitter: 200 }).packets.some(p => p.overtaken))
})

test('TCP releases packets in order even when the network does not', () => {
  const { packets } = simulate('ordered-queue', { jitter: 300, loss: 3, count: 200 })
  assert.ok(packets.some(p => p.overtaken))
  for (let i = 1; i < packets.length; i++) assert.ok(packets[i]!.released! >= packets[i - 1]!.released!)
})

test('a stall longer than the queue drops exactly the overflow', () => {
  const stall = { count: 1000, interval: 10, latency: 40, jitter: 0, stallAt: 1000, stall: 4000 }
  // 4000 ms of 10 ms chunks is 400, and 256 fit.
  assert.ok(Math.abs(of('ordered-queue', { ...stall, capacity: 256 }, 'dropped') - 144) <= 1)
  assert.equal(of('ordered-queue', { ...stall, capacity: 512 }, 'dropped'), 0)
  assert.ok(of('ordered-queue', { ...stall, capacity: 512 }, 'worst') > of('ordered-queue', { ...stall, capacity: 256 }, 'worst'))
})

test('the queue never holds more than its capacity, and every chunk is accounted for', () => {
  const { packets, depth } = simulate('ordered-queue', { count: 800, interval: 10, stall: 5000, capacity: 100 })
  assert.ok(Math.max(...depth.map(d => d.n)) <= 100)
  assert.ok(packets.every(p => (p.used === null) === (p.outcome === 'dropped')))
})
