// D-184（D-182 の条件付き合格の送信前の確認）：円の細かい描き直し（I-114 案 A）と吸着の候補の広げ方（案 B）を、
// 表示上限・予算で途中までしか描いていない円・円弧・楕円、隠したレイヤ・色、細かい描き直しの上限で確かめる。
//   node tools/e2e-finepartial.mjs [図面のパス ...]   （無ければ samples/ の .jww すべて）
// 1. 全部を描いた図面では、どの曲線も「弦が元の式の等分」と判定される（途中までと取り違えない）
// 2. 線分の上限（今の描き方）と量の予算（K の予定）で、ある曲線の途中で打ち切った図面を作り、
//    - その曲線は「途中まで」と判定され、ほかの曲線は等分のまま
//    - とても大きく拡大しても、見えていない所（打ち切った先）は描かれない（入り・切りとも）
//    - 描いてある弦は入り・切りとも同じに描かれる（細かく描き直さない）
//    - 見えていない所の近くで、見えていない所へ新しく吸い付かない（候補を広げる前と違うのは、描いてある別の曲線に吸い付いた所だけ）
// 3. 隠したレイヤ・隠した色の曲線は、とても大きく拡大して細かく描き直しても描かれない
// 4. 細かい描き直しの上限に当たった曲線は、弦のまま描かれる（消えない）
// 5. 曲線の表（弦と曲線の隔たり）と、曲線を升目に入れた表のメモリ
// 図面の名前や中身は結果に出さない（数と時間だけ）
import { chromium, devices } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import { startServer } from './serve.mjs';
import { sampleFiles } from './samples.mjs';

const files = process.argv.slice(2).length ? process.argv.slice(2) : sampleFiles();
const W = 540, H = 810, DPR = 2;

