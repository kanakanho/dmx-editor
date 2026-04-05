# DMX Editor (Phase 4: パッケージング除く)

`agent.md` の仕様に基づいて、Phase 4 のうちパッケージング以外を実装しています。

## 実装済み（Phase 4: パッケージング除く）

- Rust 側 DMX エンジン
	- 256 Universe × 512ch の状態管理
	- チャンネル更新・Universeフレーム更新
	- 差分パッチのイベント通知
- ArtNet / USB-DMX 出力基盤
	- 44Hz ループ（約23ms）
	- Dirty Universe のみ送信
	- 送信状態 / エラーイベント通知
- Tauri IPC
	- `dmx_set_channel`
	- `dmx_set_universe_frame`
	- `dmx_get_universe_frame`
	- `dmx_configure_artnet`
	- `dmx_configure_usb`
	- `dmx_set_output_target`
	- `dmx_set_output_enabled`
	- `list_serial_ports`
	- `save_pattern`
	- `load_pattern`
	- `list_patterns`
	- `get_midi_devices`
	- `set_midi_mappings`
	- `set_osc_mappings`
	- `start_midi_input`
	- `start_osc_listener`
	- `stop_osc_listener`
	- `load_app_config`
	- `save_app_config`
	- `list_fixtures`
	- `import_fixture_json`
	- `get_fixture`
	- `load_input_mappings`
	- `save_input_mappings`
- パターン保存/読込
	- `~/Documents/DMXController/patterns` に JSON 保存
	- 上記失敗時は `./patterns` へフォールバック
- React + jotai UI（Phase 3）
	- Universe選択・ArtNet設定・出力ON/OFF
	- 512ch フェーダーグリッド（スクロール）
	- パターンエディタ（トラック追加/削除、キーフレーム編集）
	- パターン保存・読込・一覧更新
	- Three.js ベースの 3D プレビュー
	- MIDI 入力デバイス列挙・接続
	- OSC リスナー起動/停止
	- MIDI/OSC 入力イベントの同期表示
	- MIDI/OSC マッピング適用
	- Settings UI（ArtNet / USB-DMX 切替、Host/Port、USB Port/Baud/Universe、OSC port、default BPM）
	- 設定の明示保存 / 読み込み
	- Fixture Library（OFL MVP: JSON 取込・一覧・手動バインド）
	- MIDI / OSC mappings の明示保存・読み込み

- Phase 4 データ構成
	- `~/Documents/DMXController/config.toml`
	- `~/Documents/DMXController/fixtures/*.json`
	- `~/Documents/DMXController/mappings/`
	- `~/Documents/DMXController/patterns/*.json`

## まだ未実装

- OFL の capability レベル完全解釈
- パッケージング（Mac .dmg / Windows .msi）

## 開発

```bash
pnpm install
pnpm tauri dev
```

## 検証のヒント（ArtNet）

- 受信側を `127.0.0.1:6454` で待ち受ける
- UI から `Enable Output` を押す
- Channel を更新して `Set` を実行
- 差分の ArtDMX パケット送信を確認
