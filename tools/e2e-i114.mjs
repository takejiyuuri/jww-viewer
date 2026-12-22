// I-114（D-182）：とても大きく拡大したとき、画面の円と吸着の交点がずれる件の直し（案 A・B）を、ブラウザで描いて確かめる。
//   node tools/e2e-i114.mjs [図面のパス ...]   （無ければ samples/ の .jww すべて）
// 1. ふだんの倍率（全体・4・16・64 倍と、隔たりが FINE_PX（2 CSS ピクセル）を少し下回る倍率）では、切り替え（fineCurve）の入り・切りで
//    絵が 1 画素も違わない（今の描き方・K・K の番号表〈B-1〉のそれぞれ）
// 2. とても大きく拡大したとき（弦と曲線の隔たりが 20 デバイスピクセル以上）、入りでは元の曲線の上の点が描かれ、
//    弦の真ん中は描かれない（切りでは弦の真ん中が描かれ、曲線の上の点は描かれない）。拡大鏡の中も同じ
// 3. 吸着（案 B）：その倍率で、指を元の曲線の上の点に置くと、曲線に吸い付く（候補の探し方を広げる前は「何もない」になる所）
// 4. 細かく描き直す線分を作る時間・数（上限で弦のまま描いた曲線の数）
// 図面の名前や中身は結果に出さない（数と時間だけ）
import { chromium, devices } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import { startServer } from './serve.mjs';
import { sampleFiles } from './samples.mjs';

const files = process.argv.slice(2).length ? process.argv.slice(2) : sampleFiles();
const W = 540, H = 810, DPR = 2;
const CASES = Number(process.env.I114_CASES ?? 24);

const srv = await startServer({ port: Number(process.env.I114_PORT ?? 5347), host: false, quiet: true });
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--js-flags=--max-old-space-size=8192'] });
const context = await browser.newContext({ ...devices['iPhone 14 Pro'], hasTouch: true });
const page = await context.newPage();
const errors = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));

let failures = 0;
const check = (msg, ok, info) => {
  if (ok) console.log(`OK  ${msg}`);
  else { failures++; console.log(`NG  ${msg}`, info === undefined ? '' : JSON.stringify(info)); }
};

const served = new Map();
const fileSrv = http.createServer((req, res) => {
  const key = decodeURIComponent((req.url ?? '').split('/').pop() ?? '');
  const f = served.get(key);
  if (!f) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Access-Control-Allow-Origin': '*', 'Content-Length': fs.statSync(f).size });
  fs.createReadStream(f).pipe(res);
});
await new Promise((r) => fileSrv.listen(0, '127.0.0.1', r));
const fileBase = `http://127.0.0.1:${fileSrv.address().port}/`;

await page.goto(srv.url, { waitUntil: 'networkidle' });

