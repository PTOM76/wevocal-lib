// FX の列を Effect の形にする（Synth の効果の表に載せる。再生は createFxChain、書き出しは OfflineAudioContext に同じ列を組む）
import type { Clip } from '../types'
import type { Effect } from '../effects/types'
import type { FxSlot, HostInfo } from '../../../plugin-sdk'
import { createFxChain, findPlugin, isNeutralChain, preloadFx } from './host'
import { externalPackage } from './external'
import { renderNativeVst } from './vst/nativeOffline'
import { isNativeVst } from '../native'

/** 音声に FX の列を掛ける（余韻は足さず、長さは元のまま） */
export async function applyFx(clip: Clip, slots: FxSlot[], host: HostInfo): Promise<Clip> {
  const len = clip.channels[0]?.length ?? 0
  if (!len || isNeutralChain(slots)) return clip
  // ネイティブ版は、VST の項目をネイティブ側で掛け、ほかの続いている項目をまとめて掛ける（列の順に通す）
  if (isNativeVst() && slots.some((s) => s.on && nativePkg(s))) {
    let out = clip
    let run: FxSlot[] = []
    const flush = async () => {
      if (run.length) out = await applyNodes(out, run, host)
      run = []
    }
    for (const s of slots) {
      const pkg = s.on ? nativePkg(s) : undefined
      const done = pkg ? (await flush(), await renderNativeVst(pkg, s, out)) : null
      if (done) out = done
      else run.push(s)
    }
    await flush()
    return out
  }
  return applyNodes(clip, slots, host)
}

/** VST の項目なら、そのパッケージ */
const nativePkg = (s: FxSlot) => {
  const pkg = externalPackage(findPlugin(s.plugin))
  return pkg?.manifest.format === 'vst' ? pkg : undefined
}

/** FX の列を OfflineAudioContext で掛ける */
async function applyNodes(clip: Clip, slots: FxSlot[], host: HostInfo): Promise<Clip> {
  const len = clip.channels[0]?.length ?? 0
  if (!len || isNeutralChain(slots)) return clip
  const ctx = new OfflineAudioContext(clip.channels.length, len, clip.sampleRate)
  const buf = ctx.createBuffer(clip.channels.length, len, clip.sampleRate)
  for (const [i, ch] of clip.channels.entries()) buf.copyToChannel(ch as Float32Array<ArrayBuffer>, i)
  const src = ctx.createBufferSource()
  src.buffer = buf
  await preloadFx(ctx, slots)
  const chain = createFxChain(ctx, slots, host)
  src.connect(chain.input)
  chain.output.connect(ctx.destination)
  src.start()
  const out = await ctx.startRendering()
  return { ...clip, channels: clip.channels.map((_, i) => out.getChannelData(i)) }
}

/** FX の列のエフェクト。host はテンポを渡す（ディレイの同期） */
export function fxEffect(host: HostInfo): Effect<FxSlot[]> {
  return {
    initial: [],
    isNeutral: isNeutralChain,
    render: (clip, slots) => applyFx(clip, slots, host),
    live: (ctx, slots) => {
      const chain = createFxChain(ctx, slots, host)
      return { input: chain.input, output: chain.output, update: chain.update, dispose: chain.dispose }
    },
  }
}
