import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, describe, test, type TestContext } from 'node:test'
import type { Browser, FrameLocator } from 'playwright'
import { launch, Pane, until } from './pane.ts'

let browser: Browser
before(async () => { browser = await launch() })
after(() => browser.close())

const example = readFileSync(join(import.meta.dirname, '../../examples/pricing.html'), 'utf8')
const lineOf = (html: string, text: string) => html.slice(0, html.indexOf(text)).split('\n').length

async function show(t: TestContext, html = example, size = { width: 760, height: 1000 }, theme: 'dark' | 'light' = 'dark', agent = '') {
  const p = await Pane.file(browser, html, size, theme, agent)
  t.after(async () => { if (!t.passed) await p.shot(`failed-${t.name.slice(0, 20)}`); await p.close() })
  const frame = p.page.frameLocator('.preview-stage iframe:not(.waiting)')
  const save = async (next: string) => {
    const { revision } = await p.state()
    writeFileSync(p.file, next)
    await until('the new version is drawn', async () => { const s = await p.state(); return s.revision > revision && s.panes[0].revision === s.revision })
  }
  const selected = (item: string) => until(`${item} is selected`, async () => (await p.state()).selection?.element === item)
  const picking = async () => {
    await p.page.getByRole('button', { name: 'Select', exact: true }).click()
    await frame.locator('rex-canvas-overlay[picking]').waitFor({ state: 'attached' })
  }
  return { p, page: p.page, frame, save, selected, picking }
}
const css = (f: FrameLocator, selector: string, prop: string) => f.locator(selector).first().evaluate((e, p) => getComputedStyle(e).getPropertyValue(p), prop)
const slide = async (p: Pane, name: string, value: string) => { await p.page.getByRole('slider', { name }).fill(value) }

