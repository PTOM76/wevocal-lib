// ネイティブ版（Tauri）の判定と、ネイティブ側の窓口（wevocal-lib/native の protocol.rs）の場所。PWA 版では isNative() が false で、ほかは使わない
/** ネイティブ側の窓口（独自のスキーム wevocal://。Windows の WebView2 では http://wevocal.localhost） */
export const NATIVE_BASE = 'http://wevocal.localhost'

/** ネイティブ版の画面か（Tauri が置く印。Worker の中では分からないので、画面側で調べて Worker に渡す） */
export const isNative = (): boolean => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
