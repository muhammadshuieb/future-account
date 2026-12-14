/** Max long edge after resize — keeps receipts/docs sharp. */
const MAX_EDGE = 3200
/** Prefer staying under this after encode (bytes). */
const TARGET_BYTES = 4 * 1024 * 1024
/** High quality — visually near-lossless for photos/scans. */
const QUALITY_HIGH = 0.92
const QUALITY_MIN = 0.82

const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp'])

function isImageFile(file: File): boolean {
  if (IMAGE_TYPES.has(file.type)) return true
  const name = file.name.toLowerCase()
  return /\.(jpe?g|png|webp)$/i.test(name)
}

function outputType(file: File): 'image/jpeg' | 'image/webp' | 'image/png' {
  if (file.type === 'image/webp') return 'image/webp'
  if (file.type === 'image/png') {
    // Large camera PNGs compress poorly — use JPEG for size while keeping detail.
    return 'image/jpeg'
  }
  return 'image/jpeg'
}

function outputName(original: string, mime: string): string {
  const base = original.replace(/\.[^.]+$/, '') || 'image'
  if (mime === 'image/webp') return `${base}.webp`
  if (mime === 'image/png') return `${base}.png`
  return `${base}.jpg`
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('image_encode_failed'))),
      type,
      quality,
    )
  })
}

/**
 * Compress / downscale an image for upload while preserving visual sharpness.
 * Non-images are returned unchanged. Already-small images stay as-is.
 */
export async function prepareAttachmentFile(file: File): Promise<File> {
  if (!isImageFile(file)) return file

  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(file)
  } catch {
    return file
  }

  const { width, height } = bitmap
  const longEdge = Math.max(width, height)
  const needsResize = longEdge > MAX_EDGE
  const needsCompress = file.size > TARGET_BYTES || needsResize

  if (!needsCompress) {
    bitmap.close()
    return file
  }

  const scale = needsResize ? MAX_EDGE / longEdge : 1
  const w = Math.max(1, Math.round(width * scale))
  const h = Math.max(1, Math.round(height * scale))

  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')
  if (!ctx) {
    bitmap.close()
    return file
  }

  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(bitmap, 0, 0, w, h)
  bitmap.close()

  const type = outputType(file)
  let quality = QUALITY_HIGH
  let blob = await canvasToBlob(canvas, type, quality)

  // Nudge quality down only if still oversized — keep sharpness priority.
  while (blob.size > TARGET_BYTES && quality > QUALITY_MIN) {
    quality = Math.max(QUALITY_MIN, quality - 0.04)
    blob = await canvasToBlob(canvas, type, quality)
  }

  // If somehow larger than original after encode, keep the original.
  if (blob.size >= file.size && !needsResize) {
    return file
  }

  return new File([blob], outputName(file.name, type), {
    type: blob.type || type,
    lastModified: Date.now(),
  })
}
