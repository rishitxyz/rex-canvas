import { build } from 'esbuild'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'

// The script that runs inside previewed pages is a string in the main one. It
// stays on one line so that the page's own line numbers don't move.
const frame = (await build({ entryPoints: ['src/frame.ts'], bundle: true, minify: true, write: false, format: 'iife', target: 'safari17', legalComments: 'none', charset: 'ascii' }))
  .outputFiles[0].text.trim().replace(/\s*\n\s*/g, ' ').replaceAll('</script', '<\\/script')
const out = await build({
  entryPoints: ['src/main.tsx'], bundle: true, minify: true, write: false, outdir: 'dist', format: 'iife',
  target: 'safari17', jsx: 'automatic', legalComments: 'none', metafile: true, define: { 'process.env.NODE_ENV': '"production"', FRAME_SCRIPT: JSON.stringify(frame) },
})
const js = out.outputFiles.find(f => f.path.endsWith('.js')).text.replaceAll('</script', '<\\/script')
const css = readFileSync('node_modules/@xyflow/react/dist/base.css', 'utf8') + readFileSync('src/style.css', 'utf8')
// Exports are shared, so the licenses of the code inside travel with them.
const packages = new Set(Object.keys(out.metafile.inputs).flatMap(f => /^(?:.*\/)?node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(f)?.[1] ?? []))
const licenses = [...packages].sort().map(name => {
  const file = readdirSync(`node_modules/${name}`).find(f => /^(licen[cs]e|copying)/i.test(f))
  const { version, license } = JSON.parse(readFileSync(`node_modules/${name}/package.json`, 'utf8'))
  if (!file && !license) throw new Error(`${name} has no license`)
  return `${name} ${version} (${license})\n\n${file ? readFileSync(`node_modules/${name}/${file}`, 'utf8').trim() : ''}`
}).join('\n\n----\n\n').replaceAll('</script', '<\\/script')
mkdirSync('dist', { recursive: true })
// One file with no network access at all, so it works offline and leaks nothing.
writeFileSync('dist/viewer.html', `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; base-uri 'none'; form-action 'none'">
<title>Rex Canvas</title><style>${css.replaceAll('</style', '<\\/style')}</style></head>
<body><div id="root"></div><script type="text/plain" id="licenses">${licenses}</script><!--document--><script>${js}</script></body></html>`)
console.log(`viewer.html ${(js.length / 1e6).toFixed(2)} MB, ${packages.size} packages`)
