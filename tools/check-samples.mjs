// 自動の見張り（check-all.mjs）で使う合成の図面を、その場で作る。実務の図面は使わない・似せない。
//   node tools/check-samples.mjs <出力先>
// 乱数の種を決めてあるので、何度作っても同じバイト列になる。
//
//   a-ruishin.jww   公開の見本（public/ruishin-sample.jww）の写し。累進の列がある小さい図面
//   b-synth.jww     円・円弧・楕円・部品の中の円（あわせて 825 個）と線。円を多く持つ図面
//   c-room.jww      事務所の平面図。日本語の文字・寸法・塗り・点・部品・線色 7 種・縮尺の違うグループ・Jw_cad で隠したレイヤ
//   d-jitsumu2.jww  図形が約 5.8 万個の平面図（描く線分は約 26 万本）。動かす・止める・拡大鏡の検査用
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeJww } from './jww-synth.mjs';

const TAU = Math.PI * 2;

/** 画面の色（0x00BBGGRR）。0 背景・1 水色・2 白・3 緑・4 黄・5 ピンク・6 青・7 白・8 赤・9 白 */
const PEN_COLORS = [0xffffff, 0xffff00, 0xffffff, 0x00ff00, 0x00ffff, 0xff00ff, 0xff0000, 0xffffff, 0x0000ff, 0xffffff];

/** 日本語を Shift_JIS のバイト列にする（Node には書き出しの機能がないので、読む機能から逆引きの表を作る） */
const sjisTable = new Map();
export function sjis(s) {
  if (!sjisTable.size) {
    const td = new TextDecoder('shift_jis');
    for (let a = 0x81; a <= 0xef; a++) {
      if (a > 0x9f && a < 0xe0) continue;
      for (let b = 0x40; b <= 0xfc; b++) {
        const c = td.decode(Uint8Array.of(a, b));
        if (c.length === 1 && c !== '\ufffd' && !sjisTable.has(c)) sjisTable.set(c, [a, b]);
      }
    }
  }
  const out = [];
  for (const c of s) {
    const u = c.charCodeAt(0);
    if (u < 0x80) { out.push(u); continue; }
    if (u >= 0xff61 && u <= 0xff9f) { out.push(u - 0xff61 + 0xa1); continue; } // 半角カナ
    const code = sjisTable.get(c);
    if (!code) throw new Error(`Shift_JIS に無い文字: ${c}`);
    out.push(...code);
  }
  return Uint8Array.from(out);
}

/** 決まった種から作る乱数 */
export function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 円の多い図面。円・円弧は 825 個（e2e-stage5 の M1 が、線分を持たない円の数をこの数と比べる） */
function circles() {
  const r = rng(825);
  const entities = [];
  const defs = [{ no: 1, name: 'B', entities: [{ line: [0, 0, 10, 10] }, { arc: [0, 0, 5, 0, TAU, true] }, { arc: [8, 0, 4, 0.2, 2, false, 0.3, 0.6], style: 2 }] }];
  const COLS = 28, PITCH = 25, REFS = 100, CELLS = 724;
  let refs = 0, kind = 0;
  for (let i = 0; i < CELLS; i++) {
    const x = (i % COLS) * PITCH, y = Math.floor(i / COLS) * PITCH;
    entities.push({ line: [x, y, x + 20, y], color: 1 }, { line: [x, y, x, y + 20], color: 2 });
    const cx = x + 10, cy = y + 10;
    if (i % 7 === 3 && refs < REFS) {
      refs++;
      entities.push({ ref: 1, at: [x + 5, y + 5], scale: [0.8, 0.8], rot: r() * TAU });
      continue;
    }
    switch (kind++ % 4) {
      case 0: entities.push({ arc: [cx, cy, 3 + r() * 6, 0, TAU, true], color: 3 }); break;
      case 1: entities.push({ arc: [cx, cy, 6, r() * TAU, 0.5 + r() * 5, false], color: 4, style: 2 }); break;
      case 2: entities.push({ arc: [cx, cy, 7, 0, TAU, true, 0.5, 0.2 + r() * 0.8], color: 5 }); break;
      default: entities.push({ arc: [cx, cy, 0.8, 0, TAU, true], color: 6 });
    }
  }
  entities.push({ arc: [340, 320, 500, 0, TAU, true], color: 7, style: 3 }); // 全体を囲む大きな円
  return makeJww({ entities, defs, penColors: PEN_COLORS });
}

