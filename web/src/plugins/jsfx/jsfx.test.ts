// JSFX の変換のテスト（自作の短い JSFX で、スライダーの読み取りと、処理の結果を確かめる）
import { describe, expect, it } from 'vitest'
import { compileJsfx, parseJsfx } from './compile'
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

  it('変換できないときは jsfx のエラー', async () => {
    await expect(jsfxPackage('desc:Bad\n@sample\nspl0 = (1 + ;\n', 'bad.jsfx')).rejects.toMatchObject({ code: 'jsfx' })
  })
})
