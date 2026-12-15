// 段階 A-1（D-159）：大きな図面で「表示するのに要る量」を種類ごとに数え（数えた量）、PC で測ったメモリ（実測）と分けて出す。
//   node --experimental-transform-types tools/measure-budget.ts [--json 出力先] 図面 ...
// - 1 枚ずつ別の子プロセスで、ふだんと同じ形（CPU 本命：円の線分を持たない・吸着索引の段・円を 1 件）で読む。
//   「今の上限」（線分 500 万本・図形 150 万個）と「上限なし」（全部を表示するのに要る量。道具だけが上限を上げる＝buildLimits）と、
//   段階 A-3（D-163）の「K の予定」（M：線分の数の代わりに量の予算で止める。アプリで M・K が入っているときの読み方）の 3 通り
// - 数えた量（配列のバイト数を足したもの。文字だけは中身の長さからの推定）：
//   本体（CPU）：実の線分／円の式と区切り／図形の表（属性）／文字／塗り／点・吸着点／そのほか／吸着の索引
//   GPU：今の描き方（線分 1 本 28 バイト＋塗り＋点）と K（区切り・目次・線の表・曲線の表・目印の点。テクスチャの行の余白も含めた確保量も）
//   一時：K の表を作る間・今の描き方で送る間・読み込み中のファイルそのもの
//   連続して開くとき：前の図面を手放さなかった場合に重なる量（本体＋GPU。32MB 以上は手放す決まり＝stage5 の releaseMinBytes）
// - 実測（PC の Node。iPhone の値ではない）：読み込みの間にいちばん多かった量（VmHWM）、読み終わったあと（VmRSS・JS の量・ArrayBuffer）
// - 予算（D-159 の暫定）：GPU の線データ 140,000,000 バイト・本体が持つ線分 500 万本相当
// 図面の名前は引数のファイル名だけを出す（中身・座標は出さない）
import { readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { spawnSync } from 'node:child_process';

const GPU_LINE_BUDGET = 140_000_000;
const CPU_SEG_BUDGET = 5_000_000;
const MB = (b: number): number => Math.round(b / 1e5) / 10;

interface ChildResult {
  file: string; fileMB: number; mode: 'capped' | 'full' | 'plan';
  loadMs: number; snapMs: number; kMs: number;
  entities: number; segs: number; physSegs: number; curves: number; texts: number; tris: number;
  cut: string[] | null;
  cpu: Record<string, number>;
  /** 図面のデータ（吸着の索引と文字を除く）の配列の入れ物の大きさの合計（subarray の元の大きさ） */
  boxBytes: number;
  gpuNow: { lines: number; fills: number; dots: number };
  k: { usable: string | null; order: number; lines: number; curves: number; alloc: number; temp: number } | null;
  temp: { kBuild: number; nowUpload: number; file: number };
  measured: { baseRSS: number; peakRSS: number; rssAfterLoad: number; rssAfterSnap: number; heapUsed: number; arrayBuffers: number };
}

/** 子プロセス：1 枚を読んで数え、JSON を 1 行出す */
async function child(path: string, mode: 'capped' | 'full' | 'plan'): Promise<void> {
  const { loadDrawing } = await import('../src/formats/load.ts');
  const { lineTable, buildLimits } = await import('../src/render/builder.ts');
  const { SnapIndex, snapTable } = await import('../src/measure/snap.ts');
  const { kPrecheck, kSize, kTables, K_TEX_W } = await import('../src/render/kdraw.ts');
  const { UPLOAD_CHUNK_BYTES } = await import('../src/render/renderer.ts');
  lineTable.lazy = true; snapTable.levels = true; snapTable.curves = true;
  if (mode === 'full') { buildLimits.lineFloats = 400_000_000; buildLimits.entities = 50_000_000; buildLimits.entitiesHard = 50_000_000; }
  // K の予定：端末のテクスチャの大きさの上限は、iPhone の WebGL2 の値（16384）とする
  if (mode === 'plan') { buildLimits.kPlan = true; buildLimits.kMaxRows = 16384; }
  const status = (): Record<string, number> => {
    const o: Record<string, number> = {};
    for (const l of readFileSync('/proc/self/status', 'utf8').split('\n')) {
      const m = /^(Vm\w+):\s+(\d+) kB/.exec(l);
      if (m) o[m[1]] = Number(m[2]) * 1024;
    }
    return o;
  };
  const before = status();
  let b: Buffer | null = readFileSync(path);
  const fileBytes = b.byteLength;
  // ファイルの写しを余分に作らない（大きなファイルは readFileSync の入れ物そのもの）
  let buf: ArrayBuffer | null = b.byteOffset === 0 && b.byteLength === b.buffer.byteLength ? b.buffer as ArrayBuffer : b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
  let t = performance.now();
  const { scene } = await loadDrawing(buf, basename(path));
  const loadMs = performance.now() - t;
  // 読み終わったらファイルは手放す（アプリも保存したあとは持たない）
  b = null; buf = null;
  (globalThis as { gc?: () => void }).gc?.();
  const afterLoad = status();

  // 本体（CPU）の配列を種類ごとに
  const cpu: Record<string, number> = { 実の線分: 0, 円の式と区切り: 0, 図形の表: 0, 文字: 0, 塗り: 0, 点と吸着点: 0, そのほか: 0, 吸着の索引: 0 };
  const cat = (k: string): string => {
    if (/^line(Pos|Color|Layer|Snap|Entity|Style|Dist)$/.test(k)) return '実の線分';
    if (/^(curve|seg)/.test(k) || k === 'curves') return '円の式と区切り';
    if (/^tri/.test(k)) return '塗り';
    if (/^(dot|snapPoint)/.test(k)) return '点と吸着点';
    return 'そのほか';
  };
  for (const [k, v] of Object.entries(scene)) {
    if (ArrayBuffer.isView(v)) cpu[cat(k)] += v.byteLength;
  }
  for (const v of Object.values(scene.entities)) if (ArrayBuffer.isView(v)) cpu['図形の表'] += v.byteLength;
  // 配列が大きな入れ物の一部（subarray）なら、実際に確保しているのは入れ物の大きさ。重ならないように入れ物ごとに 1 回だけ数える
  const boxes = new Set<ArrayBufferLike>();
  for (const v of [...Object.values(scene), ...Object.values(scene.entities)]) if (ArrayBuffer.isView(v)) boxes.add(v.buffer);
  let boxBytes = 0;
  for (const x of boxes) boxBytes += x.byteLength;
  // 文字：中身の長さ（2 バイト/字）＋ 1 件ごとの入れ物（推定 120 バイト）
  for (const tx of scene.texts as unknown as Record<string, unknown>[]) {
    let s = 120;
    for (const v of Object.values(tx)) if (typeof v === 'string') s += v.length * 2;
    cpu['文字'] += s;
  }
  t = performance.now();
  const index = new SnapIndex(scene);
  const snapMs = performance.now() - t;
  cpu['吸着の索引'] = index.bytes;
  const afterSnap = status();

  const n = scene.segCount ?? scene.linePos.length / 4;
  const gpuNow = {
    lines: n * 28,
    fills: scene.triPos.byteLength + scene.triColor.byteLength + scene.triLayer.byteLength,
    dots: scene.dotPos.byteLength + scene.dotColor.byteLength + scene.dotLayer.byteLength,
  };
  let k: ChildResult['k'] = null;
  let kMs = 0;
  const pre = kPrecheck(scene);
  if (!pre) {
    t = performance.now();
    const tb = kTables(scene, scene.lineStyle, scene.lineDist, false);
    kMs = performance.now() - t;
    const s = kSize(n, tb.lines, tb.runs.length >> 1, tb.curves, tb.anchors, tb.A.length / 4 / K_TEX_W, tb.E.length / 4 / K_TEX_W);
    k = { usable: null, order: s.gpuBytes.order, lines: s.gpuBytes.lines, curves: s.gpuBytes.curves, alloc: s.allocBytes, temp: s.tempBytes };
  } else {
    k = { usable: pre, order: 0, lines: 0, curves: 0, alloc: 0, temp: 0 };
  }
  const mu = process.memoryUsage();
  const out: ChildResult = {
    file: basename(path), fileMB: MB(fileBytes), mode,
    loadMs: Math.round(loadMs), snapMs: Math.round(snapMs), kMs: Math.round(kMs),
    entities: scene.entities.count, segs: n, physSegs: scene.linePos.length / 4,
    curves: scene.curves ? Math.floor(scene.curves.length / 9) : 0, texts: scene.texts.length, tris: scene.triPos.length / 6,
    cut: scene.missing ? scene.missing.causes.map(String) : null,
    cpu, boxBytes, gpuNow, k,
    // 今の描き方は、持たない円の線分を UPLOAD_CHUNK_BYTES ずつ作りながら送る（位置 16 バイトあたり、ほかの欄も同じ本数）
    temp: { kBuild: k.usable ? 0 : k.temp, nowUpload: Math.round((UPLOAD_CHUNK_BYTES / 16) * 28), file: fileBytes },
    measured: { baseRSS: before.VmRSS ?? 0, peakRSS: afterSnap.VmHWM ?? 0, rssAfterLoad: afterLoad.VmRSS ?? 0, rssAfterSnap: afterSnap.VmRSS ?? 0, heapUsed: mu.heapUsed, arrayBuffers: mu.arrayBuffers },
  };
  process.stdout.write(`${JSON.stringify(out)}\n`);
}

function report(r: ChildResult): string {
  const cpuTotal = Object.values(r.cpu).reduce((s, v) => s + v, 0);
  const gNow = r.gpuNow.lines + r.gpuNow.fills + r.gpuNow.dots;
  const kLines = r.k && !r.k.usable ? r.k.order + r.k.lines + r.k.curves : null;
  const lines: string[] = [];
  lines.push(`■ ${r.file}（${r.fileMB}MB）・${r.mode === 'full' ? '上限なし（全部を表示するのに要る量）' : r.mode === 'plan' ? 'K の予定（M：量の予算で止める）' : '今の上限（500 万本・150 万個）'}`);
  lines.push(`  図形 ${r.entities.toLocaleString()}・描く線分 ${r.segs.toLocaleString()}（本体が持つ実の線分 ${r.physSegs.toLocaleString()}）・円の式 ${r.curves.toLocaleString()}・文字 ${r.texts.toLocaleString()}・塗りの三角形 ${r.tris.toLocaleString()}${r.cut ? `・上限で欠けた（${r.cut.join('・')}）` : '・欠けなし'}`);
  lines.push(`  【数えた量・本体】合計 ${MB(cpuTotal)}MB：${Object.entries(r.cpu).map(([k, v]) => `${k} ${MB(v)}`).join('・')}（文字は推定）`);
  const dataBytes = cpuTotal - r.cpu['吸着の索引'] - r.cpu['文字'];
  lines.push(`    配列の入れ物（実際に確保した大きさ）：${MB(r.boxBytes)}MB（中身 ${MB(dataBytes)}MB との差 ${MB(r.boxBytes - dataBytes)}MB は、大きな入れ物の一部だけを使っている分）`);
  lines.push(`  【数えた量・GPU】今の描き方：線 ${MB(r.gpuNow.lines)}MB＋塗り ${MB(r.gpuNow.fills)}＋点 ${MB(r.gpuNow.dots)}＝${MB(gNow)}MB`
    + `／K：${kLines === null ? `使わない（${r.k?.usable}）` : `線データ ${MB(kLines)}MB（区切りと目次 ${MB(r.k!.order)}・線 ${MB(r.k!.lines)}・曲線と目印 ${MB(r.k!.curves)}、確保 ${MB(r.k!.alloc)}MB）＋塗り・点 ${MB(r.gpuNow.fills + r.gpuNow.dots)}MB`}`);
  lines.push(`  【数えた量・一時】K の表を作る間 ${MB(r.temp.kBuild)}MB・今の描き方で送る間 ${MB(r.temp.nowUpload)}MB・読み込み中のファイル ${MB(r.temp.file)}MB`);
  lines.push(`  【数えた量・連続して開くとき】前の図面を手放さなければ重なる量：本体 ${MB(cpuTotal)}MB＋GPU ${MB(kLines !== null ? kLines + r.gpuNow.fills + r.gpuNow.dots : gNow)}MB（前と次の大きさの和が 32MB 以上なら手放してから読む決まり）`);
  const okNow = r.gpuNow.lines <= GPU_LINE_BUDGET, okK = kLines !== null && kLines <= GPU_LINE_BUDGET, okCpu = r.physSegs <= CPU_SEG_BUDGET;
  lines.push(`  【予算（暫定）】GPU の線データ 140MB：今の描き方 ${MB(r.gpuNow.lines)}MB ${okNow ? '内' : '超え'}／K ${kLines === null ? '―' : `${MB(kLines)}MB ${okK ? '内' : '超え'}`}・本体の線分 500 万本：${r.physSegs.toLocaleString()} 本 ${okCpu ? '内' : '超え'}`);
  const m = r.measured, d = (x: number): number => MB(x - m.baseRSS);
  lines.push(`  【実測・PC の Node（iPhone の値ではない。読む前 ${MB(m.baseRSS)}MB からの増え）】読み込み中の最大 +${d(m.peakRSS)}MB・読み終わり +${d(m.rssAfterLoad)}MB・吸着索引のあと +${d(m.rssAfterSnap)}MB（JS ${MB(m.heapUsed)}・ArrayBuffer ${MB(m.arrayBuffers)}）`);
  lines.push(`  時間（PC）：読み込み ${r.loadMs}ms・吸着索引 ${r.snapMs}ms・K の表 ${r.kMs}ms`);
  return lines.join('\n');
}

const args = process.argv.slice(2);
if (args[0] === '--child') {
  await child(args[1], args[2] as 'capped' | 'full' | 'plan');
} else {
  let jsonOut: string | null = null;
  if (args[0] === '--json') { jsonOut = args[1]; args.splice(0, 2); }
  if (!args.length) {
    console.error('図面のパスを渡してください');
    process.exit(1);
  }
  const all: ChildResult[] = [];
  for (const f of args) {
    for (const mode of ['capped', 'full', 'plan'] as const) {
      const r = spawnSync(process.execPath, [...process.execArgv, '--max-old-space-size=12000', '--expose-gc', process.argv[1], '--child', f, mode], { encoding: 'utf8', maxBuffer: 1 << 26 });
      const line = r.stdout.split('\n').find((l) => l.startsWith('{'));
      if (r.status !== 0 || !line) {
        console.log(`■ ${basename(f)}・${mode}：失敗 ${r.status} ${r.stderr.split('\n').filter((l) => !/ExperimentalWarning|trace-warnings/.test(l)).slice(0, 3).join(' ')}`);
        continue;
      }
      const res = JSON.parse(line) as ChildResult;
      all.push(res);
      console.log(report(res));
    }
  }
  if (jsonOut) writeFileSync(jsonOut, all.map((r) => JSON.stringify(r)).join('\n') + '\n');
}
