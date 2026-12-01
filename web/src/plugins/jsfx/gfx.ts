// JSFX の @gfx の描画（gfx_rect、gfx_drawstr、gfx_blit など）を Canvas で行う。変換した処理（compile.ts）の GFX から呼ばれる。
// 色と位置などは処理の変数（gfx_r、gfx_x など。gfxVars）で受け渡す。gfx_dest が 0 以上なら、その番号のオフスクリーンの画像に描く

/** 処理の変数（compile.ts の gfxVars） */
export type GfxVars = Record<'gfx_r' | 'gfx_g' | 'gfx_b' | 'gfx_a' | 'gfx_a2' | 'gfx_x' | 'gfx_y' | 'gfx_w' | 'gfx_h' | 'gfx_mode' | 'gfx_clear' | 'gfx_dest' | 'gfx_texth' | 'gfx_ext_retina' | 'mouse_x' | 'mouse_y' | 'mouse_cap' | 'mouse_wheel' | 'mouse_hwheel', number>

type Surface = HTMLCanvasElement | OffscreenCanvas
type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D

const clamp01 = (v: number) => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0)

export class JsfxGfx {
  private readonly canvas: HTMLCanvasElement
  private readonly main: CanvasRenderingContext2D
  private readonly v: GfxVars
  private readonly sget: (id: number) => string
  private readonly fmt: (args: number[]) => string
  /** オフスクリーンの画像（番号 → 画像） */
  private readonly images = new Map<number, Surface>()
  /** gfx_setfont で決めた字体（番号 → CSS の font と高さ） */
  private readonly fonts = new Map<number, { css: string; h: number }>()
  private font = { css: '13px sans-serif', h: 13 }

  constructor(canvas: HTMLCanvasElement, vars: GfxVars, sget: (id: number) => string, fmt: (args: number[]) => string) {
    this.canvas = canvas
    this.main = canvas.getContext('2d')!
    this.v = vars
    this.sget = sget
    this.fmt = fmt
    this.v.gfx_texth = this.font.h
  }

  /** 1 回分の描画の前（画面の大きさを知らせ、gfx_clear の色で塗る。-1 なら塗らない） */
  beginFrame() {
    this.v.gfx_w = this.canvas.width
    this.v.gfx_h = this.canvas.height
    this.v.gfx_dest = -1
    const c = this.v.gfx_clear
    if (c >= 0) {
      const n = Math.floor(c)
      this.main.fillStyle = `rgb(${n & 255},${(n >> 8) & 255},${(n >> 16) & 255})`
      this.main.fillRect(0, 0, this.canvas.width, this.canvas.height)
    }
  }

  /** 今の描く先（gfx_dest） */
  private ctx(): Ctx {
    const d = Math.floor(this.v.gfx_dest)
    if (d < 0) return this.main
    let img = this.images.get(d)
    if (!img) {
      img = new OffscreenCanvas(1, 1)
      this.images.set(d, img)
    }
    return img.getContext('2d') as Ctx
  }

  /** 今の色と重ね方を当てる */
  private paint(c: Ctx) {
    const { gfx_r: r, gfx_g: g, gfx_b: b, gfx_a: a } = this.v
    const color = `rgba(${Math.round(clamp01(r) * 255)},${Math.round(clamp01(g) * 255)},${Math.round(clamp01(b) * 255)},${clamp01(a)})`
    c.fillStyle = color
    c.strokeStyle = color
    c.lineWidth = 1
    c.globalCompositeOperation = Math.floor(this.v.gfx_mode) & 1 ? 'lighter' : 'source-over'
    c.font = this.font.css
    c.textBaseline = 'top'
    return c
  }

  set(r: number, g = r, b = r, a = 1, mode = 0, dest?: number) {
    Object.assign(this.v, { gfx_r: r, gfx_g: g, gfx_b: b, gfx_a: a, gfx_mode: mode })
    if (dest !== undefined) this.v.gfx_dest = dest
    return 0
  }

