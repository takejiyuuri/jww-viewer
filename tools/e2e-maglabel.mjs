// 拡大鏡の中の吸着先の名前（I-065、D-162）の画面での確かめ。
//   node tools/e2e-maglabel.mjs [画面の写しを置くフォルダ]
// 合成した図面（円・交わる 2 本の線）で、端点・中点・交点・中心・線上・円周点を長押しし、縦・横の画面と白・黒の背景で次を確かめる：
//   - 拡大鏡の枠の中（入らないときは枠のすぐ外）に、吸着先と同じ名前が出る
//   - その名前は、拡大鏡の中心（指の位置）の十字と、拡大鏡の中の吸着先の印に重ならない。画面からはみ出さない
//   - 吸着点の上の今までの名前も出ている
//   - 吸着先（種類と位置）は名前を出さない版と同じ（表示だけの変更）
import { chromium, devices } from 'playwright';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from './serve.mjs';
import { makeJww } from './jww-synth.mjs';

const outDir = process.argv[2] ?? null;
if (outDir) fs.mkdirSync(outDir, { recursive: true });
const srv = await startServer({ port: 5333, host: false, quiet: true });

const file = path.join(os.tmpdir(), 'maglabel.jww');
fs.writeFileSync(file, makeJww({
  scale: 1,
  entities: [
    { arc: [0, 0, 40, 0, Math.PI * 2, true] },
    { line: [-60, -60, 60, -60] },
    { line: [30, -80, 30, -20] },
  ],
}));

/** [名前, 狙う所（図面 mm）, 指のずらし（mm）, 期待する種類, 期待する名前] */
const targets = [
  ['端点', [-60, -60], [0.8, 0.5], 'endpoint', '端点'],
  ['中点', [0, -60], [0.6, 0.6], 'midpoint', '中点'],
  ['交点', [30, -60], [0.6, 0.6], 'intersection', '交点'],
  ['中心', [0, 0], [0.7, 0.5], 'center', '中心・点'],
  ['線上', [-30, -60], [0.0, 0.8], 'online', '線上'],
  ['円周点', [40, 0], [1.2, 0.3], 'quadrant', '円周 0°'],
];

const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const results = [];
const check = (name, ok, info) => results.push({ name, ok, ...(info === undefined ? {} : { info }) });
const errors = [];

const phone = devices['iPhone 14 Pro'];
const layouts = [
  ['縦', { ...phone, hasTouch: true }, 3.0],
  ['横', { ...phone, viewport: { width: phone.viewport.height, height: phone.viewport.width }, hasTouch: true }, 1.8],
];

