import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Browser } from 'playwright'
import { launch, Pane } from './pane.ts'

let browser: Browser
before(async () => { browser = await launch() })
after(() => browser.close())

async function until(what: string, check: () => Promise<boolean>) {
  for (let i = 0; i < 80; i++) {
    if (await check()) return
    await new Promise(r => setTimeout(r, 50))
  }
  assert.fail(`Timed out waiting until ${what}`)
}
const node = (p: Pane, name: string) => p.page.locator('.react-flow__node', { hasText: name })
const metric = (p: Pane, id: string, m: string) => p.page.locator(`#c-${id} [data-metric="${m}"] dd`).innerText()

describe('demo', { concurrency: 3 }, () => {
  test('all steps change one canvas and keep what the user did', async t => {
    const p = await Pane.demo(browser)
    t.after(() => p.close())
    await until('the page reports it rendered', async () => (await p.cli('show', '--canvas', p.canvas, '--no-pane').catch(() => ({}))) !== undefined && await node(p, 'WebSocket stream').isVisible())
    await p.shot('1-open')

    await node(p, 'WebSocket stream').click()
    await until('the CLI sees the selection', async () => (await p.state()).selection?.item === 'stream')
    const inspector = p.page.locator('.inspector')
    assert.match(await inspector.innerText(), /one long-lived connection/)
    assert.match(await inspector.innerText(), /socket\.ts:\d+–\d+/)
    for (const name of ['Ask agent', 'View code', 'Expand']) assert.ok(await inspector.getByRole('button', { name }).isVisible(), name)
    await inspector.getByRole('button', { name: 'Expand' }).click()
    assert.match(await inspector.innerText(), /sequence number/)
    await p.shot('2-selected')

    // Pan and zoom by hand, then let the agent add the failure paths.
    await p.page.getByRole('button', { name: 'Zoom in' }).click()
    await p.page.waitForTimeout(500)
    const place = async () => (await node(p, 'WebSocket stream').boundingBox())!
    const old = await place()
    await p.next()
    await node(p, 'Reconnect timer').waitFor({ state: 'attached' })
    await p.page.waitForTimeout(300)
    const now = await place()
    for (const k of ['x', 'y', 'width'] as const) assert.ok(Math.abs(old[k] - now[k]) < 1.5, `${k} moved from ${old[k]} to ${now[k]}`)
    assert.equal(await p.page.locator('.node[data-selected=true]').innerText(), 'WebSocket stream')
    assert.equal((await p.state()).selection.item, 'stream')
    await p.shot('3-drops')
    await p.page.getByRole('button', { name: /^Fit \d new$/ }).click()
    await p.page.waitForTimeout(500)
    const frame = (await p.page.locator('.graph').boundingBox())!, last = (await node(p, 'Recording stopped').boundingBox())!
    assert.ok(last.x + last.width <= frame.x + frame.width - 12, 'Fit leaves a margin')
    await p.shot('3-drops-fit')

    await p.next()
    await p.page.locator('#c-packets svg.packets').waitFor({ state: 'attached' })
    await p.shot('4-below')
    await p.page.getByRole('button', { name: /Changed below/ }).click()
    await p.page.waitForTimeout(700)
    await p.shot('4-packets')
    const lateNow = await metric(p, 'packets', 'late')

    await p.next()
    const slider = p.page.getByRole('slider', { name: 'Network latency' })
    await slider.scrollIntoViewIfNeeded()
    const before = (await p.state()).revision
    const delay = await p.page.locator('#c-packets .metrics').innerText()
    await slider.fill('300')
    // Read straight away: the page updates by itself, with nobody else involved.
    assert.notEqual(await p.page.locator('#c-packets .metrics').innerText(), delay)
    assert.equal(await metric(p, 'packets', 'late'), lateNow, 'equal latency for every packet makes none late')
    await until('the CLI sees the slider', async () => (await p.state()).inputs.latency === 300)
    assert.equal((await p.state()).revision, before, 'moving a slider is not a new version')
    await p.shot('5-latency')

    await p.next()
    await p.page.locator('#c-code .row[data-hit=true]').first().waitFor()
    assert.equal(await p.page.getByRole('combobox', { name: 'File' }).inputValue(), 'jitter_buffer.py')
    assert.match(await p.page.locator('#c-code .row[data-hit=true]').first().innerText(), /def push/)
    await p.page.waitForTimeout(700)
    await p.shot('6-code')

    await p.next()
    await p.page.locator('#c-buffers table').waitFor()
    await p.page.locator('#c-buffers').scrollIntoViewIfNeeded()
    const text = await p.page.locator('#c-buffers').innerText()
    assert.match(text, /better/)
    assert.match(text, /worse/)
    assert.match(text, /modeled, not measured/)
    await p.page.locator('#c-buffers').evaluate(e => e.scrollIntoView())
    await p.shot('7-compare')

    assert.equal((await p.cli('list')).length ?? (await p.cli('list')).canvases?.length, 1, 'still one canvas')
    assert.deepEqual(p.errors, [])
  })

  test('works by keyboard, and asking the agent stays a draft', async t => {
    const p = await Pane.demo(browser)
    t.after(() => p.close())
    await p.page.getByRole('tab', { name: 'Architecture' }).focus()
    await p.page.keyboard.press('ArrowRight')
    await p.page.locator('.message').first().waitFor()
    await until('the CLI sees the tab', async () => (await p.state()).tabs.views === 'sequence')
    await p.shot('sequence')
    await p.page.locator('.message', { hasText: 'Open stream' }).focus()
    await p.page.keyboard.press('Enter')
    await p.page.getByRole('button', { name: 'Ask agent' }).click()
    const box = p.page.getByRole('textbox')
    assert.match(await box.inputValue(), /Open stream/)
    await box.press('End')
    await box.pressSequentially('why?')
    assert.ok(await p.page.getByRole('button', { name: 'Send', exact: true }).isDisabled(), 'no agent, so nothing to send to')
    await p.shot('draft')
    await box.press('Escape')
    await p.page.keyboard.press('Escape')
    await until('Escape clears the selection', async () => !(await p.state()).selection)
    await p.page.getByRole('tab', { name: 'Architecture' }).click()
    await node(p, 'Jitter buffer').focus()
    await p.page.keyboard.press('Enter')
    await until('Enter selects a node', async () => (await p.state()).selection?.item === 'buffer')
    assert.deepEqual(p.errors, [])
  })

  test('a restart loses nothing, even what was done while disconnected', async t => {
    const p = await Pane.demo(browser)
    t.after(() => p.close())
    await p.next(); await p.next(); await p.next()
    const slider = p.page.getByRole('slider', { name: 'Network latency' })
    await slider.fill('200')
    await until('the CLI sees 200', async () => (await p.state()).inputs.latency === 200)
    await p.cli('stop')
    p.unlink()
    await slider.fill('250')
    await p.page.waitForTimeout(250)
    await p.cli('list') // Starts the runtime again.
    await p.link()
    await p.page.evaluate(() => (window as any).canvasHost.connected())
    await until('the CLI sees 250', async () => (await p.state()).inputs.latency === 250)
    assert.equal(await slider.inputValue(), '250')
    assert.deepEqual(p.errors, [])
  })

  test('fits narrow and light panes', async t => {
    for (const [name, size, theme] of [['narrow', { width: 340, height: 720 }, 'dark'], ['light', { width: 760, height: 1000 }, 'light']] as const) {
      const p = await Pane.demo(browser, size, theme)
      t.after(() => p.close())
      for (let i = 0; i < 5; i++) await p.next()
      await p.page.locator('#c-buffers table').waitFor()
      const wide = await p.page.evaluate(() => document.getElementById('page')!.scrollWidth - document.getElementById('page')!.clientWidth)
      assert.ok(wide <= 0, `${name}: ${wide}px too wide`)
      await p.page.getByRole('tab', { name: 'Architecture' }).click()
      await p.page.waitForTimeout(300)
      await p.page.locator('#page').evaluate(e => { e.scrollTop = 0 })
      await p.shot(`${name}-graph`)
      for (const id of ['latency', 'packets', 'buffers']) { await p.page.locator(`#c-${id}`).evaluate(e => e.scrollIntoView()); await p.shot(`${name}-${id}`) }
      assert.deepEqual(p.errors, [], name)
    }
  })

  test('a graph refits as the pane resizes, until the user moves it', async t => {
    const p = await Pane.demo(browser, { width: 480, height: 640 })
    t.after(() => p.close())
    const size = async () => (await node(p, 'Live transcript').boundingBox())!.width
    const small = await size()
    await p.page.setViewportSize({ width: 800, height: 1000 })
    await until('the graph grows', async () => (await size()) > small * 1.2)
    await p.page.getByRole('button', { name: 'Zoom out' }).click()
    await p.page.waitForTimeout(400)
    const chosen = await size()
    await p.page.setViewportSize({ width: 480, height: 640 })
    await p.page.waitForTimeout(400)
    assert.equal(await size(), chosen)
  })

  test('an export works alone and offline', async t => {
    const p = await Pane.demo(browser)
    t.after(() => p.close())
    await p.next()
    const file = join(p.home, 'export.html')
    await p.cli('export', file, '--canvas', p.canvas)
    const html = readFileSync(file, 'utf8')
    assert.ok(!html.includes(process.env.HOME!), 'no private paths')
    const context = await browser.newContext({ offline: true, viewport: { width: 800, height: 900 } })
    const page = await context.newPage()
    const errors: string[] = []
    page.on('pageerror', e => errors.push(e.message))
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()) })
    await page.goto(`file://${file}`)
    await page.locator('.react-flow__node', { hasText: 'WebSocket stream' }).click()
    assert.equal(await page.getByRole('button', { name: 'Ask agent' }).count(), 0)
    await page.getByRole('button', { name: 'View code' }).click()
    await page.locator('.row[data-hit=true]').first().waitFor()
    assert.deepEqual(errors, [])
    await context.close()
  })
})
