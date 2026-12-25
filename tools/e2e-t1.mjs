// T-1（D-187）：拡大鏡の正確な絵の使い回し（magTile）。描画面が MSAA なし（F-3）のときだけ働く。
// 見ること：
//  1. 速さ：全体表示で計測するときの拡大鏡（ゆっくり・ふつうの指）。今（切）と、取っておく範囲 2 倍・3 倍を比べる
//     （1 こまの平均・95%・最大・33ms 超・100ms 超、最初に描いた／描き直した／写しただけ、に分けて）。メモリ（絵の量）も
//  2. 絵が今と同じ：画素の位置が合う所は 1 画素も違わない（または縁の丸めだけ）。半端な所は、絵が見せている場所（insetShown）で
//     今の描き方で描いた絵と同じ（＝拡大鏡の印・文字をそこに合わせれば、絵と印がずれない）。丸めは 0.5 デバイス画素以内
//     「同じ」は 2 段で確かめる（2026-12-25 に 1 画素ずつ調べて、決まりを直した。docs/checks-known.md）：
//     ア. 取っておいた絵と同じ広さ・同じ場所を今の描き方で描いた絵とは、1 画素も違わない（色の差 0）
//     イ. 拡大鏡の広さだけを今の描き方で描いた絵とは、違う画素 0.5% 未満。色の差が 16 を超える画素は、線の端がちょうど
//         画素の中心に来る所だけ（描く広さが変わると、GPU が頂点を置く位置の丸め〈画素の 1/16〉が変わり、端の 1 画素に線が
//         入るか入らないかが替わる。取っておいた絵を使わなくても、広さを変えるだけで起きる）。それ以外の所で 16 を超えたら NG
//  3. 極端な拡大（画面の幅が図面で約 0.1mm、円の細かい描き直し入り）でも同じ
//  4. 図面の状態が変わったら（線色・背景・レイヤ・画面の大きさ・倍率）古い絵を使わない
//  5. MSAA ありの描画面では使わない。絵を作れないときは今の描き方に戻る。描画面が取り上げられて戻っても使える
//   node tools/e2e-t1.mjs [図面.jww]...（引数なしなら samples/d-jitsumu2.jww）。T1_LIGHT=1 で画面全体を描かず拡大鏡だけ・こま数を減らす（100MB 級用）
import { chromium, devices } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import { startServer } from './serve.mjs';
import { samplesDir } from './samples.mjs';

const files = process.argv.slice(2).length ? process.argv.slice(2) : [path.join(samplesDir, 'd-jitsumu2.jww')];
const W = 540, H = 810, DPR = 1.5;

const srv = await startServer({ port: Number(process.env.T1_PORT ?? 5371), host: false, quiet: true });
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--js-flags=--max-old-space-size=8192'] });
const context = await browser.newContext({ ...devices['iPhone 14 Pro'], hasTouch: true });
const page = await context.newPage();
const errors = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
page.on('crash', () => console.log('NG  ページが落ちた（メモリ不足の疑い）'));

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

