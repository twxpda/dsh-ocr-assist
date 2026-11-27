/**
 * OCR assist for DeepSeek Harness.
 *
 * Two model-facing tools over the Windows built-in OCR engine (Windows.Media.Ocr):
 *   - ocr_probe: cheap text-density verdict for one image
 *   - ocr_image: the recognised text itself
 *
 * Nothing leaves the machine: the image is decoded locally and never uploaded.
 * A system-prompt section tells the model to probe first and ask the user before
 * spending tokens on a picture that is mostly text.
 */
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { analyse as analyseOnnx } from './lib/engine.js'

export const name = 'ocr-assist'
export const inject = ['tools', 'systemPrompt', 'webServer']

/** OCR runs through PowerShell; WinRT interop needs the STA-free async helpers below. */
const OCR_SCRIPT = String.raw`
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -like 'IAsyncOperation*'
  })[0]
function Await($op, $t) {
  $m = $asTask.MakeGenericMethod($t)
  $task = $m.Invoke($null, @($op))
  $task.Wait()
  return $task.Result
}
[Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
[Windows.Globalization.Language, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
[Windows.Storage.StorageFile, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null

$path = $env:OCR_PATH
if (-not (Test-Path -LiteralPath $path)) { Write-Output '{"error":"file-not-found"}'; exit 0 }

$engine = $null
if ($env:OCR_LANG -and $env:OCR_LANG -ne 'auto') {
  try { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage((New-Object Windows.Globalization.Language $env:OCR_LANG)) } catch { }
}
if (-not $engine) {
  foreach ($tag in @('zh-Hans-CN', 'zh-CN', 'en-US')) {
    try { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage((New-Object Windows.Globalization.Language $tag)) } catch { }
    if ($engine) { break }
  }
}
if (-not $engine) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }
if (-not $engine) { Write-Output '{"error":"no-ocr-engine"}'; exit 0 }

try {
  $file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($path)) ([Windows.Storage.StorageFile])
  $stream = Await ($file.OpenAsync(0)) ([Windows.Storage.Streams.IRandomAccessStream])
  $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $bmp = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
  $res = Await ($engine.RecognizeAsync($bmp)) ([Windows.Media.Ocr.OcrResult])
} catch {
  Write-Output ('{"error":"decode-failed","detail":"' + ($_.Exception.Message -replace '"', "'" -replace "[\r\n]+", " ") + '"}')
  exit 0
}

$textArea = 0.0
$wordCount = 0
foreach ($line in $res.Lines) {
  foreach ($w in $line.Words) {
    $r = $w.BoundingRect
    $textArea += [double]$r.Width * [double]$r.Height
    $wordCount++
  }
}
$obj = [pscustomobject]@{
  text      = $res.Text
  lines     = @($res.Lines).Count
  words     = $wordCount
  width     = $decoder.PixelWidth
  height    = $decoder.PixelHeight
  textArea  = [math]::Round($textArea, 1)
  engine    = $engine.RecognizerLanguage.LanguageTag
}
$obj | ConvertTo-Json -Compress
`

const cache = new Map()

function runPowerShell(script, env) {
  return new Promise((resolve, reject) => {
    const encoded = Buffer.from(script, 'utf16le').toString('base64')
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { windowsHide: true, env: { ...process.env, ...env } },
    )
    let out = ''
    let err = ''
    child.stdout.on('data', (c) => { out += c })
    child.stderr.on('data', (c) => { err += c })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code !== 0 && !out.trim()) return reject(new Error(err.trim() || `powershell exited ${code}`))
      resolve(out.trim())
    })
  })
}

function parseJson(raw) {
  if (!raw) throw new Error('OCR produced no output')
  const line = raw.split(/\r?\n/).filter((l) => l.trim().startsWith('{')).pop()
  if (!line) throw new Error('OCR produced no JSON: ' + raw.slice(0, 200))
  const value = JSON.parse(line)
  if (value.error) throw new Error(`OCR failed: ${value.error}${value.detail ? ' (' + value.detail + ')' : ''}`)
  return value
}