/** 事務所の平面図（1/100）と、同じ紙の上の詳細（グループ 1、1/50） */
function room() {
  const S = 100, p = (mm) => mm / S;
  const entities = [];
  const line = (x1, y1, x2, y2, color, layer, style = 1) => entities.push({ line: [p(x1), p(y1), p(x2), p(y2)], color, layer, style });
  const rect = (x1, y1, x2, y2, color, layer) => {
    line(x1, y1, x2, y1, color, layer); line(x2, y1, x2, y2, color, layer);
    line(x2, y2, x1, y2, color, layer); line(x1, y2, x1, y1, color, layer);
  };
  const X = [0, 3600, 7200, 10800, 16200], Y = [0, 4500, 6300, 10800];
  // 通り芯（0-0、一点鎖線）
  for (const x of X) line(x, -2600, x, 12600, 1, [0, 0], 5);
  for (const y of Y) line(-2600, y, 18000, y, 1, [0, 0], 5);
  // 壁（0-1、両面 150mm）と柱の塗り（0-6）
  rect(-75, -75, 16275, 10875, 2, [0, 1]);
  rect(75, 75, 16125, 10725, 2, [0, 1]);
  for (const x of X.slice(1, -1)) for (const [y1, y2] of [[75, 4500], [6300, 10725]]) {
    line(x - 75, y1, x - 75, y2, 2, [0, 1]); line(x + 75, y1, x + 75, y2, 2, [0, 1]);
  }
  for (const y of [4500, 6300]) line(75, y, 16125, y, 2, [0, 1]);
  for (const x of X) for (const y of Y) {
    entities.push({ solid: [x - 300, y - 300, x + 300, y - 300, x + 300, y + 300, x - 300, y + 300].map(p), color: 8, layer: [0, 6] });
  }
  // 扉（0-3、90 度の円弧と戸の線）
  for (const x of X.slice(0, -1)) for (const y of [4500, 6300]) {
    const up = y === 6300;
    entities.push({ arc: [p(x + 600), p(y), p(850), up ? 0 : -Math.PI / 2, Math.PI / 2, false], color: 3, layer: [0, 3] });
    line(x + 600, y, x + 600, y + (up ? 850 : -850), 3, [0, 3]);
  }
  // 器具（部品、0-4）と、その中心の点（0-9）
  const defs = [{ no: 1, name: 'LAMP', entities: [
    { line: [-6, -1, 6, -1], color: 5 }, { line: [6, -1, 6, 1], color: 5 }, { line: [6, 1, -6, 1], color: 5 }, { line: [-6, 1, -6, -1], color: 5 },
    { arc: [0, 0, 2, 0, TAU, true], color: 5 },
  ] }];
  for (let i = 0; i + 1 < X.length; i++) for (const y of [2250, 8550]) {
    const cx = (X[i] + X[i + 1]) / 2;
    entities.push({ ref: 1, at: [p(cx), p(y)], rot: i % 2 ? Math.PI / 2 : 0, layer: [0, 4] });
    entities.push({ point: [p(cx), p(y)], color: 4, layer: [0, 9] });
  }
  // 配線（0-5、点線）と感知器（0-7）
  for (let i = 0; i + 2 < X.length; i++) line((X[i] + X[i + 1]) / 2, 2250, (X[i + 1] + X[i + 2]) / 2, 2250, 6, [0, 5], 2);
  for (const x of [1800, 5400, 9000, 13500]) entities.push({ arc: [p(x), p(5400), p(200), 0, TAU, true], color: 6, layer: [0, 7] });
  // 部屋の名前（0-8）
  const names = ['事務室', '会議室', '倉庫', '機械室', '応接室', '更衣室', '休憩室', '書庫'];
  names.forEach((n, i) => entities.push({ text: sjis(n), at: [p(X[i % 4] + 1000), p(i < 4 ? 1200 : 7600)], angle: 0, size: 3.5, color: 7, layer: [0, 8] }));
  entities.push({ text: sjis('廊下'), at: [p(7600), p(5200)], angle: 0, size: 3.5, color: 7, layer: [0, 8] });
  // 寸法（0-2）。下に柱間と全体、左に縦
  const dim = (a, b, at, vertical) => entities.push({
    dim: vertical ? [p(at), p(a), p(at), p(b)] : [p(a), p(at), p(b), p(at)], value: (b - a).toLocaleString('en-US'), size: 2.5, color: 1, layer: [0, 2],
  });
  for (let i = 0; i + 1 < X.length; i++) dim(X[i], X[i + 1], -1500, false);
  dim(X[0], X.at(-1), -2300, false);
  for (let i = 0; i + 1 < Y.length; i++) dim(Y[i], Y[i + 1], -1500, true);
  // 下書きの線（0-10）。Jw_cad で「非表示」にしてあるレイヤ
  for (let k = 0; k < 12; k++) line(300 + k * 1300, 300, 300 + k * 1300 + 900, 4200, 4, [0, 10]);
  // 詳細（グループ 1、1/50。用紙の上で平面図の右）
  const d = (mm) => mm / 50, ox = 190;
  const detail = (x1, y1, x2, y2, color = 2) => entities.push({ line: [ox + d(x1), d(y1), ox + d(x2), d(y2)], color, layer: [1, 1] });
  detail(0, 0, 2000, 0); detail(2000, 0, 2000, 1500); detail(2000, 1500, 0, 1500); detail(0, 1500, 0, 0);
  for (let k = 1; k < 10; k++) detail(k * 200, 0, k * 200, 1500, 4);
  entities.push({ arc: [ox + d(1000), d(750), d(400), 0, TAU, true, 0.4, 0.6], color: 5, layer: [1, 2] });
  entities.push({ text: sjis('詳細図 1/50'), at: [ox, d(1700)], angle: 0, size: 4, color: 7, layer: [1, 8] });
  const layerNames = ['通り芯', '壁', '寸法', '建具', '器具', '配線', '柱', '感知器', '文字', '点', '下書き'].map(sjis);
  return makeJww({
    entities, defs, scale: S, groupScales: [S, 50], penColors: PEN_COLORS, layerStates: { 10: 0 },
    layerNames: { ...Object.fromEntries(layerNames.map((n, i) => [i, n])), 17: sjis('詳細の線'), 18: sjis('詳細の円'), 24: sjis('詳細の文字') },
    groupNames: [sjis('平面図'), sjis('詳細図')],
  });
}

