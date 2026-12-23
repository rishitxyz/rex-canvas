import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { difference, plain, prepare, rules } from '../src/page.ts'

const page = (s: string) => prepare(s, 'x()')
const example = readFileSync(join(import.meta.dirname, '../../examples/pricing.html'), 'utf8')

test('every element knows its line, and lines never move', () => {
  const p = page(example), source = example.split('\n')
  assert.equal(p.html.split('\n').length, source.length)
  for (const e of p.elements) assert.ok(source[e.line - 1]!.toLowerCase().includes(`<${e.tag.toLowerCase()}`), `${e.tag} on line ${e.line}`)
  assert.deepEqual(p.problems, [])
})

test('only numbers and the script are added', () => {
  for (const s of [example, '<p>a<p>b', '<TABLE><tr><td>x</table>', '<b><p>hi</b>x</p>', '<img src="data:," alt="a > b"><svg><linearGradient/></svg>', '<!-- hi --><!doctype html><p>x', '<html data-x="a>b"><body>y', '<textarea><b>not a tag</b></textarea>', '', 'text']) {
    const p = page(s)
    assert.equal(p.html.replace('<script>x()</script>', '').replace(/ data-rc="\d+"/g, ''), s)
  }
})

test('the script runs first but after the doctype', () => {
  assert.match(page('<!-- a --> <!DOCTYPE html><p>x').html, /^<!-- a --> <!DOCTYPE html><script>/)
  assert.match(page('<html lang="a>b"><p>x').html, /^<html data-rc="0" lang="a>b"><script>/)
  assert.match(page('<html><head title="x"><title>t</title>').html, /<head data-rc="1" title="x"><script>/)
})

test('style and attribute changes apply in place, and others restart', () => {
  const a = page('<style>p{color:red}</style><p class="a">x</p><script>go()</script>')
  const css = difference(a, page('<style>\np{\n color:blue}</style><p class="a">x</p><script>go()</script>'))
  assert.deepEqual(css, { attrs: [], styles: [[0, '\np{\n color:blue}']] })
  const attr = difference(a, page('<style>p{color:red}</style><p class="b" id=q>x</p><script>go()</script>'))
  assert.deepEqual(attr, { styles: [], attrs: [[1, { class: 'a' }, { class: 'b', id: 'q' }]] })
  assert.deepEqual(difference(page('<style></style>'), page('<style>a{}</style>'))?.styles, [[0, 'a{}']])
  assert.deepEqual(difference(page('<style>a{}</style>'), page('<style></style>'))?.styles, [[0, '']])
  for (const s of ['<style>p{color:red}</style><p class="a">y</p><script>go()</script>', '<style>p{color:red}</style><p class="a">x</p><script>stop()</script>', '<style>p{color:red}</style><div class="a">x</div><script>go()</script>', '<style>p{color:red}</style><p class="a">x</p><script defer>go()</script>']) assert.equal(difference(a, page(s)), null, s)
  assert.equal(difference(page('<template><p class=a></template>'), page('<template><p class=b></template>')), null)
})

test('files a preview cannot load are named', () => {
  assert.deepEqual(page('<link rel=icon href=/f.ico>\n<link rel=stylesheet href="site.css">\n<img src="data:,"><img src=a.png>').problems.map(p => p.split('. ')[0]), ['page.html:2 loads site.css', 'page.html:3 loads a.png'])
})

test('style rules know their lines', () => {
  const css = '\n/* a { \n } */\n.a,\n.b > c { content: "}{"; }\n@media (x) {\n  .a { }\n}\n@keyframes k { from { } to { } }\n@import "x;y";\n.d { color: red; &:hover { } .e & { } }\n.f{}'
  assert.deepEqual(rules(css, 10).map(r => [plain(r.selector), r.line]), [['.a,.b>c', 13], ['.a', 16], ['.d', 20], ['&:hover', 20], ['.e &', 20], ['.f', 21]])
  assert.equal(plain(`A::before > [x='y']`), plain('a:before>[x="y"]'))
})