for (const [lname, opts, pxPerMm] of layouts) {
  const context = await browser.newContext(opts);
  const page = await context.newPage();
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(srv.url, { waitUntil: 'networkidle' });
  await page.setInputFiles('#file', file);
  await page.waitForFunction(() => document.getElementById('title')?.textContent?.endsWith('.jww'), null, { timeout: 60000 });
  await page.waitForTimeout(500);
  await page.evaluate(() => { const a = window.__jww; if (a.ortho) document.getElementById('btn-ortho')?.click(); });

  const base = { pointerId: 9, pointerType: 'touch', isPrimary: true, bubbles: true };
  const ev = (type, p) => page.evaluate(([t, x, y, b]) => document.getElementById('stage').dispatchEvent(new PointerEvent(t, { ...b, clientX: x, clientY: y })), [type, p.x, p.y, base]);

  for (const bg of ['light', 'dark']) {
    await page.evaluate(([b, ppm]) => {
      const a = window.__jww;
      a.points = [];
      a.setDisplay({ ...a.display, background: b });
      a.view.cx = 0;
      a.view.cy = -25;
      a.view.zoom = ppm * a.dpr;
      a.requestDraw(true);
    }, [bg, pxPerMm]);
    await page.waitForTimeout(300);

    for (const [tname, [wx, wy], [ox, oy], kind, label] of targets) {
      const tag = `${lname}・${bg === 'light' ? '白' : '黒'}・${tname}`;
      const s = await page.evaluate(([x, y]) => {
        const a = window.__jww;
        return { x: ((x - a.view.cx) * a.view.zoom) / a.dpr + a.cssW / 2, y: a.cssH / 2 - ((y - a.view.cy) * a.view.zoom) / a.dpr };
      }, [wx + ox, wy + oy]);
      await ev('pointerdown', s);
      await page.waitForTimeout(450);
      await ev('pointermove', { x: s.x, y: s.y + 0.5 });
      await page.waitForTimeout(200);
      const st = await page.evaluate(() => {
        const a = window.__jww;
        const ov = a.overlay;
        const p = a.preview;
        const m = a.magnifier;
        const c = document.getElementById('overlay');
        const k = c.width / c.clientWidth;
        return {
          k, cw: c.width, ch: c.height,
          preview: p && { kind: p.kind, x: p.x, y: p.y },
          mag: m && { ...m },
          box: ov.magnifierLabelBox && { ...ov.magnifierLabelBox },
          view: { cx: a.view.cx, cy: a.view.cy, zoom: a.view.zoom, dpr: a.dpr, w: a.cssW, h: a.cssH },
        };
      });
      const ok = st.preview?.kind === kind && st.box?.text === label;
      check(`${tag}：吸着先は「${label}」、拡大鏡にも同じ名前`, ok, { preview: st.preview, box: st.box });
      if (st.box && st.mag) {
        const k = st.k;
        const b = st.box;
        const cx = (st.mag.x + st.mag.size / 2) * k;
        const cy = (st.mag.y + st.mag.size / 2) * k;
        const hit = (x0, y0, half) => b.x < x0 + half && b.x + b.w > x0 - half && b.y < y0 + half && b.y + b.h > y0 - half;
        check(`${tag}：名前が拡大鏡の中心（指の位置）の十字に重ならない`, !hit(cx, cy, 10 * k), { b, cx, cy });
        // 拡大鏡の中の吸着先の印（拡大鏡の倍率で指からずれた所）
        const mag = st.view.zoom * 3.5;
        const cw = await page.evaluate(() => { const a = window.__jww; return a.cursor ? a.toWorld(a.cursor.x, a.cursor.y) : null; });
        if (cw) {
          const mx = cx + ((st.preview.x - cw.x) * mag * k) / st.view.dpr;
          const my = cy - ((st.preview.y - cw.y) * mag * k) / st.view.dpr;
          check(`${tag}：名前が拡大鏡の中の吸着先の印に重ならない`, !hit(mx, my, 13 * k), { b, mx, my });
        }
        check(`${tag}：名前が画面の中に収まる`, b.x >= 0 && b.y >= 0 && b.x + b.w <= st.cw && b.y + b.h <= st.ch, b);
        // 名前の地と文字が描かれている（重ねの層の不透明な画素）
        const inkedN = await page.evaluate(([x, y, w, h]) => {
          const d = document.getElementById('overlay').getContext('2d').getImageData(Math.round(x), Math.round(y), Math.max(1, Math.round(w)), Math.max(1, Math.round(h))).data;
          let n = 0;
          for (let i = 3; i < d.length; i += 4) if (d[i] > 100) n++;
          return n / (d.length / 4);
        }, [b.x, b.y, b.w, b.h]);
        check(`${tag}：名前が描かれている`, inkedN > 0.5, inkedN);
        // 今までの名前（吸着点の 26px 上）も残っている
        const pp = await page.evaluate(([x, y]) => {
          const a = window.__jww;
          return { x: ((x - a.view.cx) * a.view.zoom) / a.dpr + a.cssW / 2, y: a.cssH / 2 - ((y - a.view.cy) * a.view.zoom) / a.dpr };
        }, [st.preview.x, st.preview.y]);
        const oldN = await page.evaluate(([x, y, kk]) => {
          const d = document.getElementById('overlay').getContext('2d').getImageData(Math.round((x - 8) * kk), Math.round((y - 26 - 4) * kk), Math.round(16 * kk), Math.round(8 * kk)).data;
          let n = 0;
          for (let i = 3; i < d.length; i += 4) if (d[i] > 100) n++;
          return n;
        }, [pp.x, pp.y, k]);
        check(`${tag}：吸着点の上の今までの名前も出ている`, oldN > 0, oldN);
      }
      if (outDir && (tname === '円周点' || tname === '交点')) await page.screenshot({ path: path.join(outDir, `maglabel_${lname}_${bg}_${tname}.png`) });
      await ev('pointercancel', s);
      await page.evaluate(() => { const a = window.__jww; a.points = []; a.updateReadout?.(); a.requestDraw(true); });
      await page.waitForTimeout(150);
    }
  }

  // 画面の上端の近く（拡大鏡が指の下に出る）と、横画面の端（拡大鏡が小さくなる）でも、中心と名前が重ならない
  for (const [where, fx, fy] of [['上端の近く', 0.5, 0.12], ['左端の近く', 0.04, 0.5], ['右端の近く', 0.96, 0.5]]) {
    const st = await page.evaluate(([fx2, fy2]) => {
      const a = window.__jww;
      const x = a.cssW * fx2, y = a.cssH * fy2;
      const w = a.toWorld(x, y);
      // 指の下に線を引いた図面はないので、指の位置へ図面をずらして中心（円の中心）に吸い付かせる
      a.view.cx -= w.x - 0;
      a.view.cy -= w.y - 0;
      a.requestDraw(true);
      return { x, y };
    }, [fx, fy]);
    const s = { x: st.x + 1, y: st.y + 1 };
    await ev('pointerdown', s);
    await page.waitForTimeout(450);
    await ev('pointermove', { x: s.x, y: s.y + 0.5 });
    await page.waitForTimeout(200);
    const r = await page.evaluate(() => {
      const a = window.__jww;
      const c = document.getElementById('overlay');
      return { k: c.width / c.clientWidth, cw: c.width, ch: c.height, kind: a.preview?.kind, mag: a.magnifier && { ...a.magnifier }, box: a.overlay.magnifierLabelBox && { ...a.overlay.magnifierLabelBox } };
    });
    const tag = `${lname}・${where}`;
    if (r.box && r.mag) {
      const cx = (r.mag.x + r.mag.size / 2) * r.k;
      const cy = (r.mag.y + r.mag.size / 2) * r.k;
      const b = r.box;
      const hit = b.x < cx + 10 * r.k && b.x + b.w > cx - 10 * r.k && b.y < cy + 10 * r.k && b.y + b.h > cy - 10 * r.k;
      check(`${tag}：名前が出て、拡大鏡の中心に重ならず、画面に収まる（拡大鏡 ${r.mag.size}px、${b.inside ? '枠の中' : '枠の外'}）`,
        r.kind === 'center' && !hit && b.x >= 0 && b.y >= 0 && b.x + b.w <= r.cw && b.y + b.h <= r.ch, r);
    } else {
      check(`${tag}：名前が出る`, false, r);
    }
    if (outDir) await page.screenshot({ path: path.join(outDir, `maglabel_${lname}_${where}.png`) });
    await ev('pointercancel', s);
    await page.waitForTimeout(150);
  }
  await context.close();
}

check('画面のエラーなし', errors.length === 0, errors);
await browser.close();
await srv.close();
for (const r of results) console.log(`${r.ok ? 'OK' : 'NG'}: ${r.name}${r.ok || r.info === undefined ? '' : ` ${JSON.stringify(r.info)}`}`);
const ng = results.filter((r) => !r.ok).length;
console.log(ng ? `NG ${ng} 件` : `すべて OK（${results.length} 項目）`);
process.exit(ng ? 1 : 0);