/** 図形の多い平面図。部屋を並べ、壁・配線・ハッチング・器具の円・扉の円弧・文字を決まった割合で置く */
function plan() {
  const r = rng(20261222);
  const S = 100, NX = 14, NY = 10, RW = 50, RH = 40; // 部屋は用紙の上で 50 × 40mm（実寸 5,000 × 4,000）
  const x0 = -(NX * RW) / 2, y0 = -(NY * RH) / 2;
  const entities = [];
  const cell = () => [x0 + Math.floor(r() * NX) * RW, y0 + Math.floor(r() * NY) * RH];
  for (let j = 0; j <= NY; j++) for (let i = 0; i < NX; i++) entities.push({ line: [x0 + i * RW, y0 + j * RH, x0 + (i + 1) * RW, y0 + j * RH], color: 2, layer: [0, 1] });
  for (let i = 0; i <= NX; i++) for (let j = 0; j < NY; j++) entities.push({ line: [x0 + i * RW, y0 + j * RH, x0 + i * RW, y0 + (j + 1) * RH], color: 2, layer: [0, 1] });
  for (let i = 0; i < 36000; i++) {
    const [ox, oy] = cell();
    const x = ox + r() * RW, y = oy + r() * RH, len = 3 + r() * 40;
    const [dx, dy] = r() < 0.5 ? [len, 0] : [0, len];
    entities.push({ line: [x, y, x + dx, y + dy], color: 5 + Math.floor(r() * 3), style: r() < 0.3 ? 2 : 1, layer: [0, 2] });
  }
  for (let i = 0; i < 13000; i++) {
    const [ox, oy] = cell();
    const x = ox + r() * RW, y = oy + r() * RH, len = 0.5 + r() * 2;
    entities.push({ line: [x, y, x + len, y + len], color: 1, layer: [0, 3] });
  }
  for (let i = 0; i < 8400; i++) {
    const [ox, oy] = cell();
    const cx = ox + RW * (0.1 + r() * 0.8), cy = oy + RH * (0.1 + r() * 0.8), t = r();
    if (t < 0.7) entities.push({ arc: [cx, cy, 1.5 + r() * 1.5, 0, TAU, true], color: 6, layer: [0, 4] });
    else if (t < 0.9) entities.push({ arc: [cx, cy, 8 + r(), Math.floor(r() * 4) * Math.PI / 2, Math.PI / 2, false], color: 3, layer: [0, 5] });
    else if (t < 0.99) entities.push({ arc: [cx, cy, 5 + r() * 25, 0, TAU, true], color: 4, style: r() < 0.5 ? 2 : 1, layer: [0, 4] });
    else entities.push({ arc: [cx, cy, 3 + r() * 6, 0, TAU, true, r() * Math.PI, 0.5], color: 4, layer: [0, 4] });
  }
  const labels = ['照明', '分電盤', '廊下', '階段', '事務室', '倉庫', '機械室'].map(sjis);
  for (let i = 0; i < 420; i++) {
    const [ox, oy] = cell();
    entities.push({ text: labels[i % labels.length], at: [ox + RW * r() * 0.8, oy + RH * r() * 0.9], size: 2.5 + Math.floor(r() * 3) * 0.5, angle: r() < 0.1 ? 90 : 0, color: 7, layer: [0, 6] });
  }
  for (let i = 0; i < 120; i++) {
    const [ox, oy] = cell();
    entities.push({ point: [ox, oy], layer: [0, 7] });
  }
  return makeJww({ entities, scale: S, penColors: PEN_COLORS });
}

/** 見張りで使う図面を dir に作り、そのパスを名前順に返す */
export function writeCheckSamples(dir) {
  mkdirSync(dir, { recursive: true });
  const at = (name) => path.join(dir, name);
  copyFileSync(fileURLToPath(new URL('../public/ruishin-sample.jww', import.meta.url)), at('a-ruishin.jww'));
  writeFileSync(at('b-synth.jww'), circles());
  writeFileSync(at('c-room.jww'), room());
  writeFileSync(at('d-jitsumu2.jww'), plan());
  return ['a-ruishin.jww', 'b-synth.jww', 'c-room.jww', 'd-jitsumu2.jww'].map(at);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2];
  if (!dir) { console.error('出力先のフォルダを渡してください'); process.exit(1); }
  for (const f of writeCheckSamples(dir)) console.log(f);
}
