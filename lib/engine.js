/**
 * Bundled OCR engine: PaddleOCR models on onnxruntime-node, decoded with Jimp.
 *
 * Nothing here needs Python or a compiler: @gutenye/ocr-node ships the ONNX
 * models and onnxruntime-node ships prebuilt binaries, and Jimp is pure JS.
 * Phone photos are rarely upright, so a weak reading triggers rotation retries
 * and the best one wins.
 */
import { writeFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const ROTATIONS = [0, 270, 90, 180]
const STRONG_CHARS = 80
const ACCEPT_CHARS = 60
const ACCEPT_SCORE = 0.85

let ocrPromise = null

async function getOcr() {
  if (ocrPromise === null) {
    ocrPromise = (async () => {
      const { default: Ocr } = await import('@gutenye/ocr-node')
      return Ocr.create()
    })()
  }
  return ocrPromise
}

function polygonArea(box) {
  let area = 0
  for (let i = 0; i < box.length; i += 1) {
    const [x1, y1] = box[i]
    const [x2, y2] = box[(i + 1) % box.length]
    area += x1 * y2 - x2 * y1
  }
  return Math.abs(area) / 2
}

function summarise(result) {
  const texts = Array.isArray(result?.texts) ? result.texts : []
  if (texts.length === 0) return { text: '', chars: 0, lines: 0, score: 0, textArea: 0 }
  const text = texts.map((t) => t.text).join('\n')
  const scores = texts.map((t) => Number(t.mean ?? 0))
  const textArea = texts.reduce((sum, t) => sum + polygonArea(t.box ?? []), 0)
  return {
    text,
    chars: text.replace(/\s+/g, '').length,
    lines: texts.length,
    score: scores.reduce((a, b) => a + b, 0) / scores.length,
    textArea,
  }
}

async function readOnce(pathArg) {
  const ocr = await getOcr()
  return summarise(await ocr.detect(pathArg))
}

async function rotateTo(pathArg, angle) {
  const { Jimp } = await import('jimp')
  const image = await Jimp.read(pathArg)
  image.rotate(angle)
  const buffer = await image.getBuffer('image/png')
  const target = join(tmpdir(), `dsh-ocr-rot-${process.pid}-${Date.now()}-${angle}.png`)
  await writeFile(target, buffer)
  return target
}

async function dimensions(pathArg) {
  const { Jimp } = await import('jimp')
  const image = await Jimp.read(pathArg)
  return { width: image.bitmap.width, height: image.bitmap.height }
}

export async function analyse(pathArg) {
  const { width, height } = await dimensions(pathArg)
  const attempts = []
  const first = { ...(await readOnce(pathArg)), angle: 0 }
  attempts.push(first)
  let best = first

  if (!(first.chars >= STRONG_CHARS && first.score >= ACCEPT_SCORE)) {
    for (const angle of ROTATIONS.slice(1)) {
      let rotated
      try {
        rotated = await rotateTo(pathArg, angle)
      } catch {
        continue
      }
      try {
        const outcome = { ...(await readOnce(rotated)), angle }
        attempts.push(outcome)
        const weight = outcome.chars * (0.5 + outcome.score)
        const bestWeight = best.chars * (0.5 + best.score)
        if (weight > bestWeight) best = outcome
      } catch {
        // a rotation that fails to decode simply does not compete
      } finally {
        await unlink(rotated).catch(() => {})
      }
      if (best.chars >= STRONG_CHARS && best.score >= ACCEPT_SCORE) break
    }
  }

  const total = Math.max(1, width * height)
  return {
    text: best.text,
    chars: best.chars,
    lines: best.lines,
    score: Number(best.score.toFixed(4)),
    textArea: best.textArea,
    coverage: Number((best.textArea / total).toFixed(4)),
    rotation: best.angle,
    width,
    height,
    engine: 'onnx',
    attempts: attempts.map((a) => ({ angle: a.angle, chars: a.chars, score: Number(a.score.toFixed(3)) })),
  }
}

export async function warm() {
  await getOcr()
  return true
}
