import { simulate } from '../../web/src/model.ts'
const [buffer, jitter] = process.argv.slice(2).map(Number)
let late = 0
for (let seed = 1; seed <= 10; seed++) {
  const run = simulate('jitter-buffer', {seed,buffer,jitter})
  const count = run.packets.filter(p => p.outcome === 'late').length
  late += count
  console.log(seed * 10 + '%   Stream ' + seed + '   ·   ' + count + ' late packets')
  await new Promise(resolve => setTimeout(resolve, 950))
}
console.log(late + ' of 600 packets missed playback at ' + buffer + ' ms of buffering.')
