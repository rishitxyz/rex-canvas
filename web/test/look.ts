// Screenshots an export: node test/look.ts FILE NAME [WIDTH HEIGHT]
import { launch } from './pane.ts'
const [file, name, w = '760', h = '1000'] = process.argv.slice(2)
const b = await launch(), p = await b.newPage({ viewport: { width: +w, height: +h }, colorScheme: 'dark' })
await p.goto(`file://${file}`)
await p.waitForTimeout(500)
await p.screenshot({ path: `test/shots/${name}-top.png` })
for (const id of ['order', 'packets', 'backlog', 'double']) {
  const e = p.locator(`#c-${id}`)
  if (!(await e.count())) continue
  await e.evaluate(x => x.scrollIntoView())
  await p.screenshot({ path: `test/shots/${name}-${id}.png` })
}
await b.close()
