// JSFX の変換のテスト（自作の短い JSFX で、スライダーの読み取りと、処理の結果を確かめる）
import { describe, expect, it } from 'vitest'
import { compileJsfx, parseJsfx, preprocess } from './compile'
import { jsfxPackage } from './index'

type Fx = { env(sr: number, bs: number): void; setSlider(i: number, v: number): void; init(): void; slider(): void; block(): void; sample(L: Float32Array, R: Float32Array, i: number): void; latency(): number }

/** 変換して、スライダーの既定値で @init と @slider まで済ませる */
function load(text: string, values: Record<number, number> = {}): Fx {
  const info = parseJsfx(text)
  const fx = (new Function(`return ${compileJsfx(info, 1 << 16)}`)() as () => Fx)()
  fx.env(48000, 4)
  for (const s of info.sliders) fx.setSlider(s.index, values[s.index] ?? s.default)
  fx.init()
  fx.slider()
  return fx
}

/** 入力を 1 ブロック通す */
function run(fx: Fx, input: number[]): [number[], number[]] {
  const L = Float32Array.from(input)
  const R = Float32Array.from(input)
  fx.env(48000, input.length)
  fx.block()
  for (let i = 0; i < input.length; i++) fx.sample(L, R, i)
  return [[...L], [...R]]
}

const GAIN = `desc:Test Gain
slider1:gain_db=0<-24,24,0.1>Gain (dB)
slider2:0<0,2,1{Both,Left,Right}>Channel
slider3:-0.5<0,1>-Hidden

@slider
g = 10^(gain_db/20);

@sample
slider2 == 0 || slider2 == 1 ? spl0 *= g;
slider2 == 0 || slider2 == 2 ? spl1 *= g;
`

