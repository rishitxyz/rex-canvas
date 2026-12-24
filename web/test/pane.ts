import { execFile } from 'node:child_process'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { chromium, webkit, type Browser, type Page } from 'playwright'

const root = join(import.meta.dirname, '../..')
const run = promisify(execFile)

/** ENGINE=webkit tests the engine the pane uses. Otherwise this uses Playwright's own Chromium, or else the newest one already downloaded. */
export async function launch(): Promise<Browser> {
  if (process.env.ENGINE === 'webkit') return webkit.launch()
  if (existsSync(chromium.executablePath())) return chromium.launch()
  const cache = join(homedir(), 'Library/Caches/ms-playwright')
  const found = readdirSync(cache).filter(d => d.startsWith('chromium_headless_shell-')).sort().at(-1)
  return chromium.launch({ executablePath: join(cache, found ?? '', 'chrome-headless-shell-mac-arm64/chrome-headless-shell') })
}

export async function until(what: string, check: () => Promise<boolean>) {
  for (let i = 0; i < 80; i++) {
    if (await check()) return
    await new Promise(r => setTimeout(r, 50))
  }
  assert.fail(`Timed out waiting until ${what}`)
}

export const themes = {
  dark: { background: '#0e141b', foreground: '#c9d4de' },
  light: { background: '#ffffff', foreground: '#191919' },
}

/** A private runtime with its own data, and a page wired to it the way the Mac host does it. */
export class Pane {
  page!: Page
  errors: string[] = []
  /** Pretend this agent opened the canvas, and answer for it when it's sent a message. */
  agent = ''
  answer = false
  delivered: string[] = []
  file = ''
  private socket: ReturnType<typeof connect> | null = null
  home: string
  canvas: string
  private constructor(home: string, canvas: string) { this.home = home; this.canvas = canvas }

  static async demo(browser: Browser, size = { width: 720, height: 900 }, theme: keyof typeof themes = 'dark') {
    const pane = new Pane(mkdtempSync(join(tmpdir(), 'rcv')), 'transcription-demo')
    await pane.cli('demo', '--no-pane')
    await pane.show(browser, size, theme)
    return pane
  }

  /** Opens an HTML file the way an agent would. */
  static async file(browser: Browser, html: string, size: { width: number; height: number }, theme: keyof typeof themes = 'dark', agent = '') {
    const pane = new Pane(realpathSync(mkdtempSync(join(tmpdir(), 'rcv'))), 'mock-html')
    pane.agent = agent
    pane.file = join(pane.home, 'mock.html')
    writeFileSync(pane.file, html)
    await pane.cli('open', pane.file, '--no-pane')
    await pane.show(browser, size, theme)
    await pane.page.locator('.preview-stage iframe:not(.waiting)').waitFor()
    await until('the page is drawn', async () => (await pane.state()).panes[0]?.revision === 1)
    return pane
  }

  cli(...args: string[]) { return this.cliWithInput('', ...args) }

  async cliWithInput(input: string, ...args: string[]): Promise<any> {
    const env: NodeJS.ProcessEnv = { ...process.env, REX_CANVAS_HOME: this.home }
    delete env.REX_BLOCK
    const result = run(join(root, 'dist/rex-canvas'), args, { env, timeout: 15_000 })
    result.child.stdin?.end(input)
    const { stdout } = await result
    return stdout.trim().startsWith('{') || stdout.trim().startsWith('[') ? JSON.parse(stdout) : stdout
  }
  next = () => this.cli('demo', 'next', '--canvas', this.canvas, '--no-pane')
  state = () => this.cli('state', '--canvas', this.canvas)

  async show(browser: Browser, size: { width: number; height: number }, theme: keyof typeof themes) {
    const context = await browser.newContext({ viewport: size, offline: true })
    this.page = await context.newPage()
    this.page.setDefaultTimeout(5000)
    this.page.on('pageerror', e => this.errors.push(e.message))
    this.page.on('console', m => { if (m.type() === 'error') this.errors.push(m.text()) })
    await this.page.exposeFunction('canvasSend', (line: string) => {
      const f = JSON.parse(line)
      if (f.method === 'deliver') {
        this.delivered.push(f.params.text)
        if (this.answer) return void this.receive(JSON.stringify({ v: 1, id: f.id, result: { delivered: true } }))
      }
      this.socket?.write(line + '\n')
    })
    await this.page.goto(`file://${join(root, 'web/dist/viewer.html')}`)
    await this.link()
    await this.page.evaluate(c => (window as any).canvasHost.start(c), themes[theme])
    await this.page.waitForSelector('h1')
  }

  /** Connects to the runtime, as the host does at first and after a restart. */
  async link() {
    const socket = (this.socket = connect(join(this.home, 'canvas.sock')))
    socket.on('error', () => {})
    let rest = ''
    await new Promise<void>(resolve => {
      socket.write(JSON.stringify({ v: 1, id: 1, method: 'hello', params: { role: 'pane', block: 'block:test', window: 'window:test', canvas: this.canvas } }) + '\n')
      socket.on('data', chunk => {
        const lines = (rest + chunk).split('\n')
        rest = lines.pop()!
        for (const line of lines) {
          if (JSON.parse(line).id === 1) resolve()
          else this.receive(this.agent ? line.replace('"agent":""', `"agent":"${this.agent}"`) : line)
        }
      })
    })
  }

  private receive(line: string) { void this.page.evaluate(l => (window as any).canvasHost.receive(l), line).catch(() => {}) }
  unlink() { this.socket?.destroy() }
  shot(name: string) { return this.page.screenshot({ path: join(root, 'web/test/shots', `${name}.png`), animations: 'disabled' }) }

  async close() {
    await this.page?.context().close()
    this.unlink()
    await this.cli('stop').catch(() => {})
    rmSync(this.home, { recursive: true, force: true })
  }
}