const inPage = async (arg) => {
  const { key, name, W, H, DPR, fileBase, CASES } = arg;
  const { loadDrawing } = await import('/src/formats/load.ts');
  const { lineTable, buildLimits, CURVE_STRIDE } = await import('/src/render/builder.ts');
  const { Renderer, drawTune } = await import('/src/render/renderer.ts');
  const { SnapIndex, snapTable } = await import('/src/measure/snap.ts');
  const { segsOf } = await import('/src/render/segs.ts');
  const { curveErrors } = await import('/src/render/curveerr.ts');
  const { FINE_PX } = await import('/src/render/finecurve.ts');
  const { buildPalette, BACKGROUND_RGB, DEFAULT_DISPLAY } = await import('/src/render/theme.ts');
  drawTune.cullMinSegs = 0;
  let buf = await (await fetch(`${fileBase}${encodeURIComponent(key)}`)).arrayBuffer();
  lineTable.lazy = true; buildLimits.kPlan = true; buildLimits.kMaxRows = 16384;
  const scene = (await loadDrawing(buf, name)).scene;
  buf = null;
  snapTable.levels = true; snapTable.curves = true;
  const index = new SnapIndex(scene);
  const ce = curveErrors(scene);
  const g = segsOf(scene);
  const out = { name, segs: g.count, curves: ce.err.length, maxErrMm: +ce.max.toFixed(4), modes: [], snap: null };
  if (!(ce.max > 0)) return out;

  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const gl = canvas.getContext('webgl2', { antialias: true, alpha: false, depth: false, stencil: false, powerPreference: 'high-performance', desynchronized: true });
  const bg = BACKGROUND_RGB.dark;
  const palette = buildPalette(scene.colors, scene.colorGroup, new Set(), DEFAULT_DISPLAY);
  const A = new Uint8Array(W * H * 4), B = new Uint8Array(W * H * 4);
  const read = (into) => gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, into);
  const ndiff = (a, c) => { let d = 0; for (let q = 0; q < a.length; q += 4) if (a[q] !== c[q] || a[q + 1] !== c[q + 1] || a[q + 2] !== c[q + 2]) d++; return d; };
  // (sx, sy) のまわり（半径 rad デバイスピクセル）に背景でない画素があるか。sy は下から
  const litAt = (a, sx, sy, rad = 1) => {
    for (let y = Math.round(sy) - rad; y <= Math.round(sy) + rad; y++) {
      for (let x = Math.round(sx) - rad; x <= Math.round(sx) + rad; x++) {
        if (x < 0 || y < 0 || x >= W || y >= H) continue;
        const q = (y * W + x) * 4;
        if (Math.abs(a[q] - bg[0]) + Math.abs(a[q + 1] - bg[1]) + Math.abs(a[q + 2] - bg[2]) > 24) return true;
      }
    }
    return false;
  };

  // 調べる曲線：隔たりの大きいものから半分、残りは間隔をあけて選ぶ
  const ks = [];
  for (let k = 0; k < ce.err.length; k++) if (ce.count[k] >= 2) ks.push(k);
  const byErr = ks.slice().sort((a, b) => ce.err[b] - ce.err[a]);
  const pick = new Set(byErr.slice(0, CASES >> 1));
  for (let q = 0; q < CASES && pick.size < Math.min(CASES, ks.length); q++) pick.add(ks[Math.floor((q + 0.5) * ks.length / CASES)]);
  const cv = scene.curves;
  const p2 = new Float64Array(2), p3 = new Float64Array(2);
  const cases = [];
  for (const k of pick) {
    const o = k * CURVE_STRIDE, n = ce.count[k], j = n >> 1;
    const t = cv[o + 7] + (cv[o + 8] * (j + 0.5)) / n;
    const mx = cv[o + 1] + cv[o + 3] * Math.cos(t) + cv[o + 5] * Math.sin(t);
    const my = cv[o + 2] + cv[o + 4] * Math.cos(t) + cv[o + 6] * Math.sin(t);
    g.pointOf(ce.from[k] + j, false, p2); g.pointOf(ce.from[k] + j, true, p3);
    const cx = (p2[0] + p3[0]) / 2, cy = (p2[1] + p3[1]) / 2;
    const sag = Math.hypot(mx - cx, my - cy);
    if (!(sag > 1e-7)) continue;
    cases.push({ k, mx, my, cx, cy, sag, zoom: Math.min(2e6, Math.max(3300 * DPR, 24 / sag)) });
  }

  const b = scene.bounds;
  const fit = Math.min(W / (b.maxX - b.minX || 1), H / (b.maxY - b.minY || 1)) * 0.94;
  const centers = [[(b.minX + b.maxX) / 2, (b.minY + b.maxY) / 2]];
  for (let q = 0; q < 2; q++) { g.pointOf(Math.floor(g.count * (q + 1) / 3), false, p2); centers.push([p2[0], p2[1]]); }
  // 隔たりが FINE_PX（2 CSS ピクセル）を少し下回る倍率（入りでも何もしない）
  const below = (FINE_PX * DPR * 0.98) / ce.max;

  for (const mode of ['lines', 'K', 'K+cull']) {
    localStorage.setItem('jww-viewer:dev-stage5', JSON.stringify({ kDraw: mode !== 'lines', mDraw: mode !== 'lines' }));
    const cull = mode === 'K+cull';
    const rOff = new Renderer(canvas), rOn = new Renderer(canvas);
    rOff.swOverride = { kCull: cull, motionImage: false, fineCurve: false };
    rOn.swOverride = { kCull: cull, motionImage: false, fineCurve: true };
    for (const r of [rOff, rOn]) { r.setBackground(bg); r.setPalette(palette); r.setLayerVisibility(new Uint8Array(256).fill(1)); r.setScene(scene); if (cull) r.setCullIndex(index, scene); }
    const m = { mode, method: rOn.lineMethod.method, same: 0, sameViews: 0, diffViews: [], hi: { cases: 0, onCurve: 0, chordGone: 0, offChord: 0, offCurveDark: 0, crowded: 0, inset: 0, fails: [] }, planMs: [], pieces: 0, left: 0 };
    if (mode !== 'lines' && m.method !== 'k') { m.skip = 'K を使えない図面'; out.modes.push(m); rOff.clearScene(); rOn.clearScene(); continue; }
    // 表（B-1）は描くこまと別に作るので、出来上がるまで進めてから比べる
    const settle = (r, v) => {
      r.draw(v, DPR);
      const c = r.cullInfo;
      for (let round = 0; round < 8 && c?.main?.pending; round++) { let k = 0; while (k++ < 100000 && c.main.pending) c.main.step(4); r.draw(v, DPR); }
    };
    // 1. ふだんの倍率
    // 隔たりが FINE_PX を超える倍率は、入りで絵が細かくなるので比べない
    const zooms = [fit, fit * 4, fit * 16, fit * 64, below].filter((z) => z <= below);
    for (const z of zooms) {
      for (const [x, y] of centers) {
        const v = { cx: x, cy: y, zoom: z };
        settle(rOff, v); read(A);
        settle(rOn, v); read(B);
        const d = ndiff(A, B);
        m.sameViews++;
        if (d === 0) m.same++; else m.diffViews.push({ zoomCss: +(z / DPR).toFixed(3), d });
      }
    }
    // 2. とても大きく拡大
    for (const c of cases) {
      const v = { cx: c.mx, cy: c.my, zoom: c.zoom };
      const sx = W / 2, sy = H / 2;
      const chx = W / 2 + (c.cx - c.mx) * c.zoom, chy = H / 2 + (c.cy - c.my) * c.zoom;
      settle(rOff, v); read(A);
      settle(rOn, v); read(B);
      const t = rOn.lastFine;
      if (t.built) m.planMs.push(t.ms);
      m.pieces = Math.max(m.pieces, t.pieces); m.left += t.left;
      const offCurve = litAt(A, sx, sy), offChord = litAt(A, chx, chy);
      if (!offChord) continue; // 隠している色・レイヤなど（切りでも描かれていない）
      m.hi.cases++;
      m.hi.offChord++;
      // 弦の真ん中のすぐ近く（5 デバイスピクセル以内）を別の図形が通っている所では、「弦が消えた」かどうかを画素で見分けられない
      const crowded = index.linesNear(c.cx, c.cy, 5 / c.zoom).some((l) => index.curveOf.of(l.index) !== c.k);
      if (crowded) m.hi.crowded++;
      if (!offCurve && !crowded) m.hi.offCurveDark++;
      const onCurve = litAt(B, sx, sy), onChord = litAt(B, chx, chy);
      if (onCurve) m.hi.onCurve++;
      // 切りで曲線の上の点に何も無い所（ほかの線が重なっていない所）では、入りで弦の真ん中が消えていること
      if (!offCurve && !onChord && !crowded) m.hi.chordGone++;
      // 拡大鏡：同じ点を中心に 2 倍で
      const s = 200, ix = 20, iy = 20;
      rOn.draw(v, DPR);
      rOn.drawInset({ cx: c.mx, cy: c.my, zoom: c.zoom * 2 }, ix, iy, s, s, DPR);
      read(B);
      const insetOk = litAt(B, ix + s / 2, iy + s / 2);
      if (insetOk) m.hi.inset++;
      if (!onCurve || (!offCurve && !crowded && onChord) || !insetOk) m.hi.fails.push({ sagMm: +c.sag.toFixed(5), zoomCss: Math.round(c.zoom / DPR), onCurve, onChord, offCurve, insetOk });
    }
    rOff.clearScene(); rOn.clearScene();
    out.modes.push(m);
  }

  // 3. 吸着（案 B）：曲線の上の点に指を置く。CSS で 22 ピクセルの半径
  const snap = { cases: 0, onCurve: 0, beforeMiss: 0 };
  for (const c of cases) {
    const radius = 22 / (c.zoom / DPR);
    snapTable.curveErr = true;
    const r1 = index.query(c.mx, c.my, radius);
    snapTable.curveErr = false;
    const r0 = index.query(c.mx, c.my, radius);
    snapTable.curveErr = true;
    snap.cases++;
    if (r1.kind !== 'free' && Math.hypot(r1.x - c.mx, r1.y - c.my) <= radius) snap.onCurve++;
    if (r0.kind === 'free') snap.beforeMiss++;
  }
  out.snap = snap;
  return out;
};