  rect(x: number, y: number, w: number, h: number, filled = 1) {
    const c = this.paint(this.ctx())
    if (filled) c.fillRect(Math.floor(x), Math.floor(y), Math.floor(w), Math.floor(h))
    else c.strokeRect(Math.floor(x) + 0.5, Math.floor(y) + 0.5, Math.floor(w) - 1, Math.floor(h) - 1)
    return 0
  }

  line(x: number, y: number, x2: number, y2: number) {
    const c = this.paint(this.ctx())
    c.beginPath()
    c.moveTo(x + 0.5, y + 0.5)
    c.lineTo(x2 + 0.5, y2 + 0.5)
    c.stroke()
    return 0
  }

  lineto(x: number, y: number) {
    this.line(this.v.gfx_x, this.v.gfx_y, x, y)
    this.v.gfx_x = x
    this.v.gfx_y = y
    return 0
  }

  circle(x: number, y: number, r: number, fill = 0) {
    const c = this.paint(this.ctx())
    c.beginPath()
    c.arc(x, y, Math.max(0, r), 0, Math.PI * 2)
    if (fill) c.fill()
    else c.stroke()
    return 0
  }

  /** 弧（角度はラジアン。0 が上で、時計回り） */
  arc(x: number, y: number, r: number, a1: number, a2: number) {
    const c = this.paint(this.ctx())
    c.beginPath()
    c.arc(x, y, Math.max(0, r), a1 - Math.PI / 2, a2 - Math.PI / 2)
    c.stroke()
    return 0
  }

  roundrect(x: number, y: number, w: number, h: number, r: number) {
    const c = this.paint(this.ctx())
    c.beginPath()
    c.roundRect(x + 0.5, y + 0.5, w, h, Math.max(0, r))
    c.stroke()
    return 0
  }

  triangle(...p: number[]) {
    const c = this.paint(this.ctx())
    c.beginPath()
    c.moveTo(p[0], p[1])
    for (let i = 2; i + 1 < p.length; i += 2) c.lineTo(p[i], p[i + 1])
    c.closePath()
    c.fill()
    return 0
  }

  gradrect(x: number, y: number, w: number, h: number, r: number, g: number, b: number, a: number) {
    const c = this.ctx()
    c.fillStyle = `rgba(${Math.round(clamp01(r) * 255)},${Math.round(clamp01(g) * 255)},${Math.round(clamp01(b) * 255)},${clamp01(a)})`
    c.fillRect(x, y, w, h)
    return 0
  }

  /** 文字を gfx_x、gfx_y から描き、gfx_x を進める。flags の 1 は横の中央、2 は右寄せ、4 は縦の中央、8 は下寄せ（right、bottom までの枠で） */
  drawstr(id: number, flags = 0, right?: number, bottom?: number) {
    return this.text(this.sget(id), flags, right, bottom)
  }

  drawnumber(n: number, digits = 0) {
    return this.text(n.toFixed(Math.max(0, Math.floor(digits))))
  }

  drawchar(ch: number) {
    return this.text(String.fromCharCode(Math.floor(ch)))
  }

  printf(...args: number[]) {
    return this.text(this.fmt(args))
  }

  private text(s: string, flags = 0, right?: number, bottom?: number) {
    const c = this.paint(this.ctx())
    const w = c.measureText(s).width
    let x = this.v.gfx_x
    let y = this.v.gfx_y
    if (right !== undefined && flags & 1) x = x + (right - x - w) / 2
    else if (right !== undefined && flags & 2) x = right - w
    if (bottom !== undefined && flags & 4) y = y + (bottom - y - this.font.h) / 2
    else if (bottom !== undefined && flags & 8) y = bottom - this.font.h
    c.fillText(s, x, y)
    this.v.gfx_x = x + w
    return 0
  }

  /** 文字の大きさ（[幅, 高さ]。呼んだ側の変数に入る） */
  measurestr(id: number) {
    const c = this.main
    c.font = this.font.css
    return [c.measureText(this.sget(id)).width, this.font.h]
  }