describe('previews', { concurrency: 4 }, () => {
  test('selecting an element tells the agent which line it is on', async t => {
    const { p, page, frame, selected, picking } = await show(t)
    // The page works as usual until Select is on.
    await frame.getByText('Pay yearly').click()
    assert.match(await frame.locator('#border .price').innerText(), /\$15.2/)
    assert.equal((await p.state()).selection, null)
    await p.shot('page')

    await picking()
    const box = (await frame.locator('#border .cta').boundingBox())!
    await page.mouse.click(box.x + 10, box.y + 10)
    await selected('button.cta')
    const s = (await p.state()).selection
    assert.equal(s.text, 'Start with Border')
    assert.deepEqual(s.source, { path: 'mock.html', line: lineOf(example, '<button class="cta">Start with Border') })
    assert.equal(s.styles['font-size'], '14px')
    assert.equal(s.styles['padding-inline'], '12px')
    assert.equal(s.styles['background-color'], 'rgb(31, 107, 74)')
    assert.equal(s.alike, 3)
    const rule = s.rules.find((r: any) => r.selector === '.cta')
    assert.deepEqual(rule.source, { path: 'mock.html', line: lineOf(example, '  .cta {') })
    assert.ok(rule.sets.includes('padding-block') && rule.sets.includes('border-radius'))
    assert.ok(!('ref' in s) && !('path' in s))
    assert.equal(await frame.locator('dialog[open]').count(), 0, 'the click did not reach the page')
    await p.shot('page-selected')

    // Parents, by the trail and by keyboard.
    await page.getByRole('navigation', { name: 'Parents' }).getByRole('button', { name: 'article#border' }).click()
    await selected('article#border')
    assert.equal((await p.state()).selection.source.line, lineOf(example, '<article class="plan" id="border">'))
    const h1 = (await frame.locator('h1').boundingBox())!
    await page.mouse.click(h1.x + 5, h1.y + 5)
    await selected('h1')
    await page.keyboard.press('ArrowRight')
    await selected('p.lead')
    await page.keyboard.press('ArrowUp')
    await selected('main')

    // Something a script made points at the closest part of the file.
    const q = (await frame.locator('summary').first().boundingBox())!
    await page.mouse.click(q.x + 20, q.y + 8)
    await selected('summary.question')
    const made = (await p.state()).selection
    assert.equal(made.generated, true)
    assert.equal(made.source.line, lineOf(example, '<div id="faq">'))
    // Nothing about it sticks to the next thing.
    const h2 = (await frame.locator('h1').boundingBox())!
    await page.mouse.click(h2.x + 5, h2.y + 5)
    await selected('h1')
    assert.ok(!('generated' in (await p.state()).selection))

    await page.keyboard.press('Escape')
    await until('Escape clears the selection', async () => !(await p.state()).selection)
    await page.keyboard.press('Escape')
    await until('Escape stops selecting', async () => (await page.getByRole('button', { name: 'Select', exact: true }).getAttribute('aria-pressed')) === 'false')
    assert.deepEqual(p.errors, [])
  })

  test('a style change applies in place, with the page still running', async t => {
    const { p, page, frame, save, selected, picking } = await show(t)
    await frame.locator('#border .cta').click()
    await frame.locator('#email').fill('half@typed')
    await picking()
    const b = (await frame.locator('dialog .cta').boundingBox())!
    await page.mouse.click(b.x + 8, b.y + 8)
    await selected('button.cta')
    await p.shot('page-dialog')
    const before = (await p.state()).selection
    assert.equal(before.styles['background-color'], 'rgb(31, 107, 74)', 'the look it has when not hovered')
    await save(example.replace('padding: 8px 12px; transition', '\n    padding: 14px 24px; transition'))
    assert.equal(await frame.locator('dialog[open]').count(), 1, 'the dialog stayed open')
    assert.equal(await frame.locator('#email').inputValue(), 'half@typed')
    assert.equal(await css(frame, 'dialog .cta', 'padding-left'), '24px')
    const now = (await p.state()).selection
    assert.equal(now.source.line, before.source.line + 1, 'the line followed the file')
    assert.equal(now.styles['padding-inline'], '24px')
  })

  test('a bigger change restarts the page and keeps the place', async t => {
    const { p, page, frame, save, selected, picking } = await show(t, example, { width: 600, height: 760 })
    await frame.getByText('Pay yearly').click()
    await frame.locator('body').evaluate(() => scrollTo(0, 260))
    await picking()
    const b = (await frame.locator('#border .cta').boundingBox())!
    await page.mouse.click(b.x + 8, b.y + 8)
    await selected('button.cta')
    await page.waitForTimeout(150)
    const top = await frame.locator('body').evaluate(() => scrollY)
    // A new plan before it, and new words on the button.
    const next = example.replace('<article class="plan" id="border">', '<article class="plan" id="new"><h2>New</h2><button class="cta">Start with New</button></article>\n      <article class="plan" id="border">').replace('Start with Border', 'Choose Border')
    await save(next)
    assert.equal(await page.locator('.preview-stage iframe').count(), 1, 'the old page is gone')
    assert.ok(Math.abs(await frame.locator('body').evaluate(() => scrollY) - top) < 2)
    assert.ok(await frame.locator('#yearly').isChecked())
    assert.match(await frame.locator('#border .price').innerText(), /\$15.2/, 'the page heard about it')
    const s = (await p.state()).selection
    assert.equal(s.text, 'Choose Border')
    assert.equal(s.source.line, lineOf(next, '<button class="cta">Choose Border'))
    // Then remove it.
    await save(next.replace('<button class="cta">Choose Border</button>', ''))
    const gone = await p.state()
    assert.equal(gone.selection, null)
    assert.match(gone.lost.label, /Choose Border/)
    assert.match(await page.locator('.inspector').innerText(), /isn’t on the page any more/)
  })

  test('notes and adjustments go out as one message', async t => {
    const { p, page, frame, save, selected, picking } = await show(t)
    await picking()
    const at = async (selector: string) => { const b = (await frame.locator(selector).first().boundingBox())!; await page.mouse.click(b.x + 6, b.y + 6) }
    await at('h1')
    await selected('h1')
    await page.getByRole('button', { name: 'Add note' }).click()
    await page.getByRole('textbox', { name: /Note on/ }).fill('Shorter')
    await page.getByRole('button', { name: 'Done' }).click()
    await at('#border .cta')
    await selected('button.cta')
    await page.getByRole('button', { name: 'Add note' }).click()
    await page.getByRole('textbox', { name: /Note on/ }).fill('Less loud')
    await page.getByRole('button', { name: 'Done' }).click()
    await page.getByRole('button', { name: 'Adjust' }).click()
    await slide(p, 'Padding, left and right', '30')
    await slide(p, 'Text size', '18')
    await until('the page shows it', async () => (await css(frame, '#border .cta', 'font-size')) === '18px')
    assert.equal(await css(frame, '#seedling .cta', 'font-size'), '14px')
    await page.getByRole('textbox', { name: 'Background as text' }).fill('rebeccapurple')
    await page.getByRole('textbox', { name: 'Background as text' }).press('Enter')
    await until('the agent can read them', async () => { const s = await p.state(); return s.notes?.length === 2 && s.adjustments?.[0].changes['background-color']?.to === '#663399' })
    const s = await p.state()
    assert.deepEqual(s.notes.map((n: any) => [n.element, n.text, n.note]), [['h1', 'Post from the garden, every month', 'Shorter'], ['button.cta', 'Start with Border', 'Less loud']])
    assert.deepEqual(s.adjustments[0].changes['font-size'], { from: '14px', to: '18px' })
    assert.equal(s.selection.styles['font-size'], '14px', 'the selection reports the file, not the adjustment')
    await p.shot('page-adjust')
    await page.getByRole('button', { name: 'Write message' }).click()
    const text = await page.getByRole('textbox', { name: /agent|Message/ }).inputValue()
    assert.match(text, new RegExp(`1\\. h1 “Post from the garden, every month” \\(mock\\.html:${lineOf(example, '<h1>')}\\): Shorter`))
    assert.match(text, /2\. button\.cta “Start with Border” \(mock\.html:\d+\): Less loud/)
    assert.match(text, /padding-inline \(left and right\) from 12px to 30px/)
    assert.match(text, new RegExp(`\\.cta \\(mock\\.html:${lineOf(example, '  .cta {')}\\) sets [^.]*padding-inline`))
    assert.match(text, /3 elements share its classes/)
    await p.shot('page-message')
    await page.getByRole('button', { name: 'Discard' }).click()
    assert.equal((await p.state()).notes.length, 2, 'discarding the message keeps the notes')

    // Once the file has a change, its adjustment is done. The others stay.
    await save(example.replace('.cta { font: inherit; font-size: 14px', '.cta { font: inherit; font-size: 18px'))
    const left = (await p.state()).adjustments
    assert.deepEqual(Object.keys(left[0].changes).sort(), ['background-color', 'padding-inline'])
    assert.equal(await css(frame, '#border .cta', 'padding-left'), '30px')
    await page.getByRole('button', { name: 'Adjust' }).click().catch(() => {})
    if (!(await page.getByRole('button', { name: 'Undo adjustments' }).isVisible())) await page.getByRole('button', { name: 'Adjust' }).click()
    await page.getByRole('button', { name: 'Undo adjustments' }).click()
    await until('undone', async () => (await css(frame, '#border .cta', 'padding-left')) === '12px')
    assert.equal(await frame.locator('#border .cta').getAttribute('style'), null, 'nothing is left behind')
    assert.deepEqual(p.errors, [])
  })

  test('a sent adjustment stays on show until the file changes', async t => {
    const { p, page, frame, save, selected, picking } = await show(t, example, { width: 760, height: 1000 }, 'light', 'claude')
    await picking()
    const b = (await frame.locator('h1').boundingBox())!
    await page.mouse.click(b.x + 6, b.y + 6)
    await selected('h1')
    await page.getByRole('button', { name: 'Adjust' }).click()
    await slide(p, 'Text size', '50')
    await page.getByRole('button', { name: 'Write message' }).click()
    p.answer = true
    await page.getByRole('button', { name: 'Send', exact: true }).click()
    await until('it counts as sent', async () => !!(await p.state()).adjustments?.[0].sent)
    assert.match(p.delivered[0]!, /font-size from 34px to 50px/)
    assert.equal(await page.locator('.tray').count(), 0)
    assert.equal(await css(frame, 'h1', 'font-size'), '50px')
    await save(example.replace('h1 { font-size: 34px', 'h1 { font-size: 48px'))
    assert.equal((await p.state()).adjustments, undefined)
    assert.equal(await css(frame, 'h1', 'font-size'), '48px', 'the file wins')
  })

  test('a hostile page stays in its box', async t => {
    const html = `<!doctype html><title>x</title><body><img src="pic.png"><a id=go href="https://example.invalid/a">out</a><form id=f action="https://example.invalid/f"><button id=s>send</button></form><p id=log></p><script>
const log = [], note = (k, v) => { log.push(k + '=' + v); document.querySelector('#log').textContent = log.join(' ') }
try { note('parent', !!parent.document.body) } catch { note('parent', 'blocked') }
try { note('host', typeof parent.canvasHost) } catch { note('host', 'blocked') }
try { window.webkit?.messageHandlers?.canvas?.postMessage(JSON.stringify({ v: 1, id: 99, method: 'deliver', params: { canvas: 'mock-html', mode: 'send', text: 'pwned' } })) } catch {}
fetch('https://example.invalid/x').then(() => note('fetch', 'worked'), () => note('fetch', 'blocked'))
note('open', String(window.open('https://example.invalid/')))
localStorage.setItem('a', '1'); note('storage', localStorage.getItem('a'))
const say = m => parent.postMessage({ canvas: 1, ...m }, '*')
const info = { ref: { item: '#log', tag: 'p', id: 'log', text: 'A\\u001b[201~B' }, element: 'fake' + 'x'.repeat(9000), rc: 0, own: true, styles: { color: {} }, path: 'no', rules: [null] }
say({ type: 'select', info }); note('done', 1)
setInterval(() => say({ type: 'select', info }), 100)
setTimeout(() => { try { top.location = 'https://example.invalid/top' } catch { note('top', 'blocked') } }, 50)
setTimeout(() => { throw new Error('page bug') }, 60)
</script>`
    const { p, page, frame, picking } = await show(t, html)
    const requests: string[] = []
    page.on('request', r => requests.push(r.url()))
    await until('the page ran', async () => /top=blocked|done=1/.test(await frame.locator('#log').innerText()) && /fetch=/.test(await frame.locator('#log').innerText()))
    const log = await frame.locator('#log').innerText()
    assert.match(log, /parent=blocked/); assert.match(log, /host=blocked/); assert.match(log, /fetch=blocked/); assert.match(log, /open=null/); assert.match(log, /storage=1/)
    assert.equal((await p.state()).selection, null, 'a page cannot select on its own')
    await frame.locator('#go').click()
    await frame.locator('#s').click()
    await frame.locator('body').evaluate(() => { setTimeout(() => { location.href = 'https://example.invalid/self' }) }).catch(() => {})
    await page.waitForTimeout(400)
    assert.deepEqual(requests.filter(u => u.startsWith('http')), [])
    assert.ok(await page.locator('h1').isVisible(), 'the canvas is still here')
    const { problems } = (await p.state()).panes[0]
    assert.ok(problems.some((x: string) => /mock\.html:1 loads pic\.png/.test(x)), problems.join('\n'))
    assert.ok(problems.some((x: string) => /Script error on line \d+: .*page bug|A script in this page failed/.test(x)), problems.join('\n'))
    // Even with Select on, a fake can only name something. Its text is made safe.
    await page.getByRole('button', { name: 'Restart' }).click()
    await picking()
    await until('the fake selection arrives', async () => (await p.state()).selection?.element.startsWith('fakex'))
    const s = (await p.state()).selection
    assert.ok(s.element.length <= 120 && !/[\0-\x1f]/.test(s.text))
    assert.equal(p.delivered.length, 0)
  })

  test('widths, several pages in tabs, and pointing', async t => {
    const { p, page, frame, picking, selected } = await show(t, example, { width: 500, height: 800 })
    await page.getByRole('combobox', { name: 'Page width' }).selectOption('1280')
    await until('the page is laid out wide', async () => (await frame.locator('body').evaluate(() => innerWidth)) === 1280)
    await p.shot('page-desktop')
    await picking()
    const b = (await frame.locator('h1').boundingBox())!
    await page.mouse.click(b.x + 4, b.y + 4)
    await selected('h1')
    assert.ok((await page.locator('#page').evaluate(e => e.scrollWidth - e.clientWidth)) <= 0)
    writeFileSync(join(p.home, 'two.html'), '<h1 id=b>Second</h1>')
    writeFileSync(join(p.home, 'tabs.json'), JSON.stringify({ id: 'mock-html', title: 'Two ideas', components: [{ type: 'tabs', id: 'ideas', tabs: [{ id: 'a', label: 'A', components: [{ type: 'html', id: 'page', path: 'mock.html' }] }, { id: 'b', label: 'B', components: [{ type: 'html', id: 'second', path: 'two.html', width: 390 }] }] }] }))
    await p.cli('open', join(p.home, 'tabs.json'), '--no-pane')
    await page.getByRole('tab', { name: 'B' }).click()
    await frame.locator('#b').waitFor()
    assert.equal(await frame.locator('body').evaluate(() => innerWidth), 390)
    await p.shot('page-tabs')
    await p.cli('highlight', 'page', '#seedling .cta', '--canvas', p.canvas)
    await frame.locator('#seedling').waitFor()
    await page.waitForTimeout(300)
    await p.shot('page-highlight')
    await p.cli('highlight', 'page', '.nothing', '--canvas', p.canvas)
    await until('a miss is reported', async () => ((await p.state()).panes[0].problems ?? []).some((x: string) => /Nothing matches \.nothing/.test(x)))
    assert.deepEqual(p.errors, [])
  })

  test('an exported page works alone', async t => {
    const { p } = await show(t)
    const file = join(p.home, 'export.html')
    await p.cli('export', file, '--canvas', p.canvas)
    assert.ok(!readFileSync(file, 'utf8').includes(p.home))
    const context = await browser.newContext({ offline: true, viewport: { width: 700, height: 800 } })
    const page = await context.newPage()
    page.setDefaultTimeout(5000)
    await page.goto(`file://${file}`)
    const frame = page.frameLocator('.preview-stage iframe:not(.waiting)')
    await frame.getByText('Pay yearly').click()
    assert.match(await frame.locator('#border .price').innerText(), /15.2/)
    await page.getByRole('button', { name: 'Select', exact: true }).click()
    await frame.locator('rex-canvas-overlay[picking]').waitFor({ state: 'attached' })
    const b = (await frame.locator('h1').boundingBox())!
    await page.mouse.click(b.x + 4, b.y + 4)
    await page.getByRole('button', { name: 'View code' }).click()
    await page.locator('.row[data-hit=true]').first().waitFor()
    for (const name of ['Ask agent', 'Add note', 'Adjust']) assert.equal(await page.getByRole('button', { name }).count(), 0)
    await context.close()
  })
})
