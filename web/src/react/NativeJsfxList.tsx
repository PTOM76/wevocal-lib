// ネイティブ版の、このパソコンの JSFX（REAPER の Effects と、足したフォルダー）を探して導入する欄。プラグインの設定（PluginManager）の JSFX の行の下に出す
import { useState } from 'react'
import { Box, Button, IconButton, Typography } from '@mui/material'
import { pevenFont } from 'pevenmui'
import { jsfxFolders, pickNativeFolder, readNativeText, readReaperJsfx, scanNativeJsfx, setJsfxFolders, type NativeJsfx } from '../native'
import { jsfxPackage, type PluginPackage } from '../plugins'

export type NativeJsfxKey = 'plugins.jsfx.scan' | 'plugins.jsfx.scanEmpty' | 'plugins.vst.addFolder' | 'plugins.install' | 'plugins.remove'

type Props = {
  t: (key: NativeJsfxKey) => string
  busy: boolean
  /** 処理の間は押せなくする（親の busy） */
  run: (job: () => Promise<void>) => Promise<void>
  /** 導入する（親の offer） */
  offer: (pkg: PluginPackage) => Promise<unknown> | unknown
}

const dirOf = (path: string) => path.replace(/[\\/][^\\/]*$/, '')

export default function NativeJsfxList(p: Props) {
  const [found, setFound] = useState<NativeJsfx[] | null>(null)
  const [folders, setFolders] = useState(jsfxFolders)
  const scan = () => p.run(async () => setFound(await scanNativeJsfx()))
  const saveFolders = (dirs: string[]) => {
    setJsfxFolders(dirs)
    setFolders(dirs)
    if (found) void scan()
  }
  const addFolder = () =>
    p.run(async () => {
      const dir = await pickNativeFolder()
      if (dir && !folders.includes(dir)) {
        setJsfxFolders([...folders, dir])
        setFolders([...folders, dir])
        setFound(await scanNativeJsfx())
      }
    })
  const install = (j: NativeJsfx) =>
    p.run(async () => {
      const text = await readNativeText(j.path)
      if (text === null) throw new Error(j.path)
      // import は、同じフォルダーから探し、無ければ REAPER の Effects から探す
      const resolve = async (path: string) => (await readNativeText(`${dirOf(j.path)}/${path}`)) ?? readReaperJsfx(path)
      await p.offer(await jsfxPackage(text, j.rel, resolve))
    })
  return (
    <>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <Button size="small" disabled={p.busy} onClick={() => void scan()}>
          {p.t('plugins.jsfx.scan')}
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
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5, maxHeight: 240, overflow: 'auto' }}>
          {!found.length && <Typography sx={{ fontSize: pevenFont('sm'), color: 'text.secondary' }}>{p.t('plugins.jsfx.scanEmpty')}</Typography>}
          {found.map((j) => (
            <Box key={j.path} sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
              <Box sx={{ flex: 1, minWidth: 0 }}>
                <Typography noWrap sx={{ fontSize: pevenFont('base') }}>
                  {j.name}
                </Typography>
                <Typography noWrap sx={{ fontSize: pevenFont('sm'), color: 'text.secondary' }}>
                  {j.rel}
                </Typography>
              </Box>
              <Button size="small" disabled={p.busy} onClick={() => void install(j)} sx={{ flexShrink: 0 }}>
                {p.t('plugins.install')}
              </Button>
            </Box>
          ))}
        </Box>
      )}
    </>
  )
}
