// JSFX の独自の画面（@gfx）を FX のダイアログに出す。画面用に処理をもう 1 つ動かし（@init と @slider）、@gfx を 1 秒に約 30 回描く。
// スライダーは FX の項目と同期する（画面で変わったら onChange、FX の項目の値が変わったら画面の側に入れる）。再生している JSFX があれば、メモリと変数を共有して音の処理の状態（メーターなど）を描く
import type { GuiHandle } from '../../../../plugin-sdk'
import type { PluginPackage } from '../external'
import { JsfxGfx, type GfxVars } from './gfx'
import { jsfxShared } from './compile'

/** 変換した処理（compile.ts）の、画面で使うところ */
interface GfxFx {
  env(sr: number, bs: number): void
  setSlider(i: number, v: number): void
  init(): void
  slider(): void
  gfx(): void
  hasGfx: boolean
  gfxSize: [number, number] | null
  bindGfx(g: unknown): void
  sget(id: number): string
  fmt(args: number[]): string
  sliderValue(i: number): number
  gfxVars: GfxVars
}

/** processor のソースから、変換した処理の本体を取り出す（index.ts の processorSource の形） */
const bodyOf = (processor: string) => {
  const a = processor.indexOf('const make = ')
  const b = processor.indexOf('\n// 状態')
  return a < 0 || b < 0 ? null : processor.slice(a + 13, b).replace(/;\s*$/, '')
}

/** 描く間隔（ミリ秒） */
const FRAME_MS = 33

/** 画面を持つ JSFX か（@gfx がある） */
export const jsfxHasGfx = (pkg: PluginPackage) => pkg.manifest.id.startsWith('jsfx.') && /hasGfx:true/.test(pkg.processor)

export function mountJsfxGui(pkg: PluginPackage, el: HTMLElement, values: Record<string, number>, onChange: (id: string, value: number) => void): GuiHandle | null {
  const body = bodyOf(pkg.processor)
  if (!body) return null
  // 再生している JSFX があれば、そのメモリと変数を共有して、音の処理の状態（メーターなど）を描く
  const shared = jsfxShared.get(pkg.manifest.id)
  const fx = (new Function(`return ${body}`)() as (s?: unknown) => GfxFx)(shared)
  if (!fx.hasGfx) return null
  // スライダー（つまみの id は s と番号）
  const sliders = pkg.manifest.params.map((p) => ({ id: p.id, index: Number(p.id.slice(1)) })).filter((s) => s.index > 0)
  const last = new Map<number, number>()
  const apply = (v: Record<string, number>) => {
    let changed = false
    for (const s of sliders) {
      const x = v[s.id]
      if (x === undefined || x === last.get(s.index)) continue
      fx.setSlider(s.index, x)
      last.set(s.index, x)
      changed = true
    }
    return changed
  }
  if (shared) {
    // 共有しているときは、@init と @slider を動かさない（音の処理の状態を消さない）。今のスライダーの値から始める
    for (const sl of sliders) last.set(sl.index, fx.sliderValue(sl.index))
  } else {
    fx.env(48000, 128)
    apply(values)
    fx.init()
    fx.slider()
  }

  const win = el.ownerDocument.defaultView ?? window
  const dpr = win.devicePixelRatio || 1
  // gfx_ext_retina を立てた JSFX には、画面の倍率を知らせて実際の画素で描かせる
  const retina = fx.gfxVars.gfx_ext_retina > 0
  if (retina) fx.gfxVars.gfx_ext_retina = dpr
  const [w, h] = fx.gfxSize ?? [400, 300]
  const scale = retina ? dpr : 1
  const canvas = el.ownerDocument.createElement('canvas')
  canvas.width = Math.round(w * scale)
  canvas.height = Math.round(h * scale)
  canvas.style.cssText = `display:block;width:${w}px;height:${h}px;touch-action:none`
  el.append(canvas)
  const gfx = new JsfxGfx(canvas, fx.gfxVars, (id) => fx.sget(id), (a) => fx.fmt(a))
  // 描画の部品に無い関数は何もしない（0 を返す）
  fx.bindGfx(new Proxy(gfx, { get: (t, k) => (typeof (t as unknown as Record<string | symbol, unknown>)[k] === 'function' ? ((t as unknown as Record<string | symbol, (...a: unknown[]) => unknown>)[k]).bind(t) : () => 0) }))

  // マウス（位置は描く画素で。ボタンは 1 左、2 右、64 中、修飾は 4 Ctrl、8 Shift、16 Alt）
  let buttons = 0
  const pos = (e: PointerEvent | WheelEvent) => {
    const r = canvas.getBoundingClientRect()
    fx.gfxVars.mouse_x = ((e.clientX - r.left) / r.width) * canvas.width
    fx.gfxVars.mouse_y = ((e.clientY - r.top) / r.height) * canvas.height
  }
  const caps = (e: PointerEvent | WheelEvent) => (buttons & 1 ? 1 : 0) | (buttons & 2 ? 2 : 0) | (buttons & 4 ? 64 : 0) | (e.ctrlKey || e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0) | (e.altKey ? 16 : 0)
  const onPointer = (e: PointerEvent) => {
    buttons = e.buttons
    pos(e)
    fx.gfxVars.mouse_cap = caps(e)
    if (e.type === 'pointerdown') canvas.setPointerCapture(e.pointerId)
  }
  const onWheel = (e: WheelEvent) => {
    e.preventDefault()
    pos(e)
    fx.gfxVars.mouse_wheel += -Math.sign(e.deltaY) * 120
    fx.gfxVars.mouse_hwheel += Math.sign(e.deltaX) * 120
  }
  const noMenu = (e: Event) => e.preventDefault()
  canvas.addEventListener('pointerdown', onPointer)
  canvas.addEventListener('pointermove', onPointer)
  canvas.addEventListener('pointerup', onPointer)
  canvas.addEventListener('wheel', onWheel, { passive: false })
  canvas.addEventListener('contextmenu', noMenu)

  let alive = true
  let failed = false
  const timer = win.setInterval(() => {
    if (!alive || failed) return
    try {
      gfx.beginFrame()
      fx.gfx()
      // 画面で動いたスライダーを FX の項目に入れる
      let moved = false
      for (const s of sliders) {
        const x = fx.sliderValue(s.index)
        if (x !== last.get(s.index)) {
          last.set(s.index, x)
          onChange(s.id, x)
          moved = true
        }
      }
      if (moved && !shared) fx.slider()
    } catch (e) {
      failed = true
      console.warn(`plugin ${pkg.manifest.id}: gfx`, e)
    }
  }, FRAME_MS)

  return {
    size: [w, h],
    setScale: (s) => {
      canvas.style.width = `${w * s}px`
      canvas.style.height = `${h * s}px`
    },
    update: (v) => {
      // 共有しているときは、音の処理の側が値を受け取る
      if (!shared && apply(v)) fx.slider()
    },
    dispose: () => {
      alive = false
      win.clearInterval(timer)
      canvas.remove()
    },
  }
}
