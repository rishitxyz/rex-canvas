import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Browser } from 'playwright'
import { launch, Pane } from './pane.ts'

let browser: Browser
before(async () => { browser = await launch() })
after(() => browser.close())

test('questions, decisions, and inline comments return only to their callers', async t => {
  const p = await Pane.demo(browser, { width: 370, height: 640 })
  t.after(() => p.close())
  const dock = p.page.locator('.requests')
  const click = (name: string) => dock.getByRole('button', { name, exact: true }).click()
  const asking = p.cli('ask', '--canvas', p.canvas, 'Which version?', 'Alpha', 'Beta')
  await click('Beta')
  await click('Send answer')
  assert.deepEqual((await asking).answers, ['Beta'])
  const denied = assert.rejects(p.cli('approve', '--canvas', p.canvas, 'Deploy?'), (e: any) =>
    e.code === 7 && JSON.parse(e.stdout).status === 'denied')
  await click('Deny')
  await denied
  const path = join(p.home, 'change.diff')
  writeFileSync(path, '-before\n+after\n')
  const reviewed = p.cli('review', '--canvas', p.canvas, path)
  await click('Comment on line 2')
  await dock.getByLabel('Line 2', { exact: true }).fill('One more test')
  await click('Approve')
  assert.deepEqual((await reviewed).comments, { 2: 'One more test' })
  assert.doesNotMatch(JSON.stringify(await p.state()), /One more test|Which version/)
  assert.deepEqual(p.errors, [])
})

test('run streams output, cancels, and reports completion', async t => {
  const p = await Pane.demo(browser)
  t.after(() => p.close())
  const dock = p.page.locator('.requests')
  const stopped = assert.rejects(p.cli('run', '--canvas', p.canvas, '--', '/bin/sh', '-c', 'echo 50%; sleep 10'), (e: any) =>
    e.code === 7 && JSON.parse(e.stdout).status === 'cancelled')
  await dock.locator('progress[value="50"]').waitFor()
  await dock.getByText('Stop command').click()
  await stopped
  const result = await p.cli('run', '--canvas', p.canvas, '--', '/bin/echo', '--flag')
  assert.equal(result.status, 'completed')
  assert.equal(result.log, '--flag\n')
  await dock.getByText('Dismiss').click()
  await dock.waitFor({ state: 'hidden' })
  assert.deepEqual(p.errors, [])
})

test('multi-step answers survive switching between concurrent requests', async t => {
  const p = await Pane.demo(browser)
  t.after(() => p.close())
  const dock = p.page.locator('.requests')
  const questions = [{ prompt: 'Where?', choices: ['Local', 'Cloud'] }, { prompt: 'Why?' }]
  const answers = p.cliWithInput(JSON.stringify(questions), 'ask', '--canvas', p.canvas, '-')
  await dock.getByText('Local').click()
  await dock.getByText('Next').click()
  await dock.getByLabel('Answer', { exact: true }).fill('Offline')
  const approval = p.cli('approve', '--canvas', p.canvas, 'Proceed?')
  await dock.getByRole('combobox').selectOption({ index: 1 })
  await dock.getByRole('button', { name: 'Approve' }).click()
  assert.equal((await approval).status, 'approved')
  await dock.getByText('Send answer').click()
  assert.deepEqual((await answers).answers, ['Local', 'Offline'])
  assert.deepEqual(p.errors, [])
})

test('failed commands report the exit code and stderr', async t => {
  const p = await Pane.demo(browser)
  t.after(() => p.close())
  await assert.rejects(p.cli('run', '--canvas', p.canvas, '--', '/bin/sh', '-c', 'echo failure >&2; exit 23'), (e: any) => {
    const result = JSON.parse(e.stdout)
    return result.exitCode === 23 && result.status === 'failed' && result.log === 'failure\n'
  })
  await p.page.locator('.requests').getByText('failed', { exact: true }).waitFor()
  assert.deepEqual(p.errors, [])
})