const inPage = async ({ key, W, H, DPR, fileBase, light }) => {
  const { loadDrawing } = await import('/src/formats/load.ts');
  const { lineTable, buildLimits } = await import('/src/render/builder.ts');
  const { Renderer, drawTune, lineWidthAt } = await import('/src/render/renderer.ts');
  const { segsOf } = await import('/src/render/segs.ts');
  const { SnapIndex, snapTable } = await import('/src/measure/snap.ts');
  const { buildPalette, BACKGROUND_RGB, DEFAULT_DISPLAY } = await import('/src/render/theme.ts');
  localStorage.setItem('jww-viewer:dev-stage5', JSON.stringify({ kDraw: true, mDraw: true, noMsaa: true }));
  let buf = await (await fetch(`${fileBase}${encodeURIComponent(key)}`)).arrayBuffer();
  lineTable.lazy = true; buildLimits.kPlan = true; buildLimits.kMaxRows = 16384;
  const scene = (await loadDrawing(buf, key)).scene;
  buf = null;
  snapTable.levels = true; snapTable.curves = true;
  const index = new SnapIndex(scene);
  const mk = () => {
    const canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    const r = new Renderer(canvas);
    const gl = r.context;
    r.setBackground(BACKGROUND_RGB.dark);
    r.setPalette(buildPalette(scene.colors, scene.colorGroup, new Set(), DEFAULT_DISPLAY));
    r.setLayerVisibility(new Uint8Array(256).fill(1));
    r.setScene(scene);
    r.setCullIndex(index, scene);
    return { canvas, r, gl };
  };
  const A = mk();
  const { r, gl } = A;
  const one = new Uint8Array(4);
  const sync = () => gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, one);
  const out = { method: r.lineMethod.method, msaa: r.msaaActual };
  const swOn = { kCull: true, motionImage: true, magFinish: true, magTile: true, fineCurve: true };
  const swOff = { ...swOn, magTile: false };
  r.swOverride = swOn;
  const b = scene.fitBounds ?? scene.bounds;
  const fit = Math.min(W / (b.maxX - b.minX || 1), H / (b.maxY - b.minY || 1)) * 0.94;
  const S = Math.round(234 * DPR * 0.6), ix = W - S - 10, iy = H - S - 10, MAG = 3.5;
  const v0 = { cx: (b.minX + b.maxX) / 2, cy: (b.minY + b.maxY) / 2, zoom: fit };
  const read = (rr = r) => { const g = rr.context; const px = new Uint8Array(S * S * 4); g.readPixels(ix, iy, S, S, g.RGBA, g.UNSIGNED_BYTE, px); return px; };
  const diff = (a, c) => { let d = 0, mx = 0; for (let i = 0; i < a.length; i += 4) { const m = Math.max(Math.abs(a[i] - c[i]), Math.abs(a[i + 1] - c[i + 1]), Math.abs(a[i + 2] - c[i + 2])); if (m) { d++; mx = Math.max(mx, m); } } return { px: d, pct: (100 * d) / (a.length / 4), max: mx }; };
  // 今の描き方で、view の拡大鏡を描いた絵
  const direct = (view) => { r.swOverride = swOff; r.drawInset(view, ix, iy, S, S, DPR); sync(); const p = read(); r.swOverride = swOn; return p; };
  const tileFails = [];
  const tiled = (view) => { r.swOverride = swOn; r.drawInset(view, ix, iy, S, S, DPR); sync(); if (!r.insetShown) tileFails.push({ why: r.magTStats.skipWhy, how: r.lastInset?.how, extra: r.extraBytes }); return { px: read(), shown: r.insetShown, tile: r.lastInset.tile, from: r.insetShown ? { ...r.magT.view, tw: r.magT.tw, th: r.magT.th } : null }; };
  // 色の差が 16 を超えた画素 i（view の拡大鏡の中）に、端がほぼ画素の中心に来る線があるか。線の向きに測って、端の余白（太さの半分＋0.5）の
  // 切れ目と画素の中心の距離が、頂点の丸め 1 つ分（1/16 画素、斜めの分の余裕を入れて 1/8）以内なら「端」
  const seg = segsOf(scene), ns = seg.count, sp = new Float32Array(ns * 4);
  seg.fill(0, ns, { pos: sp });
  const atEnd = (view, i) => {
    const wx = view.cx + ((i % S) + 0.5 - S / 2) / view.zoom, wy = view.cy + (Math.floor(i / S) + 0.5 - S / 2) / view.zoom;
    const half = (lineWidthAt(view.zoom, DPR) * 1.6 * DPR) / 2 + 0.5, pad = (half * 1.5 + 0.2) / view.zoom; // 斜めの線の角は、太さの半分の √2 倍まで出る
    for (let k = 0; k < ns * 4; k += 4) {
      const x1 = sp[k], y1 = sp[k + 1], x2 = sp[k + 2], y2 = sp[k + 3];
      if (Math.min(x1, x2) - pad > wx || Math.max(x1, x2) + pad < wx || Math.min(y1, y2) - pad > wy || Math.max(y1, y2) + pad < wy) continue;
      const len = Math.hypot(x2 - x1, y2 - y1), dx = len ? (x2 - x1) / len : 1, dy = len ? (y2 - y1) / len : 0;
      const t = ((wx - x1) * dx + (wy - y1) * dy) * view.zoom, side = Math.abs((wy - y1) * dx - (wx - x1) * dy) * view.zoom;
      if (side < half && Math.abs(Math.max(-t, t - len * view.zoom) - half) <= 1 / 8) return true;
    }
    return false;
  };
  // 写した絵 t と、今の描き方の絵の比べ。view は t が見せている場所
  const same = (t, view) => {
    const c = direct(view), d = diff(t.px, c);
    let far = 0, ends = 0;
    for (let i = 0; i < c.length; i += 4) {
      if (Math.max(Math.abs(t.px[i] - c[i]), Math.abs(t.px[i + 1] - c[i + 1]), Math.abs(t.px[i + 2] - c[i + 2])) <= 16) continue;
      // 本当に絵が違うときは画素が多いので、20 個見つけたらあとは調べない（どのみち NG）
      if (far < 20 && atEnd(view, i / 4)) ends++; else far++;
    }
    // 取っておいた絵と同じ広さ・同じ場所を、今の描き方で
    let own = -1;
    if (t.from) {
      const { tw, th, ...tv } = t.from;
      const ox = Math.round((view.cx - tv.cx) * tv.zoom + (tw - S) / 2), oy = Math.round((view.cy - tv.cy) * tv.zoom + (th - S) / 2);
      r.swOverride = swOff; r.drawInset(tv, 0, 0, tw, th, DPR); sync();
      const p = new Uint8Array(S * S * 4); gl.readPixels(ox, oy, S, S, gl.RGBA, gl.UNSIGNED_BYTE, p);
      r.swOverride = swOn;
      own = diff(t.px, p).px;
    }
    return { ...d, own, ends, far };
  };
  const path = (zoom, step, n, snap, from = v0) => {
    const pts = []; const iz = zoom;
    let x = from.cx - (W * 0.1) / fit, y = from.cy;
    for (let k = 0; k < n; k++) {
      x += (step * DPR) / fit * Math.cos(k / 9); y += (step * DPR) / fit * Math.sin(k / 7) * 0.6;
      pts.push(snap ? { cx: Math.round(x * iz) / iz, cy: Math.round(y * iz) / iz, zoom } : { cx: x, cy: y, zoom });
    }
    return pts;
  };
  const st = (a) => { if (!a.length) return { n: 0, avg: 0, p95: 0, max: 0, o33: 0, o100: 0 }; const s = a.slice().sort((x, y) => x - y); return { n: a.length, avg: a.reduce((x, y) => x + y, 0) / a.length, p95: s[Math.min(s.length - 1, Math.ceil(s.length * 0.95) - 1)], max: s[s.length - 1], o33: a.filter((x) => x > 33).length, o100: a.filter((x) => x > 100).length }; };
  // 1. 速さ
  const N = light ? 16 : 40;
  out.speed = [];
  for (const [label, step] of [['ゆっくり', 2], ['ふつう', 6]]) {
    const pts = path(fit * MAG, step, N, true);
    const row = { label };
    for (const k of [0, 2, 3]) {
      r.swOverride = k ? swOn : swOff;
      drawTune.magTileK = k || 2;
      r.dropMagTile();
      r.resetMagStats?.();
      r.motion = false;
      if (!light) { r.draw(v0, DPR); sync(); }
      const all = [], parts = { first: [], rebuild: [], reuse: [], none: [] };
      for (const p of pts) {
        const t0 = performance.now();
        if (!light) r.draw(v0, DPR);
        r.drawInset(p, ix, iy, S, S, DPR);
        sync();
        const dt = performance.now() - t0;
        all.push(dt);
        if (k) parts[r.lastInset.tile ?? 'none'].push(dt);
      }
      row[k ? `t${k}` : 'off'] = { all: st(all), first: st(parts.first), rebuild: st(parts.rebuild), reuse: st(parts.reuse), none: parts.none.length, why: r.magTStats?.skipWhy ?? null, how: r.lastInset?.how, bytes: r.magTileBytes };
    }
    out.speed.push(row);
  }
  drawTune.magTileK = 2;
  r.swOverride = swOn;
  // 2. 絵が同じ（合う所・半端な所）
  r.dropMagTile();
  const eq = { snapMax: 0, snapPct: 0, halfPct: 0, halfMax: 0, round: 0, n: 0, own: 0, ends: 0, snapFar: 0, halfFar: 0 };
  for (const snap of [true, false]) {
    const pts = path(fit * MAG, 4, light ? 6 : 14, snap);
    for (const p of pts) {
      const t = tiled(p);
      if (!t.shown) continue;
      if (snap) {
        const d = same(t, p);
        eq.snapPct = Math.max(eq.snapPct, d.pct); eq.snapMax = Math.max(eq.snapMax, d.max); eq.snapFar += d.far;
        eq.own = Math.max(eq.own, Math.abs(d.own)); eq.ends += d.ends;
      } else {
        const sh = t.shown;
        eq.round = Math.max(eq.round, Math.abs(sh.cx - p.cx) * p.zoom, Math.abs(sh.cy - p.cy) * p.zoom);
        const d = same(t, { cx: sh.cx, cy: sh.cy, zoom: p.zoom });
        eq.halfPct = Math.max(eq.halfPct, d.pct); eq.halfMax = Math.max(eq.halfMax, d.max); eq.halfFar += d.far;
        eq.own = Math.max(eq.own, Math.abs(d.own)); eq.ends += d.ends;
      }
      eq.n++;
    }
  }
  out.eq = eq;
  // 3. 極端な拡大：いちばん大きい円の円周の上、画面の幅が図面で約 0.1 の倍率
  const cv = scene.curves;
  let best = -1, R0 = 0;
  for (let i = 0; cv && i < cv.length; i += 9) { const R = Math.hypot(cv[i + 3], cv[i + 4]); if (R > R0) { R0 = R; best = i; } }
  out.extreme = null;
  if (best >= 0) {
    const z = W / 0.1;
    const c0 = { cx: cv[best + 1] + cv[best + 3], cy: cv[best + 2] + cv[best + 4], zoom: z };
    r.dropMagTile();
    let worst = 0, worstMax = 0;
    for (let k = 0; k < 6; k++) {
      const p = { cx: Math.round((c0.cx + (k * 3) / z) * z) / z, cy: Math.round(c0.cy * z) / z, zoom: z };
      const t = tiled(p);
      const d = diff(t.px, direct(p));
      worst = Math.max(worst, d.pct); worstMax = Math.max(worstMax, d.max);
    }
    let ink = 0; const p0 = direct({ ...c0, cx: Math.round(c0.cx * z) / z, cy: Math.round(c0.cy * z) / z }); for (let i = 0; i < p0.length; i += 4) if (p0[i] + p0[i + 1] + p0[i + 2] > 120) ink++;
    out.extreme = { pct: worst, max: worstMax, ink, fine: r.lastFine?.curves ?? null };
  }
  // 4. 状態が変わったら描き直す
  const vA = { ...path(fit * MAG, 2, 1, true)[0] };
  const inv = {};
  const after = (label, change) => {
    r.dropMagTile();
    tiled(vA); tiled(vA);
    change();
    const t = tiled(vA);
    const d = same(t, vA);
    inv[label] = { tile: t.tile, pct: d.pct, max: d.max, own: d.own, ends: d.ends, far: d.far };
  };
  after('線色', () => r.setPalette(buildPalette(scene.colors, scene.colorGroup, new Set([1]), DEFAULT_DISPLAY)));
  after('背景', () => { r.setBackground(BACKGROUND_RGB.light); r.setPalette(buildPalette(scene.colors, scene.colorGroup, new Set(), { ...DEFAULT_DISPLAY, background: 'light' })); });
  // 隠すレイヤは、線がいちばん多いもの（線の無いレイヤを隠しても絵が変わらず、古い絵を使ったかどうかが絵で分からないため）
  const lay = new Uint8Array(ns), cnt = new Uint32Array(256);
  seg.fill(0, ns, { layer: lay });
  for (const l of lay) cnt[l]++;
  after('レイヤ', () => { const v = new Uint8Array(256).fill(1); v[cnt.indexOf(Math.max(...cnt))] = 0; r.setLayerVisibility(v); });
  after('画面の大きさ', () => { r.resize(W / DPR, (H - 2) / DPR, DPR); r.resize(W / DPR, H / DPR, DPR); });
  after('倍率', () => { vA.zoom *= 1.01; });
  out.inv = inv;
  r.setBackground(BACKGROUND_RGB.dark);
  r.setPalette(buildPalette(scene.colors, scene.colorGroup, new Set(), DEFAULT_DISPLAY));
  r.setLayerVisibility(new Uint8Array(256).fill(1));
  // 5a. 作れないとき：texStorage2D を効かなくして、描画面が不完全なら今の描き方
  r.dropMagTile();
  const keepTS = gl.texStorage2D;
  gl.texStorage2D = function () { /* 作れない */ };
  const tf = tiled(vA);
  gl.texStorage2D = keepTS;
  const dF = diff(tf.px, direct(vA));
  out.fail = { tile: tf.tile ?? null, shown: tf.shown, fails: r.magTStats.fails, why: r.magTStats.skipWhy, pct: dF.pct };
  // 5b. 描画面を取り上げられて戻る
  const lose = gl.getExtension('WEBGL_lose_context');
  out.lost = null;
  if (lose) {
    tiled(vA);
    lose.loseContext();
    await new Promise((res) => setTimeout(res, 50));
    lose.restoreContext();
    for (let i = 0; i < 100 && r.isLost; i++) await new Promise((res) => setTimeout(res, 20));
    r.setCullIndex(index, scene);
    const t = tiled(vA);
    const d1 = direct(vA);
    const d = diff(t.px, d1);
    const t2 = tiled(vA);
    out.lost = { restored: !r.isLost, tile: t.tile, pct: d.pct, max: d.max, again: diff(t2.px, direct(vA)).pct, dd: diff(d1, direct(vA)).pct, tile2: t2.tile };
  }
  // 量
  out.bytes = r.extraBytes;
  // 5c. MSAA ありの描画面では使わない
  localStorage.setItem('jww-viewer:dev-stage5', JSON.stringify({ kDraw: true, mDraw: true, noMsaa: false }));
  const M = mk();
  M.r.swOverride = swOn;
  M.r.drawInset(vA, ix, iy, S, S, DPR);
  out.msaaOn = { actual: M.r.msaaActual, tile: M.r.lastInset.tile ?? null, skipped: M.r.magTStats.skipped, why: M.r.magTStats.skipWhy };
  M.r.clearScene();
  r.clearScene();
  out.tileFails = { n: tileFails.length, first: tileFails[0] ?? null };
  return out;
};