describe('JSFX', () => {
  it('スライダーの行を読む', () => {
    const info = parseJsfx(GAIN)
    expect(info.desc).toBe('Test Gain')
    expect(info.sliders.map((s) => [s.index, s.variable, s.default, s.min, s.max, s.step, s.hidden])).toEqual([
      [1, 'gain_db', 0, -24, 24, 0.1, false],
      [2, undefined, 0, 0, 2, 1, false],
      [3, undefined, -0.5, 0, 1, 0, true],
    ])
    expect(info.sliders[1].choices).toEqual(['Both', 'Left', 'Right'])
    expect(info.sliders[0].name).toBe('Gain (dB)')
  })

  it('名前で書いたスライダーと、選択肢で処理を変える', () => {
    const fx = load(GAIN, { 1: 20 * Math.log10(2), 2: 1 })
    const [L, R] = run(fx, [0.25, -0.5])
    expect(L[0]).toBeCloseTo(0.5)
    expect(L[1]).toBeCloseTo(-1)
    expect(R[0]).toBeCloseTo(0.25)
  })

  it('メモリを使うディレイ（x[i]、%、余り）', () => {
    const fx = load(`desc:Delay
slider1:2<1,8,1>Length
@init
buf = 0; pos = 0;
@slider
len = slider1;
@sample
d = buf[pos];
buf[pos] = spl0;
pos = (pos + 1) % len;
spl0 = d;
spl1 = d;
`)
    const [L] = run(fx, [1, 2, 3, 4, 5])
    expect(L).toEqual([0, 0, 1, 2, 3])
  })

  it('loop、while、関数、local、三項、比較、論理', () => {
    const fx = load(`desc:Logic
@init
function sum3(a b c) local(t) ( t = a + b; t + c; );
function fact(n) local(r) ( r = 1; while (n > 1) ( r *= n; n -= 1; ); r; );
acc = 0;
loop(4, acc += 2);
w = 0;
while ( w += 1; w < 3; );
x = sum3(1, 2, 3);
f = fact(5);
t1 = 1 == 1.000001 ? 7 : 8;
t2 = (0 && (boom = 1)) || 5 > 4;
m = 7 % 3;
p = 2 ^ 3 ^ 2;
b = (6 | 1) & 5;
@sample
spl0 = acc; spl1 = w;
`)
    const [L, R] = run(fx, [0])
    expect(L[0]).toBe(8)
    expect(R[0]).toBe(3)
    const probe = load(`desc:Probe
@init
function sum3(a b c) local(t) ( t = a + b; t + c; );
x = sum3(1, 2, 3);
@sample
spl0 = x; spl1 = 2 ^ 3 ^ 2;
`)
    const [pl, pr] = run(probe, [0])
    expect(pl[0]).toBe(6)
    expect(pr[0]).toBe(512)
  })

  it('真偽、余り、ビット演算、短絡', () => {
    const fx = load(`desc:Ops
@init
boom = 0;
a = (0 && (boom = 1)) || (3 > 2);
b = 7 % 3;
c = (6 | 1) & 5;
d = !0;
e = -2 < -1;
@sample
spl0 = a + b * 10 + c * 100 + d * 1000 + e * 10000 + boom * 100000;
`)
    const [L] = run(fx, [0])
    expect(L[0]).toBe(1 + 10 + 500 + 1000 + 10000)
  })

  it('遅れ（pdc_delay）と、パッケージ', async () => {
    const pkg = await jsfxPackage(`desc:Lookahead
slider1:5<0,10,1>Amount
@init
pdc_delay = 64;
@sample
spl0 = spl0;
`, 'look.jsfx')
    expect(pkg.manifest.id).toMatch(/^jsfx\.lookahead-[0-9a-f]{12}$/)
    expect(pkg.manifest.format).toBe('wevocal')
    expect(pkg.manifest.latency).toBe(64)
    expect(pkg.manifest.params).toMatchObject([{ id: 's1', min: 0, max: 10, default: 5, step: 1 }])
    expect(pkg.processor).toContain('registerProcessor')
  })

  it('@serialize で状態を書き出し、別のインスタンスで読み込む（file_var、file_mem、file_avail）', () => {
    const src = `desc:State
@init
learned = 0;
mem = 100;
@sample
learned += 1;
mem[0] = 5; mem[1] = 6;
@serialize
file_var(0, learned);
file_mem(0, mem, 2);
avail = file_avail(0);
`
    type Ser = Fx & { save(): Float64Array; load(a: Float64Array): void; hasSerialize: boolean }
    const a = load(src) as Ser
    run(a, [0, 0, 0])
    const saved = a.save()
    expect([...saved]).toEqual([3, 5, 6])
    const b = load(src) as Ser
    expect(b.hasSerialize).toBe(true)
    b.load(saved)
    const again = b.save()
    expect([...again]).toEqual([3, 5, 6])
  })

  it('processor の中の base64 の出し入れが元に戻る', async () => {
    const pkg = await jsfxPackage('desc:B\n@serialize\nfile_var(0, x);\n', 'b.jsfx')
    const code = pkg.processor.split('class JsfxProcessor')[0].replace(/^const make = [\s\S]*?\n\}\)\n;?/m, '')
    const { toB64, fromB64 } = new Function(`${code.slice(code.indexOf('const B64'))}; return { toB64, fromB64 }`)() as { toB64(f: Float64Array): string; fromB64(s: string): Float64Array }
    for (const v of [[], [1], [1.5, -2, 3e10], [0.1, 0.2, 0.3, 0.4, 0.5]]) {
      const f = Float64Array.from(v)
      const s = toB64(f)
      expect(s).toBe(Buffer.from(f.buffer).toString('base64'))
      expect([...fromB64(s)]).toEqual(v)
    }
  })

  it('import を取り込む（同じフォルダー、Effects からの相対、入れ子）。見つからなければエラー', async () => {
    const files: Record<string, string> = {
      'mine/util.jsfx-inc': 'import common/base.jsfx-inc\n@init\nfunction twice(x) ( base(x) * 2; );\n',
      'common/base.jsfx-inc': '@init\nfunction base(x) ( x + 1; );\n',
    }
    const resolve = async (p: string) => files[p] ?? null
    const pkg = await jsfxPackage('desc:Uses import\nimport util.jsfx-inc\n@init\nk = twice(3);\n@sample\nspl0 = k;\n', 'mine/main.jsfx', resolve)
    const body = pkg.processor.slice(pkg.processor.indexOf('const make = ') + 13, pkg.processor.indexOf('\n// 状態'))
    const fx = (new Function(`return ${body.replace(/;\s*$/, '')}`)() as () => Fx)()
    fx.env(48000, 1)
    fx.init()
    expect(run(fx, [0])[0][0]).toBe(8)
    await expect(jsfxPackage('desc:X\nimport nothing.jsfx-inc\n@sample\n', 'x.jsfx', resolve)).rejects.toMatchObject({ code: 'jsfx' })
  })

  it('演算子の右側の代入（a && b *= -1）と、spl(n)、slider(n) への代入', () => {
    const fx = load(`desc:Targets
slider1:1<0,1,1>Invert
slider2:0<0,10>Other
@sample
x = spl0;
slider1 && x *= -1;
spl(1) = spl(0) * 2;
slider(2) = 3;
spl0 = x + slider2;
`)
    const [L, R] = run(fx, [0.5])
    expect(L[0]).toBe(-0.5 + 3)
    expect(R[0]).toBe(1)
  })

  it('名前空間（obj.f()、this.、instance、* の引数）と static', () => {
    const fx = load(`desc:Namespaces
@init
function counter() instance(n) ( n += 1; );
function tick() static(c) ( c += 1; );
function step_child() ( this.v += 10; );
function step_parent() ( this.v += 1; this.kid.step_child(); );
function fill(buf*) ( buf.size = 3; buf.size; );
a.counter(); a.counter(); b.counter();
tick(); tick(); tick();
p.step_parent();
filled = fill(mybuf);
@sample
spl0 = a.n * 100 + b.n * 10 + tick() ;
spl1 = p.v + p.kid.v + mybuf.size * 1000;
`)
    const [L, R] = run(fx, [0])
    expect(L[0]).toBe(200 + 10 + 4)
    expect(R[0]).toBe(1 + 10 + 3000)
  })

  it('同じ名前で引数の数が違う関数、三項への代入、単項のあとの代入、長い数', () => {
    const fx = load(`desc:More
@init
function f(a) ( f(a, 10); );
function f(a b) ( a + b; );
lo = 5; hi = 5;
(1 < 0 ? lo : hi) -= 2;
z = -w = 3;
big = 0.000000000000000000000000000000000000000000000000000000000000000000000001;
@sample
spl0 = f(1) * 1000 + lo * 100 + hi * 10 + w;
spl1 = z + (big > 0);
`)
    const [L, R] = run(fx, [0])
    expect(L[0]).toBe(11000 + 500 + 30 + 3)
    expect(R[0]).toBe(-3 + 1)
  })

  it('前処理（<? ?>）を動かして、printf で出したコードに置き換える（かたまりの間で変数を共有）', () => {
    const src = 'desc:Pre\n@init\n<? n = 3; ?>\ncount = <? printf("%d", n) ?>;\n<? loop(i = 0; n, printf("ch%d = %d;\\n", i, i * 10); i += 1) ?>\n@sample\nspl0 = count * 100 + ch2;\n'
    expect(preprocess(src)).toContain('count = 3;')
    expect(preprocess(src)).toContain('ch2 = 20;')
    const [L] = run(load(src), [0])
    expect(L[0]).toBe(320)
  })

  it('printf の書式（幅、0 埋め、桁数、16 進、文字列、%%）', () => {
    const out = preprocess('<? printf("[%5d|%-4d|%03d|%.2f|%x|%X|%s|%c|%%|%+d]", 42, 7, 5, 3.14159, 255, 255, "ab", 65, 3) ?>')
    expect(out).toBe('[   42|7   |005|3.14|ff|FF|ab|A|%|+3]')
  })
  it('@gfx: 画面の大きさ、描画の呼び出し、結果を書き戻す関数、スライダーの変更', () => {
    const info = parseJsfx(`desc:Gfx
slider1:0.5<0,1>Level
@gfx 320 200
gfx_set(1, 0, 0);
gfx_rect(10, 20, 30, 40);
gfx_x = 5; gfx_y = 6;
gfx_drawstr("hi");
gfx_measurestr("hello", tw, th);
mouse_cap & 1 ? slider1 = mouse_x / gfx_w;
@sample
spl0 = spl0;
`)
    expect(info.gfxSize).toEqual([320, 200])
    type G = { gfx(): void; hasGfx: boolean; gfxSize: number[]; bindGfx(g: unknown): void; sget(id: number): string; sliderValue(i: number): number; setSlider(i: number, v: number): void; gfxVars: Record<string, number>; env(sr: number, bs: number): void; init(): void; slider(): void }
    const fx = (new Function(`return ${compileJsfx(info, 1 << 12)}`)() as () => G)()
    expect(fx.hasGfx).toBe(true)
    const calls: string[] = []
    fx.bindGfx({
      set: (...a: number[]) => calls.push(`set ${a.join(',')}`),
      rect: (...a: number[]) => calls.push(`rect ${a.join(',')}`),
      drawstr: (id: number) => calls.push(`drawstr ${fx.sget(id)} at ${fx.gfxVars.gfx_x},${fx.gfxVars.gfx_y}`),
      measurestr: (id: number) => [fx.sget(id).length * 7, 12],
    })
    fx.setSlider(1, 0.5)
    fx.init()
    fx.slider()
    fx.gfxVars.gfx_w = 320
    fx.gfx()
    expect(calls).toEqual(['set 1,0,0', 'rect 10,20,30,40', 'drawstr hi at 5,6'])
    // マウスで押したら、スライダーが変わる
    fx.gfxVars.mouse_cap = 1
    fx.gfxVars.mouse_x = 80
    fx.gfx()
    expect(fx.sliderValue(1)).toBeCloseTo(0.25)
  })

  it('@gfx: 描画の命令と同じ名前の関数の中では、組み込みの命令を呼ぶ', () => {
    const info = parseJsfx('desc:Override\n@gfx 100 100\nfunction gfx_rect(x y w h) ( gfx_rect(x * 2, y * 2, w * 2, h * 2); );\ngfx_rect(1, 2, 3, 4);\n')
    const fx = (new Function(`return ${compileJsfx(info, 1 << 12)}`)() as () => { gfx(): void; bindGfx(g: unknown): void })()
    const calls: string[] = []
    fx.bindGfx({ rect: (...a: number[]) => calls.push(a.join(',')) })
    fx.gfx()
    expect(calls).toEqual(['2,4,6,8'])
  })

  it('@gfx: 音の処理の側とメモリと変数を共有すると、@sample で作った値を @gfx で描ける', () => {
    const info = parseJsfx('desc:Meter\n@sample\npeak = max(peak * 0.5, abs(spl0));\nbuf[3] = spl0;\n@gfx 100 100\ngfx_rect(0, 0, peak * 100, buf[3] * 10);\n')
    const body = compileJsfx(info, 1 << 12)
    type F = Fx & { gfx(): void; bindGfx(g: unknown): void; shared: { M: ArrayBuffer; V: ArrayBuffer } }
    const nv = Number(/const NV=(\d+)/.exec(body)![1])
    const shared = { M: new SharedArrayBuffer(((1 << 12) + 1) * 8), V: new SharedArrayBuffer(nv * 8) }
    const make = new Function(`return ${body}`)() as (s?: unknown) => F
    const audio = make(shared)
    audio.env(48000, 1)
    audio.init()
    run(audio, [0.8])
    const gui = make(shared)
    const calls: string[] = []
    gui.bindGfx({ rect: (...a: number[]) => calls.push(a.map((x) => Math.round(x)).join(',')) })
    gui.gfx()
    expect(calls).toEqual(['0,0,80,8'])
  })

  it('変換できないときは jsfx のエラー', async () => {
    await expect(jsfxPackage('desc:Bad\n@sample\nspl0 = (1 + ;\n', 'bad.jsfx')).rejects.toMatchObject({ code: 'jsfx' })
  })
})