for (const f of files) {
  const key = `${served.size}_${path.basename(f)}`;
  served.set(key, f);
  const label = `図面${served.size}`;
  const r = await page.evaluate(inPage, { key, name: path.basename(f), W, H, DPR, fileBase, CASES });
  console.log(`--- ${label}：線分 ${r.segs} 本、曲線 ${r.curves} 件、弦と曲線の隔たり 最大 ${r.maxErrMm}mm`);
  if (!r.modes.length) { console.log('    曲線が無いので確かめない'); continue; }
  for (const m of r.modes) {
    if (m.skip) { console.log(`    ${m.mode}：${m.skip}（確かめない）`); continue; }
    check(`${label} ${m.mode}：ふだんの倍率で入り・切りの絵が同じ（${m.same}/${m.sameViews} 画面）`, m.same === m.sameViews, m.diffViews);
    const h = m.hi;
    check(`${label} ${m.mode}：とても大きく拡大して、曲線の上の点が描かれる（${h.onCurve}/${h.cases}、切りでは ${h.cases - h.offCurveDark}/${h.cases}）`, h.cases > 0 && h.onCurve === h.cases, h.fails.slice(0, 5));
    check(`${label} ${m.mode}：弦の真ん中は描かない（${h.chordGone}/${h.offCurveDark}、別の図形が重なる所 ${h.crowded} を除く、切りでは ${h.offChord}/${h.cases} が弦で描かれていた）`, h.chordGone === h.offCurveDark && h.crowded * 4 <= h.cases, h.fails.slice(0, 5));
    check(`${label} ${m.mode}：拡大鏡でも曲線の上の点が描かれる（${h.inset}/${h.cases}）`, h.inset === h.cases, h.fails.slice(0, 5));
    const ms = m.planMs.slice().sort((a, b) => a - b);
    console.log(`    細かく描き直す線分を作る時間 平均 ${(ms.reduce((a, b) => a + b, 0) / (ms.length || 1)).toFixed(2)}ms・最大 ${(ms.at(-1) ?? 0).toFixed(2)}ms、線分 最大 ${m.pieces} 本、上限で弦のまま ${m.left} 件`);
  }
  const s = r.snap;
  check(`${label} 吸着：とても大きく拡大して曲線の上に指を置くと曲線に吸い付く（${s.onCurve}/${s.cases}、広げる前は ${s.beforeMiss} 件が「何もない」）`, s.cases > 0 && s.onCurve === s.cases, s);
}

check('ページのエラーなし', errors.length === 0, errors.slice(0, 5));
console.log(failures ? `\n${failures} 件 NG` : '\nすべて OK');
await browser.close();
fileSrv.close();
await srv.close?.();
process.exit(failures ? 1 : 0);
