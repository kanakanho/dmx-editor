# DMX コントローラーアプリ 仕様書

## 概要

Mac / Windows 対応のデスクトップアプリ。DMX 信号のパターンを作成・管理し、USB-DMX および ArtNet で出力する。MIDI / OSC 入力によるリアルタイム制御にも対応する。

---

## 技術スタック

- **フレームワーク**: Tauri 2.x（Rust バックエンド + Webview フロントエンド）
- **フロントエンド**: React + TypeScript + Vite
- **3D レンダリング**: Three.js（WebGL）
- **状態管理**: jotai
- **データ形式**: JSON / TOML

---

## 機能仕様

### 1. パターンエディタ

DMX 出力のパターンをテンプレートとして作成・編集・保存する機能。

#### パターンデータ構造
```json
{
  "id": "uuid-v4",
  "name": "Scene A",
  "bpm": 120,
  "duration_bars": 4,
  "fixtures": ["fixture-id-1", "fixture-id-2"],
  "channels": [
    {
      "fixture_id": "fixture-id-1",
      "channel": 1,
      "label": "dimmer",
      "keyframes": [
        {
          "time": 0.0,
          "value": 0,
          "easing": "linear"
        },
        {
          "time": 0.5,
          "value": 255,
          "easing": "ease-in-out"
        },
        {
          "time": 1.0,
          "value": 0,
          "easing": "linear"
        }
      ]
    }
  ]
}
```

#### 機能詳細

- タイムラインベースのキーフレーム編集（チャンネルごとに折れ線グラフ形式）
- イージング設定（linear / ease-in / ease-out / ease-in-out / step）
- BPM 同期モード（キーフレームをビート単位でスナップ）
- パターンのループ・ワンショット切り替え
- パターンのコピー・ペースト・テンプレートとして保存
- 複数パターンをシーンとしてグループ化

---

### 2. 3D プレビュー

ステージ空間を Three.js で描画し、DMX 出力値をリアルタイムに反映する。

#### フィクスチャ配置

- ステージを 3D 空間（XYZ 座標）として表現
- フィクスチャ（ライト）をオブジェクトとして配置・移動
- フィクスチャのプロパティ（Pan / Tilt / Color / Dimmer / Gobo）を DMX チャンネルにバインド

#### レンダリング

- `THREE.SpotLight` を使用してライトのビームを表現
- チャンネル値の変化をリアルタイム（44Hz）でシーンに反映
- カメラ操作（オービット / パン / ズーム）
- ステージフロア・天井バトンなどの簡易オブジェクトを配置可能

#### フィクスチャデータ構造

```json
{
  "id": "fixture-id-1",
  "name": "Moving Head 1",
  "type": "moving_head",
  "position": {
    "x": 0.0,
    "y": 5.0,
    "z": 0.0
  },
  "dmx_address": 1,
  "dmx_universe": 0,
  "channel_map": {
    "dimmer": 1,
    "pan": 2,
    "tilt": 3,
    "red": 4,
    "green": 5,
    "blue": 6
  }
}
```

---

### 3. DMX 出力

#### 対応プロトコル

| プロトコル | 実装 | 備考 |
|---|---|---|
| USB-DMX | `serialport-rs` crate | ENTTEC Open DMX / Pro 対応 |
| ArtNet | UDP ソケット（`tokio`） | Universe 0–255 |

#### 出力仕様

- DMX Universe あたり 512 チャンネル
- 複数 Universe の同時出力対応（ArtNet）
- 出力レート: 44Hz（DMX 標準）
- チャンネル差分のみ Tauri IPC で UI に通知（全送信は省コスト化）

#### Rust バックエンドコマンド例
```rust
#[tauri::command]
fn set_dmx_channel(universe: u8, channel: u16, value: u8) { ... }

#[tauri::command]
fn send_artnet_packet(universe: u8, data: Vec<u8>) { ... }

#[tauri::command]
fn list_serial_ports() -> Vec<String> { ... }
```

---

### 4. コントロールパネル

現在の DMX 出力状態を可視化し、手動で操作するパネル。

#### 表示・操作

- 512 チャンネル分のフェーダー（スクロール可能なグリッド表示）
- チャンネルごとの現在値をリアルタイム表示（Rust → UI emit で同期）
- フェーダーの手動操作で即時 DMX 出力
- フィクスチャ単位でのグループ表示切り替え
- 出力プリセット（シーン）のワンタッチ呼び出しボタン

