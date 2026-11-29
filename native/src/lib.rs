//! WeVocal のネイティブ版（Tauri）が共有する部分。Tauri には依存しない（アプリの src-tauri が protocol::handle を独自のスキームに登録する）
pub mod editor;
pub mod plugin;
pub mod protocol;
pub mod server;
pub mod vst2;
pub mod vst3;
pub mod vst32;
