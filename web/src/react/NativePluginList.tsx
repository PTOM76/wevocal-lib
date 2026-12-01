// ネイティブ版の、このパソコンのプラグイン（VST と JSFX）を探して導入する欄。決まった場所（VST の置き場所、REAPER の Effects）と、足したフォルダーから探す。
// プラグインの設定（PluginManager）の「プラグインを選ぶ」の下に出す
import { useState } from 'react'
import { Box, Button, IconButton, Typography } from '@mui/material'
import { pevenFont } from 'pevenmui'
import { pickNativeFolder, pluginFolders, readNativeText, readNativeVst, readReaperJsfx, scanNativeJsfx, scanNativeVst, setPluginFolders } from '../native'
import { jsfxPackage, vstPackage, type PluginPackage } from '../plugins'

export type NativePluginKey = 'plugins.scan' | 'plugins.scanEmpty' | 'plugins.vst.addFolder' | 'plugins.install' | 'plugins.remove'

type Props = {
  t: (key: NativePluginKey) => string
  busy: boolean
  /** 処理の間は押せなくする（親の busy） */
  run: (job: () => Promise<void>) => Promise<void>
  /** 導入する（親の offer） */
  offer: (pkg: PluginPackage) => Promise<unknown> | unknown
  /** VST も探すか（試験的機能がオンのとき） */
  vst: boolean
}

/** 一覧の 1 行（VST か JSFX） */
type Found = { kind: 'vst' | 'jsfx'; path: string; name: string; detail: string; rel?: string }

const dirOf = (path: string) => path.replace(/[\\/][^\\/]*$/, '')

export default function NativePluginList(p: Props) {
  const [found, setFound] = useState<Found[] | null>(null)
  const [folders, setFolders] = useState(pluginFolders)
  const scanAll = async () => {
    const [vsts, jsfxs] = await Promise.all([p.vst ? scanNativeVst() : Promise.resolve([]), scanNativeJsfx()])
    const list: Found[] = [
      ...vsts.map((v) => ({ kind: 'vst' as const, path: v.path, name: v.name, detail: `${v.vst3 ? 'VST3' : 'VST2'} · ${v.bits} bit · ${v.path}` })),
      ...jsfxs.map((j) => ({ kind: 'jsfx' as const, path: j.path, name: j.name, detail: `JSFX · ${j.rel}`, rel: j.rel })),
    ]
    setFound(list.sort((a, b) => a.name.localeCompare(b.name)))
  }
  const scan = () => p.run(scanAll)
  const saveFolders = (dirs: string[]) => {
    setPluginFolders(dirs)
    setFolders(dirs)
    if (found) void scan()
  }
  const addFolder = () =>
    p.run(async () => {
      const dir = await pickNativeFolder()
      if (dir && !folders.includes(dir)) {
        setPluginFolders([...folders, dir])
        setFolders([...folders, dir])
        await scanAll()
      }
    })
  const install = (f: Found) =>
    p.run(async () => {
      if (f.kind === 'vst') {
        await p.offer(await vstPackage(await readNativeVst(f.path), f.name))
        return
      }
      const text = await readNativeText(f.path)
      if (text === null) throw new Error(f.path)
      // import は、同じフォルダーから探し、無ければ REAPER の Effects から探す
      const resolve = async (path: string) => (await readNativeText(`${dirOf(f.path)}/${path}`)) ?? readReaperJsfx(path)
      await p.offer(await jsfxPackage(text, f.rel ?? f.path, resolve))
    })
  return (
    <>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <Button size="small" disabled={p.busy} onClick={() => void scan()}>
          {p.t('plugins.scan')}
        </Button>
        <Button size="small" disabled={p.busy} onClick={() => void addFolder()}>
          {p.t('plugins.vst.addFolder')}
        </Button>
      </Box>
      {folders.map((dir) => (
        <Box key={dir} sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <Typography noWrap sx={{ flex: 1, minWidth: 0, fontSize: pevenFont('sm'), color: 'text.secondary' }}>
            {dir}
          </Typography>
          <IconButton size="small" aria-label={p.t('plugins.remove')} title={p.t('plugins.remove')} disabled={p.busy} onClick={() => saveFolders(folders.filter((d) => d !== dir))}>
            ×
          </IconButton>
        </Box>
      ))}
      {found && (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5, maxHeight: 280, overflow: 'auto' }}>
          {!found.length && <Typography sx={{ fontSize: pevenFont('sm'), color: 'text.secondary' }}>{p.t('plugins.scanEmpty')}</Typography>}
          {found.map((f) => (
            <Box key={`${f.kind}:${f.path}`} sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
              <Box sx={{ flex: 1, minWidth: 0 }}>
                <Typography noWrap sx={{ fontSize: pevenFont('base') }}>
                  {f.name}
                </Typography>
                <Typography noWrap sx={{ fontSize: pevenFont('sm'), color: 'text.secondary' }}>
                  {f.detail}
                </Typography>
              </Box>
              <Button size="small" disabled={p.busy} onClick={() => void install(f)} sx={{ flexShrink: 0 }}>
                {p.t('plugins.install')}
              </Button>
            </Box>
          ))}
        </Box>
      )}
    </>
  )
}
