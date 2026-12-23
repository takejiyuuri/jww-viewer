# App Store のスクリーンショットを撮る（iPad 13インチ）

Mac がなくても、Codemagic の Mac で iPad のシミュレータを動かして、JWWミテハカールの実画面を撮る仕組み。
アプリの中身（画面・機能）は変えない。撮影用のビルドにだけ、画面を順に操作する自動手順を入れる。

## 動かし方

1. Codemagic の Start new build で、このブランチと「App Store 撮影（iPad シミュレータ）」を選ぶ
   （最初から main と「iOS ビルド確認」が選ばれているので必ず選び直す）
2. 20〜30 分ほどで終わる。ビルドの画面の Artifacts から `screenshots` の PNG をダウンロードする
   （個人アカウントでは 30 日で消える）

## 中身

| ファイル | 役目 |
| --- | --- |
| `scenario.js` | 画面の中で動く自動手順。見本の図面を開き、場面を作るたびに撮影を頼む |
| `inject.mjs` | 撮影用ビルド（`NODE_ENV=development npx vite build`）の dist に scenario.js を入れる |
| `run-sim.sh` | シミュレータを起動してアプリを入れ、合図を受けて `xcrun simctl io … screenshot` で撮る |
| `local-test.mjs` | 同じ自動手順を Chromium で iPad / iPhone の大きさにして通しで試す（下見用。App Store には使わない） |

- 合図のやりとり：scenario.js が Capacitor の Filesystem でアプリの Documents に `shot-request.txt`（場面の名前）を書き、
  run-sim.sh が撮ってから `shot-done.txt` に同じ名前を書く。最後に `FINISHED`（失敗は `ERROR`、記録は `shot-log.txt`）
- 時刻・電池の表示は `simctl status_bar` で 9:41・満充電にそろえる
- 機種は `SHOT_DEVICE`（既定「iPad Pro 13-inch」。なければ「iPad Air 13-inch」）。画面は 2064×2752

## 撮る場面

| 名前 | 場面 |
| --- | --- |
| 00_welcome | 最初の画面 |
| P5_drawing_fit | 見本の図面を開いた直後（全体表示・計測） |
| P1a_original_dims | 下の寸法の列を拡大（元の寸法） |
| P1b_ruishin_on | 「累進」→「累進表示」 |
| P1c_ruishin_selected | 下の列を選択（オレンジ） |
| X2a_origin_drag_magnifier | 起点を寸法線の外へドラッグ中（拡大鏡） |
| X2b_extension_undo_redo | 延長線と、戻る・進むが両方押せる状態 |
| P2_distance | 距離 3 点 |
| P3_area | 面積（右半分を囲む） |
| X4b_volume / X4c_angle | 体積（高さ 2400）／角度 |
| X5_magnifier_snap | 計測中の拡大鏡と吸着 |
| X6a_record_badges / X6b_records_list / X6c_records_copied | 記録の札／記録の一覧／コピー |
| P4a_inspect / P4b_layers / X7c_display | 属性（前に計測の記録を「すべて消す」で消す）／レイヤ／表示 |
| X8b_zip_opened / X8a_files_panel | ZIP（見本の図面 1 枚、shot-sample.zip）を選択欄に渡して開いた直後／「ファイル」の図面を開く画面 |

## 手元で試す

```bash
NODE_ENV=development npx vite build --outDir /tmp/shot-dist
node tools/appstore-shots/inject.mjs /tmp/shot-dist
node tools/appstore-shots/local-test.mjs /tmp/shot-dist /tmp/shot-out 1032 1376 2
```

## iPhone

Codemagic のワークフロー `ios-screenshots-iphone` が、同じビルドで iPhone 16 Plus（1290×2796）と iPhone 16（1179×2556）を続けて撮る
（出力は `screenshots/iphone_1290x2796/` と `screenshots/iphone_1179x2556/`）。

## 1.4 の掲載画像 10 枚（SHOT_SET=v14）

Codemagic のワークフロー `ios-screenshots-v14` が、同じビルドで iPad Pro 13インチ（2064×2752）と iPhone 16 Plus（1290×2796）を続けて撮る。
撮る場面：X8a（01 開く）、P2（02 距離）、P1a・P1c（03 累進）、X2a・X2b（04 起点）、L0・L1（05 レイヤを見つける）、N2a・N2b（06 拡大した場所）、
V9b・V9d・V9e（07 白黒反転）、X5（08 拡大鏡）、V10a・V10b（09 画面いっぱい）、M1a・M1b（10 累進を見ながら計測）。
05 は撮影用の見本の図面 `layer-drawing.jww`（`node tools/appstore-shots/layer-drawing.mjs` で作る。建築・電気設備・空調設備のレイヤを持つ作り物の事務所の図面）を
ファイルの選択欄に渡して開く。アプリには入れない。拡大枠の位置を決めるため、場面ごとに部品の位置を `shot-log.txt` に `rects` として残す。

## 1.6.0 の掲載画像と動画（SHOT_SET=v16）

Codemagic のワークフロー `ios-store-media-v16` が、画像（iPhone 16 Plus・iPad Pro 13インチ）とプレビュー動画（同じ 2 機種）を続けて撮る。
画像の場面は v14 と同じで、1.6.0 の新しい場面を足した：F1a・F1b（この列を反転の前と後）、C0・C1（色・背景を開く → 線をタップ）。
動画は `tools/appstore-video/`。最後の「元の寸法に戻す」を、起点の反転に替えた。

02 番（実寸を測る）は、白背景への対応も伝えるため `W2_distance_light`（白背景で距離を測った画面）を使う。この 1 場面だけを撮るときは SHOT_SET=v16w（ワークフロー `ios-store-media-v16w`）。