  measurechar(ch: number) {
    const c = this.main
    c.font = this.font.css
    return [c.measureText(String.fromCharCode(Math.floor(ch))).width, this.font.h]
  }

  /** 字体を決める（idx の番号に face と size を覚える。face を省くと、前に覚えた idx の字体に戻す。flags は 'b'、'i' の文字の番号） */
  setfont(idx: number, face?: number, size?: number, flags = 0) {
    if (face !== undefined && size !== undefined) {
      const name = this.sget(face) || 'sans-serif'
      const f = [flags, flags >> 8, flags >> 16].map((c) => String.fromCharCode(c & 255))
      const css = `${f.includes('i') ? 'italic ' : ''}${f.includes('b') ? 'bold ' : ''}${Math.max(1, Math.round(size))}px "${name}", sans-serif`
      this.fonts.set(Math.floor(idx), { css, h: Math.round(size) })
    }
    this.font = this.fonts.get(Math.floor(idx)) ?? { css: '13px sans-serif', h: 13 }
    this.v.gfx_texth = this.font.h
    return 1
  }

  setpixel(r: number, g: number, b: number) {
    const c = this.ctx()
    c.fillStyle = `rgb(${Math.round(clamp01(r) * 255)},${Math.round(clamp01(g) * 255)},${Math.round(clamp01(b) * 255)})`
    c.fillRect(Math.floor(this.v.gfx_x), Math.floor(this.v.gfx_y), 1, 1)
    return 0
  }

  getpixel() {
    const d = this.ctx().getImageData(Math.floor(this.v.gfx_x), Math.floor(this.v.gfx_y), 1, 1).data
    return [d[0] / 255, d[1] / 255, d[2] / 255]
  }

  /** オフスクリーンの画像の大きさを決める（中身は消える） */
  setimgdim(img: number, w: number, h: number) {
    const s = new OffscreenCanvas(Math.max(1, Math.floor(w)), Math.max(1, Math.floor(h)))
    this.images.set(Math.floor(img), s)
    return 1
  }

  getimgdim(img: number) {
    const s = Math.floor(img) < 0 ? this.canvas : this.images.get(Math.floor(img))
    return s ? [s.width, s.height] : [0, 0]
  }

  /**
   * 画像を今の描く先へ写す。引数が 3 つまでなら gfx_x、gfx_y へ scale 倍で、それより多ければ
   * (src, scale, rotation, srcx, srcy, srcw, srch, destx, desty, destw, desth) の形
   */
  blit(src: number, scale = 1, rotation = 0, ...rest: number[]) {
    const from = Math.floor(src) < 0 ? this.canvas : this.images.get(Math.floor(src))
    if (!from) return 0
    const c = this.ctx()
    c.save()
    c.globalAlpha = clamp01(this.v.gfx_a)
    c.globalCompositeOperation = Math.floor(this.v.gfx_mode) & 1 ? 'lighter' : 'source-over'
    if (rest.length >= 8) {
      const [sx, sy, sw, sh, dx, dy, dw, dh] = rest
      if (rotation) {
        c.translate(dx + dw / 2, dy + dh / 2)
        c.rotate(rotation)
        c.drawImage(from, sx, sy, sw, sh, -dw / 2, -dh / 2, dw, dh)
      } else c.drawImage(from, sx, sy, sw, sh, dx, dy, dw, dh)
    } else {
      const w = from.width * scale
      const h = from.height * scale
      c.translate(this.v.gfx_x + w / 2, this.v.gfx_y + h / 2)
      if (rotation) c.rotate(rotation)
      c.drawImage(from, -w / 2, -h / 2, w, h)
    }
    c.restore()
    return 0
  }

  /** 対応しないもの（画像の読み込み、キー入力など）は 0 か -1 */
  loadimg() {
    return -1
  }

  getchar() {
    return 0
  }

  blurto() {
    return 0
  }

  muladdrect() {
    return 0
  }

  update() {
    return 0
  }
}