const srv = await startServer({ port: Number(process.env.FP_PORT ?? 5348), host: false, quiet: true });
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
  const { key, name, W, H, DPR, fileBase } = arg;
  const { loadDrawing } = await import('/src/formats/load.ts');
  const { lineTable, buildLimits, CURVE_STRIDE } = await import('/src/render/builder.ts');
  const { Renderer, drawTune } = await import('/src/render/renderer.ts');
  const { SnapIndex, snapTable } = await import('/src/measure/snap.ts');
  const { segsOf } = await import('/src/render/segs.ts');
  const { curveErrors } = await import('/src/render/curveerr.ts');
  const { FINE_PX, fineLimits, fineGridBytes } = await import('/src/render/finecurve.ts');
  const { buildPalette, BACKGROUND_RGB, DEFAULT_DISPLAY } = await import('/src/render/theme.ts');
  drawTune.cullMinSegs = 0;
  const buf = await (await fetch(`${fileBase}${encodeURIComponent(key)}`)).arrayBuffer();
  const keep = { ...buildLimits };
  const load = async (limits) => {
    Object.assign(buildLimits, keep, limits);
    lineTable.lazy = true;
    try { return (await loadDrawing(buf.slice(0), name)).scene; } finally { Object.assign(buildLimits, keep); }
  };
  const out = { name, curves: 0, partialFull: 0, cuts: [], hidden: null, limit: null, mem: null };
  const full = await load({ kPlan: true, kMaxRows: 16384 });
  const ceF = curveErrors(full);
  const gF = segsOf(full);
  out.curves = ceF.err.length;
  for (let k = 0; k < ceF.err.length; k++) if (ceF.count[k] > 0 && !ceF.even(k)) out.partialFull++;
  if (!(ceF.max > 0)) return out;

  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const gl = canvas.getContext('webgl2', { antialias: true, alpha: false, depth: false, stencil: false, powerPreference: 'high-performance', desynchronized: true });
  const bg = BACKGROUND_RGB.dark;
  const A = new Uint8Array(W * H * 4), B = new Uint8Array(W * H * 4), C = new Uint8Array(W * H * 4);
  const read = (into) => gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, into);
  const ndiff = (a, c) => { let d = 0; for (let q = 0; q < a.length; q += 4) if (a[q] !== c[q] || a[q + 1] !== c[q + 1] || a[q + 2] !== c[q + 2]) d++; return d; };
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
  const curvePt = (cv, k, f) => {
    const o = k * CURVE_STRIDE;
    const t = cv[o + 7] + cv[o + 8] * f;
    return [cv[o + 1] + cv[o + 3] * Math.cos(t) + cv[o + 5] * Math.sin(t), cv[o + 2] + cv[o + 4] * Math.cos(t) + cv[o + 6] * Math.sin(t)];
  };
  const pairFor = (scene, mode) => {
    localStorage.setItem('jww-viewer:dev-stage5', JSON.stringify({ kDraw: mode !== 'lines', mDraw: mode !== 'lines' }));
    const rOff = new Renderer(canvas), rOn = new Renderer(canvas);
    rOff.swOverride = { kCull: false, motionImage: false, fineCurve: false };
    rOn.swOverride = { kCull: false, motionImage: false, fineCurve: true };
    const pal = buildPalette(scene.colors, scene.colorGroup, new Set(), DEFAULT_DISPLAY);
    for (const r of [rOff, rOn]) { r.setBackground(bg); r.setPalette(pal); r.setLayerVisibility(new Uint8Array(256).fill(1)); r.setScene(scene); }
    return { rOff, rOn, pal, done: () => { rOff.clearScene(); rOn.clearScene(); } };
  };
  // 点が曲線 k の上にあるか（rel：楕円の式からのずれの割合）と、曲線の始めからの割合（0〜1）
  const paramOn = (cv, k, x, y) => {
    const o = k * CURVE_STRIDE;
    const dx = x - cv[o + 1], dy = y - cv[o + 2];
    const det = cv[o + 3] * cv[o + 6] - cv[o + 5] * cv[o + 4];
    const cs = (dx * cv[o + 6] - dy * cv[o + 5]) / det, sn = (cv[o + 3] * dy - cv[o + 4] * dx) / det;
    let f = (Math.atan2(sn, cs) - cv[o + 7]) / cv[o + 8];
    if (Math.abs(cv[o + 8]) >= Math.PI * 2 - 1e-9) f -= Math.floor(f);
    else { const a = Math.atan2(sn, cs) - cv[o + 7]; const tw = Math.PI * 2 * Math.sign(cv[o + 8]); f = (a - Math.floor(a / tw) * tw) / cv[o + 8]; }
    return { rel: Math.abs(Math.hypot(cs, sn) - 1), frac: f };
  };
  // 画面の座標（下から）
  const scr = (v, x, y) => [W / 2 + (x - v.cx) * v.zoom, H / 2 + (y - v.cy) * v.zoom];

  // ---------- 2. 途中で打ち切った図面 ----------
  // 打ち切る曲線：弦が 16 本以上で、隔たりの大きいもの
  let target = -1;
  for (let k = 0; k < ceF.err.length; k++) if (ceF.count[k] >= 16 && ceF.even(k) && (target < 0 || ceF.err[k] > ceF.err[target])) target = k;
  if (target >= 0) {
    const nF = ceF.count[target], half = nF >> 1, cutAt = ceF.from[target] + half;
    // 隔たりが 20 デバイスピクセル以上に見える倍率
    const sag = ceF.err[target];
    const Z = Math.min(2e6, Math.max(3300 * DPR, 24 / sag));
    for (const how of ['lines', 'budget']) {
      const scene = how === 'lines'
        ? await load({ kPlan: false, lineFloats: cutAt * 4 })
        : await load({ kPlan: true, kMaxRows: 16384, kSegments: cutAt });
      const ce = curveErrors(scene);
      const r = { how, cut: !!scene.missing, same: false, kept: 0, full: nF, partial: [], hiddenViews: 0, hiddenLitOn: 0, hiddenLitOff: 0, keptViews: 0, keptSame: 0, snaps: 0, snapDiff: 0, snapBad: 0, snapShown: 0, snapDiffs: [], modes: [] };
      // 打ち切った曲線は同じ番号で、弦の数が減っている
      const cvT = scene.curves, cvF = full.curves;
      let sameCurve = target < ce.err.length;
      for (let q = 1; q <= 8 && sameCurve; q++) if (cvT[target * CURVE_STRIDE + q] !== cvF[target * CURVE_STRIDE + q]) sameCurve = false;
      r.same = sameCurve && ce.from[target] === ceF.from[target];
      r.kept = sameCurve ? ce.count[target] : -1;
      for (let k = 0; k < ce.err.length; k++) if (ce.count[k] > 0 && !ce.even(k)) r.partial.push(k === target ? 'target' : k);
      if (r.same && r.kept > 0 && r.kept < nF) {
        const kept = r.kept;
        for (const mode of ['lines', 'K']) {
          const p = pairFor(scene, mode);
          const m = { mode, method: p.rOn.lineMethod.method, hiddenViews: 0, hiddenLitOn: 0, hiddenLitOff: 0, keptViews: 0, keptSame: 0, keptLit: 0 };
          if (mode === 'K' && m.method !== 'k') { m.skip = true; r.modes.push(m); p.done(); continue; }
          // 見えていない所（打ち切った先）の 6 点を、それぞれ画面の真ん中にして
          for (let q = 0; q < 6; q++) {
            const f = (kept + 0.5 + ((nF - kept - 1) * q) / 5) / nF;
            const [hx, hy] = curvePt(cvF, target, f);
            const v = { cx: hx, cy: hy, zoom: Z };
            p.rOff.draw(v, DPR); read(A);
            p.rOn.draw(v, DPR); read(B);
            if (litAt(A, W / 2, H / 2)) continue; // ほかの線が重なっている所は数えない
            m.hiddenViews++;
            if (litAt(B, W / 2, H / 2)) m.hiddenLitOn++;
          }
          // 描いてある弦（最後の 3 本）：弦の真ん中と、曲線の上の点
          for (const j of [kept - 1, kept - 2, kept - 3]) {
            if (j < 0) continue;
            const [mx, my] = curvePt(cvF, target, (j + 0.5) / nF);
            const [ax, ay] = curvePt(cvF, target, j / nF), [bx, by] = curvePt(cvF, target, (j + 1) / nF);
            const cx = (ax + bx) / 2, cy = (ay + by) / 2;
            const v = { cx: (mx + cx) / 2, cy: (my + cy) / 2, zoom: Z };
            p.rOff.draw(v, DPR); read(A);
            p.rOn.draw(v, DPR); read(B);
            const [s1x, s1y] = scr(v, cx, cy), [s2x, s2y] = scr(v, mx, my);
            m.keptViews++;
            if (litAt(A, s1x, s1y) === litAt(B, s1x, s1y) && litAt(A, s2x, s2y) === litAt(B, s2x, s2y)) m.keptSame++;
            if (litAt(B, s1x, s1y)) m.keptLit++;
          }
          r.modes.push(m);
          p.done();
        }
        // 吸着：見えていない所と、描いてある弦の終わりのまわり
        snapTable.levels = true; snapTable.curves = true;
        const index = new SnapIndex(scene);
        const radius = 22 / (Z / DPR);
        const pts = [];
        for (let q = 0; q <= 40; q++) {
          const f = (kept - 2 + ((nF - kept + 2) * q) / 40) / nF;
          const [x, y] = curvePt(cvF, target, f);
          for (const [dx, dy] of [[0, 0], [0.5, 0], [-0.5, 0], [0, 0.5], [0, -0.5]]) pts.push([x + dx * radius, y + dy * radius]);
        }
        for (const [x, y] of pts) {
          snapTable.curveErr = true; const s1 = index.query(x, y, radius);
          snapTable.curveErr = false; const s0 = index.query(x, y, radius);
          snapTable.curveErr = true;
          r.snaps++;
          if (s1.kind !== s0.kind || s1.x !== s0.x || s1.y !== s0.y) {
            r.snapDiff++;
            // 変わった所は、描いてある（途中までではない）曲線の上に吸い付いたものか。打ち切った曲線の見えていない所なら NG
            let onShown = false, onHiddenTarget = false;
            for (let k = 0; k < ce.err.length; k++) {
              if (!ce.count[k]) continue;
              const q = paramOn(cvT, k, s1.x, s1.y);
              if (!(q.rel < 1e-6)) continue;
              if (k === target) { if (q.frac > kept / nF + 1e-9) onHiddenTarget = true; else onShown = true; }
              else if (ce.even(k) && q.frac <= 1 + 1e-9) onShown = true;
            }
            if (onHiddenTarget || !onShown) { r.snapBad++; if (r.snapDiffs.length < 5) r.snapDiffs.push({ before: s0.kind, after: s1.kind, onHiddenTarget, onShown }); }
            else r.snapShown++;
          }
        }
      }
      out.cuts.push(r);
    }
  }

  // ---------- 3・4. 全部を描いた図面で：隠したレイヤ・色、上限 ----------
  // 細かく描き直す曲線を 8 件（隔たりの大きい順）
  const ks = [];
  for (let k = 0; k < ceF.err.length; k++) if (ceF.count[k] >= 4) ks.push(k);
  ks.sort((a, b) => ceF.err[b] - ceF.err[a]);
  const cvF = full.curves;
  const hid = { cases: 0, shown: 0, layerHidden: 0, colorHidden: 0, fails: [] };
  const lim = { views: 0, zeroSame: 0, pieceViews: 0, pieceKept: 0, oneViews: 0, chordsChecked: 0, chordsKept: 0, fails: [] };
  {
    const p = pairFor(full, 'lines');
    for (const k of ks.slice(0, 8)) {
      const n = ceF.count[k], j = n >> 1;
      const [mx, my] = curvePt(cvF, k, (j + 0.5) / n);
      const [ax, ay] = curvePt(cvF, k, j / n), [bx, by] = curvePt(cvF, k, (j + 1) / n);
      const cx = (ax + bx) / 2, cy = (ay + by) / 2;
      const Z = Math.min(2e6, Math.max(3300 * DPR, 24 / ceF.err[k]));
      const v = { cx: mx, cy: my, zoom: Z };
      const [chx, chy] = scr(v, cx, cy);
      p.rOff.draw(v, DPR); read(A);
      if (!litAt(A, chx, chy) || litAt(A, W / 2, H / 2)) continue; // 弦が描かれ、曲線の上の点にほかの線が無い所だけ
      hid.cases++;
      p.rOn.draw(v, DPR); read(B);
      if (litAt(B, W / 2, H / 2)) hid.shown++;
      const id = ceF.from[k] + j;
      // レイヤを隠す
      const vis = new Uint8Array(256).fill(1); vis[gF.layer(id)] = 0;
      p.rOn.setLayerVisibility(vis); p.rOff.setLayerVisibility(vis);
      p.rOff.draw(v, DPR); read(A); p.rOn.draw(v, DPR); read(B);
      const lOk = !litAt(A, chx, chy) ? (!litAt(B, W / 2, H / 2) && !litAt(B, chx, chy)) : true;
      if (lOk) hid.layerHidden++;
      p.rOn.setLayerVisibility(new Uint8Array(256).fill(1)); p.rOff.setLayerVisibility(new Uint8Array(256).fill(1));
      // 色を隠す
      const pal2 = buildPalette(full.colors, full.colorGroup, new Set([full.colorGroup[gF.color(id)]]), DEFAULT_DISPLAY);
      p.rOn.setPalette(pal2); p.rOff.setPalette(pal2);
      p.rOff.draw(v, DPR); read(A); p.rOn.draw(v, DPR); read(B);
      const cOk = !litAt(A, chx, chy) ? (!litAt(B, W / 2, H / 2) && !litAt(B, chx, chy)) : true;
      if (cOk) hid.colorHidden++;
      p.rOn.setPalette(p.pal); p.rOff.setPalette(p.pal);
      if (!lOk || !cOk) hid.fails.push({ lOk, cOk });

      // 上限 0：細かく描き直さず、切りと同じ絵（弦のまま）
      // （細かい描き直しは見ている所ごとに覚えているので、わずかにずらして作り直させる）
      fineLimits.curves = 0;
      const v0 = { ...v, cx: v.cx + 1e-7 / Z };
      p.rOff.draw(v0, DPR); read(A); p.rOn.draw(v0, DPR); read(B);
      lim.views++;
      if (ndiff(A, B) === 0) lim.zeroSame++;
      fineLimits.curves = 128;
      // 細かい線分の数の上限に当たる（この曲線は直せない）：この曲線の弦の真ん中は描かれたまま
      fineLimits.pieces = 1;
      const v1 = { ...v, cx: v.cx + 2e-7 / Z };
      const [c1x, c1y] = scr(v1, cx, cy);
      p.rOn.draw(v1, DPR); read(B);
      lim.pieceViews++;
      if (litAt(B, c1x, c1y) && p.rOn.lastFine.curves === 0) lim.pieceKept++;
      fineLimits.pieces = 1 << 15;
    }
    // 上限 1：細かく描き直す曲線が 2 件以上ある画面で、直さなかった曲線は弦のまま描かれる
    for (const k of ks.slice(0, 40)) {
      if (lim.oneViews >= 4) break;
      const n = ceF.count[k];
      const [mx, my] = curvePt(cvF, k, 0.5 / n);
      for (const zf of [1.5, 3, 8]) {
        const Z = (zf * FINE_PX * DPR) / ceF.err[k];
        const v = { cx: mx, cy: my, zoom: Z };
        p.rOn.draw(v, DPR);
        if (p.rOn.lastFine.curves < 2) continue;
        lim.oneViews++;
        p.rOff.draw(v, DPR); read(A);
        fineLimits.curves = 1;
        p.rOn.draw({ ...v, cx: v.cx + 1e-7 / Z }, DPR); read(C);
        const left = p.rOn.lastFine.left;
        fineLimits.curves = 128;
        // 画面に見えている曲線の弦ごとに：切りで弦の真ん中が描かれていれば、上限 1 でも弦の真ん中か曲線の上の点が描かれる
        let checked = 0, kept = 0;
        const x0 = v.cx - W / 2 / Z, x1 = v.cx + W / 2 / Z, y0 = v.cy - H / 2 / Z, y1 = v.cy + H / 2 / Z;
        for (let kk = 0; kk < ceF.err.length; kk++) {
          const cn = ceF.count[kk];
          if (!cn) continue;
          const o = kk * CURVE_STRIDE;
          const rx = Math.hypot(cvF[o + 3], cvF[o + 5]), ry = Math.hypot(cvF[o + 4], cvF[o + 6]);
          if (cvF[o + 1] + rx < x0 || cvF[o + 1] - rx > x1 || cvF[o + 2] + ry < y0 || cvF[o + 2] - ry > y1) continue;
          for (let j = 0; j < cn; j++) {
            const [ax, ay] = curvePt(cvF, kk, j / cn), [bx, by] = curvePt(cvF, kk, (j + 1) / cn), [qx, qy] = curvePt(cvF, kk, (j + 0.5) / cn);
            const [sx, sy] = scr(v, (ax + bx) / 2, (ay + by) / 2), [tx, ty] = scr(v, qx, qy);
            if (sx < 3 || sy < 3 || sx > W - 4 || sy > H - 4) continue;
            if (!litAt(A, sx, sy)) continue;
            checked++;
            if (litAt(C, sx, sy) || litAt(C, tx, ty, 2)) kept++;
          }
        }
        lim.chordsChecked += checked; lim.chordsKept += kept;
        if (kept !== checked || left < 1) lim.fails.push({ checked, kept, left });
        break;
      }
    }
    p.done();
  }
  out.hidden = hid;
  out.limit = lim;
  out.mem = { curveTableKB: Math.round((ceF.err.byteLength + ceF.from.byteLength + ceF.count.byteLength) / 1024), gridKB: Math.round(fineGridBytes(full) / 1024) };
  return out;
};