/** Windows OCR separates CJK glyphs with spaces; rejoin them and tidy the result. */
function normalizeText(raw) {
  return String(raw ?? '')
    .replace(/\r/g, '')
    .replace(/([\u3400-\u9fff])\s+(?=[\u3400-\u9fff])/g, '$1')
    .replace(/([\u3400-\u9fff])\s+([，。、；：！？）】」』])/g, '$1$2')
    .replace(/([（【「『])\s+([\u3400-\u9fff])/g, '$1$2')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** Bundled ONNX engine (see lib/engine.js); no Python, no native build step. */
async function runOnnx(pathArg) {
  const result = await analyseOnnx(pathArg)
  return {
    text: result.text,
    lines: result.lines,
    words: result.chars,
    width: result.width,
    height: result.height,
    textArea: result.textArea,
    engine: `onnx${result.rotation ? ' rot' + result.rotation : ''}`,
  }
}

/** Run the Windows OCR helper. */
async function runWindows(pathArg, config) {
  const raw = await runPowerShell(OCR_SCRIPT, { OCR_PATH: pathArg, OCR_LANG: String(config.language ?? 'auto') })
  const data = parseJson(raw)
  return {
    text: data.text ?? '',
    lines: data.lines ?? 0,
    words: data.words ?? 0,
    width: data.width,
    height: data.height,
    textArea: data.textArea ?? 0,
    engine: 'windows',
  }
}

async function recognise(pathArg, config) {
  const stat = await import('node:fs/promises').then((m) => m.stat(pathArg))
  const engineChoice = String(config.engine ?? 'auto')
  const key = `${pathArg}|${stat.mtimeMs}|${stat.size}|${engineChoice}`
  const hit = cache.get(key)
  if (hit) return hit

  let data
  if (engineChoice === 'windows') {
    data = await runWindows(pathArg, config)
  } else {
    try {
      data = await runOnnx(pathArg)
    } catch (error) {
      if (engineChoice === 'onnx') throw error
      data = await runWindows(pathArg, config)
    }
  }

  const text = normalizeText(data.text)
  const chars = text.replace(/\s+/g, '').length
  const total = Math.max(1, Number(data.width) * Number(data.height))
  const coverage = Number(data.textArea) / total
  const minChars = Number(config.minChars ?? 25)
  const minCoverage = Number(config.minCoverage ?? 0.012)
  let verdict = 'image'
  if (chars >= minChars && coverage >= minCoverage) verdict = 'text-heavy'
  else if (chars >= 8) verdict = 'mixed'
  const result = {
    path: pathArg,
    width: data.width,
    height: data.height,
    engine: data.engine,
    chars,
    lines: data.lines,
    words: data.words,
    coverage: Number(coverage.toFixed(4)),
    verdict,
    preview: text.slice(0, 160),
    text,
  }
  cache.set(key, result)
  return result
}

const pathParam = {
  type: 'string',
  description: 'Absolute path to an image file (png, jpg, jpeg, bmp, gif, tif).',
}

export function apply(ctx, config = {}) {
  ctx.tools.register({
    name: 'ocr_probe',
    description: 'Probe how much text one image contains, using the local OCR engine. Returns characters, lines, text coverage and a verdict (text-heavy | mixed | image). Use it before deciding whether a picture needs optical character recognition.',
    parameters: {
      type: 'object',
      properties: { path: pathParam },
      required: ['path'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string' },
          width: { type: 'number' },
          height: { type: 'number' },
          chars: { type: 'number' },
          lines: { type: 'number' },
          coverage: { type: 'number' },
          verdict: { type: 'string', enum: ['text-heavy', 'mixed', 'image'] },
          preview: { type: 'string' },
        },
        required: ['path', 'width', 'height', 'chars', 'lines', 'coverage', 'verdict', 'preview'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: `verdict=${value.verdict} chars=${value.chars} lines=${value.lines} coverage=${(value.coverage * 100).toFixed(1)}% size=${value.width}x${value.height}\npreview: ${value.preview || '(no text)'}`,
      }],
    },
    async execute(args) {
      const r = await recognise(args.path, config)
      return {
        path: r.path,
        width: r.width,
        height: r.height,
        chars: r.chars,
        lines: r.lines,
        coverage: r.coverage,
        verdict: r.verdict,
        preview: r.preview,
      }
    },
  })

  ctx.tools.register({
    name: 'ocr_image',
    description: 'Read the text out of one image with the local OCR engine (fully offline). Returns the recognised text plus the same density facts as ocr_probe. Use it when the user agreed to replace an image with its text.',
    parameters: {
      type: 'object',
      properties: {
        path: pathParam,
        maxChars: {
          type: 'number',
          description: 'Maximum characters to return. Defaults to 20000; longer output is truncated and marked.',
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string' },
          chars: { type: 'number' },
          lines: { type: 'number' },
          coverage: { type: 'number' },
          verdict: { type: 'string' },
          text: { type: 'string' },
          truncated: { type: 'boolean' },
        },
        required: ['path', 'chars', 'lines', 'coverage', 'verdict', 'text', 'truncated'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: `text from ${value.path} (${value.chars} chars, coverage ${(value.coverage * 100).toFixed(1)}%):\n\n${value.text}`,
      }],
    },
    async execute(args) {
      const r = await recognise(args.path, config)
      const limit = Number(args.maxChars ?? config.maxChars ?? 20000)
      const truncated = r.text.length > limit
      return {
        path: r.path,
        chars: r.chars,
        lines: r.lines,
        coverage: r.coverage,
        verdict: r.verdict,
        text: truncated ? r.text.slice(0, limit) : r.text,
        truncated,
      }
    },
  })

  ctx.systemPrompt.section({
    name: 'ocr-assist',
    order: 620,
    text: [
      '## Images and OCR',
      'When a user message contains an image attachment, call ocr_probe on its path before reasoning about the picture.',
      'If the verdict is text-heavy, ask the user with ask_user_question whether to read it locally as text instead of describing the picture (offer: read text locally / send the image as is). Only after the user chooses text, call ocr_image and answer from that text.',
      'If the verdict is mixed or image, treat it as a picture and do not claim to have read text you did not recognise.',
      'Never invent text for an image you did not OCR.',
    ].join('\n'),
  })

  // The paste-time card talks to these routes. `webServer` is a declared
  // dependency, so it is ready by the time apply() runs.
  ctx.effect(() => installRoutes(ctx.webServer, config))
}

