import { Image as TauriImage } from '@tauri-apps/api/image'
import { readImage, writeImage, writeText } from '@tauri-apps/plugin-clipboard-manager'
import type { AiDrawPickedImage } from '../gateway/types'

type TauriClipboardImage = {
  size: () => Promise<{ width: number; height: number }>
  rgba: () => Promise<Uint8Array>
}

// 浏览器开发桥接没有 Tauri 宿主：复制能力降级到浏览器剪贴板，读取能力明确拒绝。
export function isTauriRuntime(): boolean {
  if (typeof window === 'undefined') return false
  const internals = (window as any).__TAURI_INTERNALS__
  return !!internals && typeof internals === 'object'
}

export const tauriClipboard = {
  writeText: async (text: string) => {
    if (!isTauriRuntime()) {
      await writeBrowserText(String(text || ''))
      return
    }
    await writeText(String(text || ''))
  },
  writeImage: async (dataUrl: string) => {
    if (!isTauriRuntime()) {
      await writeBrowserImage(dataUrl)
      return
    }
    await writeImage(await dataUrlToTauriImage(dataUrl))
  },
  readImage: async (): Promise<AiDrawPickedImage | null> => {
    if (!isTauriRuntime()) throw new Error('当前环境不支持读取剪贴板图片')
    return {
      name: '剪贴板图片.png',
      dataUrl: await tauriClipboardImageToPngDataUrl(await readImage()),
    }
  },
}

async function writeBrowserText(text: string) {
  if (!navigator.clipboard?.writeText) throw new Error('当前环境不支持复制文本')
  await navigator.clipboard.writeText(text)
}

async function writeBrowserImage(dataUrl: string) {
  const ClipboardItemCtor = (window as any).ClipboardItem
  if (!navigator.clipboard?.write || !ClipboardItemCtor) throw new Error('当前环境不支持复制图片')
  const response = await fetch(dataUrl)
  const blob = await response.blob()
  await navigator.clipboard.write([new ClipboardItemCtor({ [blob.type || 'image/png']: blob })])
}

async function dataUrlToTauriImage(dataUrl: string) {
  const image = await imageElementFromDataUrl(dataUrl)
  const width = image.naturalWidth || image.width
  const height = image.naturalHeight || image.height
  if (!width || !height) throw new Error('图片尺寸无效')

  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Canvas 不可用')
  ctx.drawImage(image, 0, 0, width, height)
  const rgba = ctx.getImageData(0, 0, width, height).data
  return TauriImage.new(new Uint8Array(rgba.buffer.slice(0)), width, height)
}

async function tauriClipboardImageToPngDataUrl(image: TauriClipboardImage) {
  const size = await image.size()
  const width = Number(size.width)
  const height = Number(size.height)
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) throw new Error('剪贴板图片尺寸无效')

  const rgba = await image.rgba()
  if (rgba.length !== width * height * 4) throw new Error('剪贴板图片像素数据无效')

  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Canvas 不可用')
  ctx.putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0)
  return canvas.toDataURL('image/png')
}

function imageElementFromDataUrl(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error('加载图片失败'))
    image.src = dataUrl
  })
}