for (const f of files) {
  const key = `${served.size}_${path.basename(f)}`;
  served.set(key, f);
  const label = `図面${served.size}`;
  const r = await page.evaluate(inPage, { key, name: path.basename(f), W, H, DPR, fileBase });
  console.log(`--- ${label}：曲線 ${r.curves} 件`);
  check(`${label}：全部を描いた図面で、途中までと判定した曲線は 0（${r.partialFull}）`, r.partialFull === 0, r.partialFull);
  if (!r.cuts.length && !r.hidden) { console.log('    曲線が無いので確かめない'); continue; }
  for (const c of r.cuts) {
    const t = c.how === 'lines' ? '線分の上限' : '量の予算';
    check(`${label} ${t}で打ち切り：曲線の途中で切れた（弦 ${c.kept}/${c.full} 本、一部未表示 ${c.cut ? 'あり' : 'なし'}）`, c.same && c.cut && c.kept > 0 && c.kept < c.full, c);
    check(`${label} ${t}：途中までと判定したのは、打ち切った曲線だけ（${JSON.stringify(c.partial)}）`, c.partial.length === 1 && c.partial[0] === 'target', c.partial);
    for (const m of c.modes) {
      if (m.skip) { console.log(`    ${m.mode}：K を使えない図面（確かめない）`); continue; }
      check(`${label} ${t} ${m.mode}：見えていない所は、とても大きく拡大しても描かれない（${m.hiddenLitOn}/${m.hiddenViews} 画面で描かれた）`, m.hiddenViews > 0 && m.hiddenLitOn === 0, m);
      check(`${label} ${t} ${m.mode}：描いてある弦は入り・切りとも同じに描かれる（${m.keptSame}/${m.keptViews}、弦の真ん中が描かれた ${m.keptLit}）`, m.keptViews > 0 && m.keptSame === m.keptViews && m.keptLit === m.keptViews, m);
    }
    check(`${label} ${t}：見えていない所に新しく吸い付かない（${c.snaps} か所。広げる前と違ったのは ${c.snapDiff} か所で、どれも描いてある別の曲線の上：${c.snapShown}）`, c.snaps > 0 && c.snapBad === 0, c.snapDiffs);
  }
  const h = r.hidden;
  check(`${label}：隠したレイヤの曲線は、細かく描き直しても描かれない（${h.layerHidden}/${h.cases}、表示時に曲線の上が描かれた ${h.shown}/${h.cases}）`, h.cases > 0 && h.layerHidden === h.cases && h.shown === h.cases, h);
  check(`${label}：隠した色の曲線は、細かく描き直しても描かれない（${h.colorHidden}/${h.cases}）`, h.cases > 0 && h.colorHidden === h.cases, h);
  const l = r.limit;
  check(`${label}：上限 0 では切りと同じ絵（弦のまま、${l.zeroSame}/${l.views}）`, l.views > 0 && l.zeroSame === l.views, l);
  check(`${label}：細かい線分の数の上限に当たった曲線は、弦のまま描かれ消えない（${l.pieceKept}/${l.pieceViews}）`, l.pieceViews > 0 && l.pieceKept === l.pieceViews, l);
  if (l.oneViews) check(`${label}：曲線の数の上限 1 でも、直さなかった曲線は弦のまま描かれ消えない（${l.chordsKept}/${l.chordsChecked} 本、${l.oneViews} 画面）`, l.chordsKept === l.chordsChecked && l.fails.length === 0, l.fails);
  else console.log('    曲線の数の上限 1：細かく直す曲線が 2 件以上ある画面が無い（確かめない）');
  console.log(`    メモリ：曲線の表 ${r.mem.curveTableKB}KB、曲線を升目に入れた表 ${r.mem.gridKB}KB`);
}

check('ページのエラーなし', errors.length === 0, errors.slice(0, 5));
console.log(failures ? `\n${failures} 件 NG` : '\nすべて OK');
await browser.close();
fileSrv.close();
await srv.close?.();
process.exit(failures ? 1 : 0);