for (const f of files) {
  const key = path.basename(f);
  served.set(key, f);
  const t0 = Date.now();
  const o = await page.evaluate(inPage, { key, W, H, DPR, fileBase, light: !!process.env.T1_LIGHT });
  const S = Math.round(234 * DPR * 0.6);
  console.log(`--- ${key.replace(/^.*?_/, '…_')}（${Math.round((Date.now() - t0) / 1000)} 秒、描き方 ${o.method}、MSAA ${o.msaa ? 'あり' : 'なし'}、全体表示・拡大鏡 ${S}×${S}・3.5 倍）`);
  const fs1 = (x) => (x.n ? `${x.n} こま 平均 ${x.avg.toFixed(0)}・95% ${x.p95.toFixed(0)}・最大 ${x.max.toFixed(0)}ms・33超 ${x.o33}・100超 ${x.o100}` : 'なし');
  if (o.tileFails.n) console.log(`    T-1 を使えなかったこま ${o.tileFails.n}（最初：${JSON.stringify(o.tileFails.first)}）`);
  for (const row of o.speed) {
    console.log(`    ${row.label}：今 ${fs1(row.off.all)}`);
    for (const k of [2, 3]) {
      const x = row[`t${k}`];
      console.log(`      ${k} 倍の範囲（${(x.bytes / 1e6).toFixed(2)}MB、iPhone の拡大鏡なら ${(((702 + 2 * Math.round(((k - 1) * 702) / 2)) ** 2 * 4) / 1e6).toFixed(1)}MB）：${fs1(x.all)}`);
      console.log(`        最初 ${fs1(x.first)}／描き直し ${fs1(x.rebuild)}／写しただけ ${fs1(x.reuse)}${x.none ? `／使えなかった ${x.none} こま（${x.why}、${x.how}）` : ''}`);
    }
    check(`${row.label}：2 倍・3 倍とも今より平均が軽い`, row.t2.all.avg < row.off.all.avg && row.t3.all.avg < row.off.all.avg, { off: row.off.all.avg, t2: row.t2.all.avg, t3: row.t3.all.avg });
  }
  const e = o.eq;
  for (const [lab, x] of Object.entries(o.inv)) console.log(`    ${lab}を変えた：${x.tile}・違う画素 ${x.pct.toFixed(3)}%（色の差 ${x.max}、16 超は線の端 ${x.ends}・ほか ${x.far}）、同じ広さで描いた絵と違う画素 ${x.own}`);
  if (o.lost) console.log(`    取り上げられて戻った：${o.lost.tile}→${o.lost.tile2}・違う画素 ${o.lost.pct.toFixed(3)}%（色の差 ${o.lost.max}）`);
  console.log(`    絵：合う所 違う画素 最大 ${e.snapPct.toFixed(3)}%（色の差 ${e.snapMax}）／半端な所 丸め最大 ${e.round.toFixed(3)} 画素・見せている場所で描いた絵と 違う画素 最大 ${e.halfPct.toFixed(3)}%（色の差 ${e.halfMax}）／16 を超えた画素 線の端 ${e.ends}・ほか ${e.snapFar + e.halfFar}／同じ広さで描いた絵と違う画素 ${e.own}（${e.n} こま）`);
  check('写した絵は、同じ広さ・同じ場所を今の描き方で描いた絵と 1 画素も違わない（合う所・半端な所の全部のこま）', e.n > 0 && e.own === 0, e);
  // 拡大鏡の広さだけを描いた絵とは、違う画素 0.5% 未満で、色の差が 16 を超えるのは線の端がちょうど画素の中心に来る所だけ
  check('合う所：今の描き方の絵とほぼ同じ（違う画素 0.5% 未満・色の差 16 超は線の端だけ）', e.snapPct < 0.5 && e.snapFar === 0, e);
  check('半端な所：丸めは 0.5 デバイス画素以内', e.round <= 0.5 + 1e-6, e.round);
  check('半端な所：絵は「見せている場所」で今の描き方で描いた絵とほぼ同じ（印をそこに合わせればずれない）', e.halfPct < 0.5 && e.halfFar === 0, e);
  if (o.extreme) {
    console.log(`    極端な拡大（画面の幅 約 0.1）：違う画素 最大 ${o.extreme.pct.toFixed(3)}%（色の差 ${o.extreme.max}）・線の画素 ${o.extreme.ink}`);
    check('極端な拡大（円の細かい描き直し入り）でも今の描き方と同じ', o.extreme.pct < 0.5 && o.extreme.max <= 16 && o.extreme.ink > 0, o.extreme);
  }
  for (const [lab, x] of Object.entries(o.inv)) check(`${lab}が変わったら古い絵を使わず描き直す（今の描き方と同じ絵）`, x.tile !== 'reuse' && x.own === 0 && x.pct < 0.5 && x.far === 0, x);
  check('絵を作れないときは今の描き方に戻る（同じ絵、写しの場所も使わない）', o.fail.tile === null && o.fail.shown === null && o.fail.fails > 0 && o.fail.pct === 0, o.fail);
  if (o.lost) check('描画面を取り上げられて戻っても、使い回しで今と同じ絵', o.lost.restored && o.lost.pct < 0.5 && o.lost.max <= 16 && o.lost.tile2 === 'reuse', o.lost);
  check('MSAA ありの描画面では使わない', o.msaaOn.tile === null && o.msaaOn.skipped > 0, o.msaaOn);
  const bt = o.bytes;
  console.log(`    量（数えた量）：表 ${(bt.cull / 1e6).toFixed(1)}MB（最大 ${(bt.cullPeak / 1e6).toFixed(1)}）・B-2 ${(bt.motion / 1e6).toFixed(1)}・T-1 ${(bt.tile / 1e6).toFixed(2)}・予算の残り ${(bt.budget / 1e6).toFixed(1)}MB・先に取る量 ${(bt.reserved / 1e6).toFixed(1)}MB`);
  check('T-1 の絵は予算の中', bt.tile + bt.motion + bt.cullPeak <= bt.budget, bt);
  served.delete(key);
}

check('ページのエラーなし', errors.length === 0, errors.slice(0, 5));
console.log(failures ? `\n${failures} 件 NG` : '\nすべて OK');
await browser.close();
fileSrv.close();
await srv.close();
process.exit(failures ? 1 : 0);