/* ------------------------------------------------------------------ */
/* Paste-time intake: save a clipboard image, probe it, read it back. */
/* ------------------------------------------------------------------ */

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/bmp', 'image/webp', 'image/gif', 'image/tiff'])
const MAX_BODY = 48 * 1024 * 1024

function intakeDir(config) {
  return String(config.intakeDir ?? 'D:/AI/temp/ocr')
}

async function ensureDir(dir) {
  const { mkdir } = await import('node:fs/promises')
  await mkdir(dir, { recursive: true })
}

/** Keep the temp folder bounded: drop copies older than `keepDays`. */
async function cleanupIntake(config) {
  const { readdir, stat, unlink } = await import('node:fs/promises')
  const { join } = await import('node:path')
  const dir = intakeDir(config)
  const keepDays = Number(config.keepDays ?? 7)
  const cutoff = Date.now() - keepDays * 86400_000
  let removed = 0
  try {
    for (const name of await readdir(dir)) {
      const file = join(dir, name)
      try {
        const st = await stat(file)
        if (st.isFile() && st.mtimeMs < cutoff) {
          await unlink(file)
          removed += 1
        }
      } catch {
        // a file that vanished mid-scan is already gone
      }
    }
  } catch {
    // missing folder means nothing to clean
  }
  return removed
}

function isLoopback(req) {
  const address = req.socket?.remoteAddress ?? ''
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) })
  res.end(text)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))
      } catch (error) {
        reject(error)
      }
    })
    req.on('error', reject)
  })
}

function installRoutes(webServer, config) {
  const disposer = webServer.register({
    kind: 'prefix',
    path: '/ocr-assist',
    handler: async (req, res) => {
      if (!isLoopback(req)) return sendJson(res, 403, { ok: false, error: 'loopback only' })
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const route = '/' + url.pathname.replace(/^\/ocr-assist\/?/, '')
      const method = (req.method ?? 'GET').toUpperCase()
      try {
        if (method === 'POST' && route === '/intake') {
          const body = await readBody(req)
          const type = String(body.type ?? 'image/png')
          if (!IMAGE_TYPES.has(type)) return sendJson(res, 415, { ok: false, error: 'unsupported image type', type })

          // A real source file (Desktop bridge knows its path) is never copied
          // and never deleted: the OCR runs against the original.
          if (typeof body.sourcePath === 'string' && body.sourcePath.length > 0) {
            const probe = await recognise(body.sourcePath, config)
            return sendJson(res, 200, { ok: true, source: 'file', path: body.sourcePath, probe: publicProbe(probe) })
          }

          if (typeof body.data !== 'string' || body.data.length === 0) return sendJson(res, 400, { ok: false, error: 'missing data' })
          await cleanupIntake(config)
          await ensureDir(intakeDir(config))
          const stamp = new Date().toISOString().replace(/[:.]/g, '-')
          const ext = type === 'image/jpeg' || type === 'image/jpg' ? 'jpg' : type.split('/')[1]
          const name = `${stamp}-paste.${ext}`
          const target = join(intakeDir(config), name)
          const { writeFile } = await import('node:fs/promises')
          await writeFile(target, Buffer.from(body.data, 'base64'))
          const probe = await recognise(target, config)
          return sendJson(res, 200, { ok: true, source: 'clipboard', path: target, probe: publicProbe(probe) })
        }

        if (method === 'POST' && route === '/read') {
          const body = await readBody(req)
          if (typeof body.path !== 'string' || body.path.length === 0) return sendJson(res, 400, { ok: false, error: 'missing path' })
          const result = await recognise(body.path, config)
          const limit = Number(config.maxChars ?? 20000)
          const truncated = result.text.length > limit
          return sendJson(res, 200, {
            ok: true,
            path: result.path,
            chars: result.chars,
            verdict: result.verdict,
            text: truncated ? result.text.slice(0, limit) : result.text,
            truncated,
          })
        }

        if (method === 'POST' && route === '/discard') {
          const body = await readBody(req)
          let removed = false
          const root = intakeDir(config).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
          const target = typeof body.path === 'string' ? body.path.replace(/\\/g, '/').toLowerCase() : ''
          if (target.startsWith(root + '/')) {
            const { unlink } = await import('node:fs/promises')
            try {
              await unlink(body.path)
              removed = true
            } catch {
              removed = false
            }
          }
          return sendJson(res, 200, { ok: true, removed })
        }

        if (method === 'POST' && route === '/cleanup') {
          const removed = await cleanupIntake(config)
          return sendJson(res, 200, { ok: true, removed })
        }

        return sendJson(res, 404, { ok: false, error: 'unknown route' })
      } catch (error) {
        return sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
      }
    },
  })
  return disposer
}

function publicProbe(p) {
  return { chars: p.chars, lines: p.lines, coverage: p.coverage, verdict: p.verdict, preview: p.preview, width: p.width, height: p.height }
}