#### パネルと内部状態の同期
```
Rust DMX Engine
  ↓ emit("dmx-state-update", { channel, value })
jotai (UI)
  ↓ 購読
フェーダー / 3D プレビュー / コントロールパネル（同時更新）
```

---

### 5. MIDI / OSC 入力

外部コントローラーからの入力を受け取り、パターン切り替えや DMX チャンネル操作にマッピングする。

#### MIDI

- 使用 crate: `midir`
- 対応メッセージ: Note On/Off、Control Change（CC）、Program Change
- Mac: CoreMIDI / Windows: WinMM（midir が自動選択）

#### OSC

- 使用 crate: `rosc`
- 受信ポート: デフォルト `9000`（設定変更可）
- アドレスパターン例:
  - `/dmx/scene/{name}` → シーン切り替え
  - `/dmx/ch/{universe}/{channel}` → チャンネル直接制御
  - `/dmx/bpm` → BPM 同期

#### マッピング設定

```json
{
  "midi_mappings": [
    {
      "type": "control_change",
      "channel": 1,
      "cc": 7,
      "action": "set_dmx_channel",
      "target": { "universe": 0, "channel": 1 }
    },
    {
      "type": "note_on",
      "channel": 1,
      "note": 60,
      "action": "trigger_scene",
      "target": { "scene_id": "uuid-scene-a" }
    }
  ],
  "osc_mappings": [
    {
      "address": "/dmx/scene/:name",
      "action": "trigger_scene_by_name"
    }
  ]
}
```

#### パネルとの同期

MIDI / OSC によるシーン切り替えは Tauri emit でフロントに通知し、コントロールパネルのアクティブシーン表示をリアルタイムで更新する。

---

## データ・ファイル構成

```
~/Documents/DMXController/
├── config.toml          # アプリ設定（出力先、ポート番号など）
├── fixtures/
│   ├── moving_head_1.json
│   └── par_can_1.json
├── patterns/
│   ├── scene_a.json
│   └── scene_b.json
└── mappings/
    └── midi_osc_map.json
```

---

## IPC 設計（Tauri）

### フロント → Rust（invoke）

| コマンド | 引数 | 説明 |
|---|---|---|
| `load_pattern` | `pattern_id: String` | パターン読み込み |
| `save_pattern` | `pattern: Pattern` | パターン保存 |
| `trigger_scene` | `scene_id: String` | シーン切り替え |
| `set_dmx_channel` | `universe, channel, value` | チャンネル直接操作 |
| `set_output_target` | `OutputTarget` | 出力先切り替え |
| `list_serial_ports` | なし | 利用可能ポート一覧 |
| `get_midi_devices` | なし | MIDI デバイス一覧 |

### Rust → フロント（emit）

| イベント | ペイロード | 説明 |
|---|---|---|
| `dmx-state-update` | `{ universe, channel, value }` | チャンネル値変化通知 |
| `scene-changed` | `{ scene_id, name }` | シーン切り替え通知 |
| `midi-input` | `{ type, channel, data }` | MIDI 入力通知 |
| `osc-input` | `{ address, args }` | OSC 入力通知 |
| `output-error` | `{ message }` | 出力エラー通知 |

---

## 開発フェーズ

### Phase 1: 基盤

- Tauri + React + TypeScript のプロジェクト初期化
- DMX Universe の状態管理（Rust 側 512ch 配列 + jotai）
- USB-DMX 出力（serialport-rs による疎通確認）
- 基本 IPC 設計の実装

### Phase 2: コア機能

- パターンエディタ（タイムライン UI + キーフレーム編集）
- パターン JSON の保存・読み込み
- ArtNet 出力
- コントロールパネル（フェーダーグリッド）

### Phase 3: 入力・プレビュー

- 3D プレビュー（Three.js フィクスチャ配置・チャンネルバインド）
- MIDI 入力（midir）+ マッピング設定 UI
- OSC 入力（rosc）+ マッピング設定 UI
- パネルとの同期

### Phase 4: 仕上げ

- フィクスチャライブラリ（Open Fixture Library 形式対応）
- 設定 UI（出力先・ポート・BPM 設定）
- パッケージング（Mac .dmg / Windows .msi）
