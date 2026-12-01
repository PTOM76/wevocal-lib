// ネイティブ版で、VST 自身の画面を Windows のウィンドウに出す（wevocal-lib/native の editor.rs）。画面用のインスタンスを音の処理とは別に開き、
// 画面で動いたつまみは取りに行って onChange で FX の項目に入れ、FX の項目の値は画面用のインスタンスに送る。画面は FX のダイアログの中に埋め込む（サブウィンドウでも）
import type { GuiHandle } from '../../../../plugin-sdk'
import type { PluginPackage } from '../external'
import { NATIVE_BASE } from '../../native'

/** 画面で動いたつまみを取りに行く間隔（ミリ秒） */
const POLL = 60

const text = () =>
  document.documentElement.lang.startsWith('ja')
    ? { shown: 'プラグインの画面を別のウィンドウで表示しています', front: '前に表示' }
    : { shown: 'The plug-in window is shown separately', front: 'Bring to front' }

/** つまみの値だけを送る（音は送らない）。本文は [u32 n][f32 × n] */
function sendValues(id: number, values: number[]) {
  const body = new Float32Array(1 + values.length)
  new Uint32Array(body.buffer, 0, 1)[0] = values.length
  body.set(values, 1)
  return fetch(`${NATIVE_BASE}/vst/process?id=${id}`, { method: 'POST', body })
}

/** 画面を開く。ネイティブで開けない（VST3、32 ビット、画面が無い）ときは null */
export async function mountNativeVstGui(pkg: PluginPackage, el: HTMLElement, values: Record<string, number>, onChange: (id: string, value: number) => void): Promise<GuiHandle | null> {
  if (!pkg.dll) return null
  const params = pkg.manifest.params
  const byIndex = (v: Record<string, number>) => params.map((p) => v[p.id] ?? Number.NaN)
  const name = `${pkg.manifest.id.replace(/[^\w.-]/g, '_')}.dll`
  const opened = await fetch(`${NATIVE_BASE}/vst/open?sr=48000&block=1024&name=${encodeURIComponent(name)}`, { method: 'POST', body: pkg.dll.slice(0) })
  if (!opened.ok) return null
  const { id } = (await opened.json()) as { id: number }
  const close = () => void fetch(`${NATIVE_BASE}/vst/close?id=${id}`, { method: 'POST' }).catch(() => {})
  await sendValues(id, byIndex(values))
  // FX のダイアログの中に埋め込む。サブウィンドウにあるときは、そのウィンドウのタイトルを一時的に印にして、ネイティブ側に探してもらう
  const win = el.ownerDocument.defaultView ?? window
  const sub = win !== window
  const embed = true
  const dpr = () => win.devicePixelRatio || 1
  const box = document.createElement('div')
  el.append(box)
  const title = encodeURIComponent(pkg.manifest.lang?.ja_jp?.name ?? pkg.manifest.id)
  const at = () => {
    const r = box.getBoundingClientRect()
    return { x: Math.round(r.left * dpr()), y: Math.round(r.top * dpr()), visible: box.isConnected && r.width > 0 }
  }
  const mark = `__wevocal_embed_${id}__`
  const prevTitle = win.document.title
  const show = async () => {
    if (sub) {
      win.document.title = mark
      // ウィンドウのタイトルに反映されるのを待つ（アプリがページのタイトルを窓のタイトルにする）
      await new Promise((r) => setTimeout(r, 200))
    }
    const p = at()
    return fetch(`${NATIVE_BASE}/vst/editor/open?id=${id}&title=${title}${embed ? `&x=${p.x}&y=${p.y}` : ''}${sub ? `&parent=${encodeURIComponent(mark)}` : ''}`, { method: 'POST' })
  }
  const opened2 = await show().catch(() => null)
  if (!opened2?.ok) {
    if (sub) win.document.title = prevTitle
    box.remove()
    close()
    return null
  }
  let alive = true
  let raf = 0
  if (embed) {
    // 画面の大きさ（開くのは UI のスレッドなので、できるまで待つ）に合わせて場所を取り、ダイアログの動きに合わせて子のウィンドウを動かす
    let size: { w: number; h: number } | null = null
    for (let k = 0; k < 40 && !size; k++) {
      await new Promise((r) => setTimeout(r, 50))
      const r = await fetch(`${NATIVE_BASE}/vst/editor/size?id=${id}`).catch(() => null)
      const text = r?.ok ? await r.text() : ''
      size = text ? (JSON.parse(text) as { w: number; h: number }) : null
    }
    // 埋め込みが済んだら、サブウィンドウのタイトルを戻す
    if (sub) win.document.title = prevTitle
    if (size) {
      box.style.width = `${size.w / dpr()}px`
      box.style.height = `${size.h / dpr()}px`
    }
    let last = ''
    const follow = () => {
      if (!alive) return
      const p = at()
      const key = `${p.x},${p.y},${p.visible}`
      if (key !== last) {
        last = key
        void fetch(`${NATIVE_BASE}/vst/editor/move?id=${id}&x=${p.x}&y=${p.y}&show=${p.visible ? 1 : 0}`, { method: 'POST' }).catch(() => {})
      }
      raf = win.requestAnimationFrame(follow)
    }
    follow()
  } else {
    // ダイアログの中の表示（別のウィンドウで出していることと、前に出すボタン）
    const t = text()
    box.style.cssText = 'display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;padding:16px;font-size:13px;opacity:0.85'
    const label = document.createElement('div')
    label.textContent = t.shown
    const button = document.createElement('button')
    button.textContent = t.front
    button.style.cssText = 'font:inherit;padding:4px 12px;cursor:pointer;background:transparent;color:inherit;border:1px solid currentColor;border-radius:4px'
    button.onclick = () => void show()
    box.append(label, button)
  }
  // 画面で動いたつまみ
  const timer = setInterval(async () => {
    if (!alive) return
    const r = await fetch(`${NATIVE_BASE}/vst/changes?id=${id}`).catch(() => null)
    if (!r?.ok) return
    for (const [i, v] of (await r.json()) as [number, number][]) if (params[i]) onChange(params[i].id, v)
  }, POLL)
  return {
    update: (v) => void sendValues(id, byIndex(v)).catch(() => {}),
    dispose: () => {
      alive = false
      win.cancelAnimationFrame(raf)
      clearInterval(timer)
      box.remove()
      close()
    },
  }
}
