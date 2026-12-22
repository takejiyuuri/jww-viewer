// 拡大鏡を指の位置に応じて画面の 4 隅に置く（I-066、D-167）の画面での確かめ。
//   node tools/e2e-magcorner.mjs [画面の写しを置くフォルダ]
// iPhone の縦・横、iPad、表示シートを開いた縦の画面で、計測・属性・レイヤ選択・累進の長押しについて次を確かめる：
//   - 拡大鏡は見えている範囲の 4 隅のどれかにある（上のバー・下のパネルとツールバー・横のパネル・開いたシート・画面の端に重ならない）
//   - 拡大鏡は指にかからない（枠から指まで 28px 以上）
//   - 大きさは今までと同じ式（倍率も 3.5 倍のまま）
//   - 吸着先の名前は拡大鏡と一緒に動く（拡大鏡の枠の中）
//   - 指を動かしても、今の隅の拡大鏡に近づかない限り隅は変わらない。近づいたら 1 回だけ変わり、戻しても行ったり来たりしない
//   - 長押しをやり直しても、前の隅が使えればそのまま
//   - 吸着先は指の位置だけで決まる（拡大鏡の置き場所で変わらない）
import { chromium, devices } from 'playwright';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from './serve.mjs';
import { makeJww } from './jww-synth.mjs';

const outDir = process.argv[2] ?? null;
if (outDir) fs.mkdirSync(outDir, { recursive: true });
const srv = await startServer({ port: 5334, host: false, quiet: true });

// 格子の線と円（どこを押しても近くに吸着先がある）
const ents = [];
for (let v = -120; v <= 120; v += 20) {
  ents.push({ line: [-120, v, 120, v] });
  ents.push({ line: [v, -120, v, 120] });
}
ents.push({ arc: [0, 0, 50, 0, Math.PI * 2, true] });
const file = path.join(os.tmpdir(), 'magcorner.jww');
fs.writeFileSync(file, makeJww({ scale: 1, entities: ents }));

const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const results = [];
const check = (name, ok, info) => results.push({ name, ok, ...(info === undefined ? {} : { info }) });
const errors = [];

// アプリは画面いっぱいに出すので、ブラウザの枠を除いた画面の大きさにする（iPhone 15 Pro Max・iPhone 14 Pro・iPad Pro 11）
const max = { ...devices['iPhone 14 Pro Max'], viewport: { width: 430, height: 932 }, hasTouch: true };
const pro = { ...devices['iPhone 14 Pro'], viewport: { width: 393, height: 852 }, hasTouch: true };
const layouts = [
  ['15ProMax縦', max, null],
  ['15ProMax横', { ...max, viewport: { width: 932, height: 430 } }, null],
  ['14Pro縦', pro, null],
  ['14Pro横', { ...pro, viewport: { width: 852, height: 393 } }, null],
  ['iPad縦', { ...devices['iPad Pro 11'], viewport: { width: 834, height: 1194 }, hasTouch: true }, null],
  ['15ProMax縦・表示シート', max, '#btn-display'],
];
const modes = [
  ['計測', '#btn-tool-measure', false],
  ['属性', '#btn-tool-inspect', false],
  ['レイヤ選択', '#btn-tool-inspect', true],
  ['累進', '#btn-tool-ruishin', false],
];

/** 今の画面の状態（拡大鏡・指・見えている範囲・避けるべき部品の四角） */
const state = (page) => page.evaluate(() => {
  const a = window.__jww;
  const c = document.getElementById('overlay');
  const ids = ['topbar', 'toolbar', 'readout', 'inspect-panel', 'ruishin-panel', 'info-panel', 'display-panel', 'layer-panel', 'files-panel', 'records-panel', 'missing-panel', 'readout-missing'];
  const rects = [];
  for (const id of ids) {
    const n = document.getElementById(id);
    if (!n || n.classList.contains('hidden')) continue;
    const cs = getComputedStyle(n);
    if (cs.visibility === 'hidden' || cs.display === 'none') continue;
    const r = n.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) rects.push({ id, x: r.left, y: r.top, w: r.width, h: r.height });
  }
  const ins = a.insets;
  const margin = 12;
  const rightLimit = Math.max(ins.right, a.safeRight);
  const leftEdge = Math.max(ins.left, a.safeLeft) + margin;
  const roomH = a.cssH - ins.top - ins.bottom;
  const roomW = a.cssW - rightLimit - leftEdge - margin;
  const size = Math.round(Math.max(64, Math.min(234, Math.min(a.cssW, a.cssH) * 0.572, roomH, roomW)));
  return {
    holding: a.holding, mag: a.magnifier && { ...a.magnifier }, cur: a.cursor && { ...a.cursor }, corner: a.magCorner, near: a.magNear,
    preview: a.preview && { kind: a.preview.kind, x: a.preview.x, y: a.preview.y },
    label: a.overlay.magnifierLabelBox && { ...a.overlay.magnifierLabelBox }, k: c.width / c.clientWidth,
    size, bounds: { minX: leftEdge, maxX: a.cssW - rightLimit - size - margin, minY: ins.top, maxY: a.cssH - ins.bottom - size },
    rects, cssW: a.cssW, cssH: a.cssH,
  };
});
const clearance = (m, p) => Math.hypot(Math.max(m.x - p.x, 0, p.x - (m.x + m.size)), Math.max(m.y - p.y, 0, p.y - (m.y + m.size)));
const near = (a, b) => Math.abs(a - b) < 0.6;
const overlaps = (m, r) => m.x < r.x + r.w - 0.5 && m.x + m.size > r.x + 0.5 && m.y < r.y + r.h - 0.5 && m.y + m.size > r.y + 0.5;

for (const [lname, opts, sheet] of layouts) {
  const context = await browser.newContext(opts);
  const page = await context.newPage();
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(srv.url, { waitUntil: 'networkidle' });
  await page.setInputFiles('#file', file);
  await page.waitForFunction(() => document.getElementById('title')?.textContent?.endsWith('.jww'), null, { timeout: 60000 });
  await page.waitForTimeout(500);
  await page.evaluate(() => { const a = window.__jww; if (a.ortho) document.getElementById('btn-ortho')?.click(); });

  const base = { pointerId: 7, pointerType: 'touch', isPrimary: true, bubbles: true };
  const ev = (type, p) => page.evaluate(([t, x, y, b]) => document.getElementById('stage').dispatchEvent(new PointerEvent(t, { ...b, clientX: x, clientY: y })), [type, p.x, p.y, base]);
  // 累進の長押しは起点の丸をつまんだときだけなので、累進の画面のまま長押しの処理を直接呼ぶ（起点のつまみ方は e2e-ruishin-measure で見る）
  let direct = false;
  const hold = async (p) => {
    if (direct) { await page.evaluate(([x, y]) => { const a = window.__jww; a.startHold(x, y); a.updateHold(x + 0.5, y); a.requestDraw(true); }, [p.x, p.y]); await page.waitForTimeout(60); return; }
    await ev('pointerdown', p); await page.waitForTimeout(420); await ev('pointermove', { x: p.x + 0.5, y: p.y }); await page.waitForTimeout(60);
  };
  const release = async (p) => {
    if (direct) { await page.evaluate(() => { window.__jww.cancelHold(); window.__jww.requestDraw(true); }); await page.waitForTimeout(40); return; }
    await ev('pointercancel', p); await page.waitForTimeout(80);
  };

  for (const [mname, btn, layer] of modes) {
    if (sheet && mname !== '計測') continue; // シートを開いた形は計測だけ（レイヤ選択はレイヤのシートそのもの）
    direct = mname === '累進';
    await page.click(btn);
    await page.waitForTimeout(150);
    if (layer) await page.click('#btn-layers');
    if (sheet) await page.click(sheet);
    await page.waitForTimeout(250);
    await page.evaluate(() => { const a = window.__jww; a.magCorner = null; a.points = []; a.requestDraw(true); });
    // 1.6.0（D-206）：色・背景を開いている間は色選択（図面の線をタップして色を選ぶ）。吸着はしないので、名前・吸着先の確かめは計測だけ
    const colorPick = sheet === '#btn-display';
    const snaps = mname === '計測' && !colorPick;
    const tag = `${lname}・${colorPick ? '色選択' : mname}`;
    // 見えている範囲の中の格子の点で長押し
    const st0 = await state(page);
    const top = st0.bounds.minY + 6, bottom = st0.bounds.maxY + st0.size - 6;
    const left = st0.bounds.minX + 6, right = st0.bounds.maxX + st0.size - 6;
    let n = 0, atCorner = 0, clear = 0, sized = 0, free = 0, labelOk = 0, labels = 0, fallback = 0;
    const bad = [];
    for (let iy = 0; iy <= 4; iy++) {
      for (let ix = 0; ix <= 4; ix++) {
        const p = { x: left + ((right - left) * ix) / 4, y: top + ((bottom - top) * iy) / 4 };
        await hold(p);
        const s = await state(page);
        await release(p);
        if (!s.holding || !s.mag) { bad.push({ p, why: '拡大鏡が出ない' }); continue; }
        n++;
        const m = s.mag;
        const corner = !s.near && m.size === s.size && (near(m.x, s.bounds.minX) || near(m.x, s.bounds.maxX)) && (near(m.y, s.bounds.minY) || near(m.y, s.bounds.maxY));
        // 隅に置けなかったときは、4 隅のどれも指にかかる（枠から指まで 28px 未満）ときだけ
        const cornerBox = (c) => ({ x: c[1] === 'l' ? s.bounds.minX : s.bounds.maxX, y: c[0] === 't' ? s.bounds.minY : s.bounds.maxY, size: s.size });
        const allBlocked = ['tl', 'tr', 'bl', 'br'].every((c) => clearance(cornerBox(c), s.cur) < 28);
        if (corner) atCorner++; else if (s.near && allBlocked) fallback++; else bad.push({ p, m, why: '隅に置けるのに置いていない' });
        // 枠から今の指の位置まで 28px（指の近くに置いたとき＝今までの置き方も同じ）
        if (clearance(m, s.cur) >= 28 - 0.01) clear++; else bad.push({ p, m, why: '指にかかる' });
        if (corner ? m.size === s.size : m.size <= s.size) sized++; else bad.push({ p, m, size: s.size, why: '大きさ' });
        const hit = s.rects.filter((r) => overlaps(m, r));
        if (hit.length === 0 && m.x >= -0.01 && m.y >= -0.01 && m.x + m.size <= s.cssW + 0.01 && m.y + m.size <= s.cssH + 0.01) free++;
        else bad.push({ p, m, hit: hit.map((r) => r.id), why: '部品・画面の端と重なる' });
        if (snaps && s.preview && s.preview.kind !== 'free' && s.label) {
          labels++;
          const L = s.label, k = s.k;
          const inside = L.x >= m.x * k - 0.5 && L.x + L.w <= (m.x + m.size) * k + 0.5 && L.y >= m.y * k - 0.5 && L.y + L.h <= (m.y + m.size) * k + 0.5;
          const centered = Math.abs(L.x + L.w / 2 - (m.x + m.size / 2) * k) < 1;
          if (inside && centered) labelOk++; else bad.push({ p, m, L, why: '名前が拡大鏡と一緒でない' });
        }
      }
    }
    check(`${tag}：長押しで拡大鏡が出る（${n}/25）`, n === 25, bad.filter((b) => b.why === '拡大鏡が出ない'));
    check(`${tag}：拡大鏡は見えている範囲の 4 隅（${atCorner}/${n}。4 隅のどれも指にかかるので指の近くに置いた ${fallback}）`, atCorner + fallback === n && atCorner >= n / 2, bad.filter((b) => b.why.startsWith('隅')).slice(0, 3));
    check(`${tag}：拡大鏡が指にかからない（${clear}/${n}）`, clear === n, bad.filter((b) => b.why === '指にかかる').slice(0, 3));
    check(`${tag}：大きさは今までの式のまま（${st0.size}px）`, sized === n, bad.filter((b) => b.why === '大きさ').slice(0, 3));
    check(`${tag}：上のバー・パネル・ツールバー・シート・画面の端に重ならない（${free}/${n}）`, free === n, bad.filter((b) => b.why.startsWith('部品')).slice(0, 3));
    if (snaps) check(`${tag}：吸着先の名前が拡大鏡の枠の中で一緒に動く（${labelOk}/${labels}）`, labels >= 5 && labelOk === labels, bad.filter((b) => b.why.startsWith('名前')).slice(0, 3));

    if (mname === '計測') {
      // 1 回の長押しで指を動かす。置き場所は「隅の名前」か「near（4 隅のどれも指にかかるので指の近く）」
      const key = (st) => (st.near ? 'near' : st.corner);
      /** 置き場所が変わった回数と、変わってすぐ（5 歩以内に）元へ戻った回数（ちらつき）。指にかかった回数 */
      const judge = (seq) => {
        let sw = 0, flick = 0;
        for (let i = 1; i < seq.length; i++) {
          if (seq[i].k === seq[i - 1].k) continue;
          sw++;
          if (seq.slice(i + 1, i + 6).some((x) => x.k === seq[i - 1].k)) flick++;
        }
        return { sw, flick, covered: seq.filter((x) => x.cov).length };
      };
      const walk = async (pts) => {
        const seq = [];
        for (const q of pts) {
          await ev('pointermove', q);
          await page.waitForTimeout(16);
          const st = await state(page);
          seq.push({ k: key(st), cov: !!st.mag && clearance(st.mag, st.cur) < 28 - 0.01, q });
        }
        return seq;
      };
      const cx = (left + right) / 2;
      const start = { x: cx, y: bottom - 4 };
      await page.evaluate(() => { window.__jww.magCorner = null; });
      await hold(start);
      const s0 = await state(page);
      // (1) 今の拡大鏡から十分に離れた所（枠から 90px 以上）だけを通って大きく動かす：置き場所は変わらない
      const far = [];
      for (let iy = 0; iy <= 12; iy++) {
        const row = [];
        for (let ix = 0; ix <= 12; ix++) {
          const q = { x: left + ((right - left) * ix) / 12, y: top + ((bottom - top) * iy) / 12 };
          if (s0.mag && clearance(s0.mag, q) >= 90) row.push(q);
        }
        far.push(...(iy % 2 ? row.reverse() : row));
      }
      const j1 = judge(await walk(far));
      check(`${tag}：拡大鏡から離れた所で指を ${far.length} か所動かすあいだ、置き場所は変わらない（${key(s0)}、変わった回数 ${j1.sw}）`,
        far.length >= 20 && j1.sw === 0 && j1.covered === 0, j1);
      // (2) 今の拡大鏡の真ん中へ指をまっすぐ近づける：かかる前に置き場所が変わり、ちらつかない
      const s1 = await state(page);
      const m0 = s1.mag;
      const from = { ...s1.cur };
      const target = { x: m0.x + m0.size / 2, y: m0.y + m0.size / 2 };
      const line = (p0, p1, n) => Array.from({ length: n }, (_, i) => ({ x: p0.x + ((p1.x - p0.x) * (i + 1)) / n, y: p0.y + ((p1.y - p0.y) * (i + 1)) / n }));
      const seqIn = await walk(line(from, target, 30));
      const jIn = judge([{ k: key(s1) }, ...seqIn]);
      check(`${tag}：今の拡大鏡へ指を近づけると、かかる前に置き場所が変わる（${[key(s1), ...seqIn.map((x) => x.k)].filter((k, i, arr) => i === 0 || k !== arr[i - 1]).join('→')}）`,
        jIn.sw >= 1 && jIn.flick === 0 && jIn.covered === 0, jIn);
      // (3) 置き場所が変わった所のまわりで指を前後に 14px 揺らす：行ったり来たりしない
      const iSw = seqIn.findIndex((x, i) => x.k !== (i ? seqIn[i - 1].k : key(s1)));
      const here = seqIn[Math.max(0, iSw)].q;
      const len = Math.hypot(target.x - from.x, target.y - from.y) || 1;
      const jig = Array.from({ length: 24 }, (_, i) => {
        const d = (i % 2 ? 1 : -1) * 14;
        return { x: here.x + ((target.x - from.x) / len) * d, y: here.y + ((target.y - from.y) / len) * d };
      });
      await walk([here]);
      const before = key(await state(page));
      const jJ = judge([{ k: before }, ...(await walk(jig))]);
      check(`${tag}：置き場所が変わった所で指を前後に揺らしても、行ったり来たりしない（変わった回数 ${jJ.sw}）`, jJ.sw === 0 && jJ.covered === 0, jJ);
      // (4) 元の所へ戻す：かからず、ちらつかない
      const jB = judge([{ k: before }, ...(await walk(line(here, from, 30)))]);
      check(`${tag}：指を元の所へ戻しても、かからず、ちらつかない（変わった回数 ${jB.sw}）`, jB.flick === 0 && jB.covered === 0, jB);
      const last = await state(page);
      await release(from);
      // (5) 長押しをやり直しても、前の隅が使えればそのまま
      await hold(from);
      const again = await state(page);
      await release(from);
      const okAgain = last.mag && clearance({ x: last.mag.x, y: last.mag.y, size: last.mag.size }, from) >= 28 && !last.near
        ? again.corner === last.corner && !again.near : true;
      check(`${tag}：長押しをやり直しても、前の隅のまま（${last.near ? 'near' : last.corner}→${again.near ? 'near' : again.corner}）`, okAgain, { last: last.corner, again: again.corner });

      // 吸着先は指の位置だけで決まる：同じ所を、拡大鏡を別の隅に置いた状態で押しても同じ答え
      const cy = (top + bottom) / 2;
      const pts = [{ x: cx + 3, y: cy + 2 }, { x: left + 20, y: bottom - 20 }, { x: right - 20, y: cy }];
      let same = 0;
      const diff = [];
      for (const p of (snaps ? pts : [])) {
        const ans = [];
        for (const c of ['tl', 'br']) {
          await page.evaluate((cc) => { window.__jww.magCorner = cc; }, c);
          await hold(p);
          const s = await state(page);
          ans.push(s.preview && JSON.stringify(s.preview));
          await release(p);
        }
        if (ans[0] === ans[1] && ans[0]) same++; else diff.push({ p, ans });
      }
      if (snaps) check(`${tag}：吸着先は拡大鏡の置き場所で変わらない（${same}/${pts.length}）`, same === pts.length, diff);
      if (outDir) {
        for (const [nm, q] of [['下', { x: cx, y: bottom - 30 }], ['上', { x: cx, y: top + 30 }]]) {
          await page.evaluate(() => { window.__jww.magCorner = null; });
          await hold(q);
          await page.screenshot({ path: path.join(outDir, `magcorner_${lname}_${nm}.png`) });
          await release(q);
        }
      }
    }

    if (sheet) await page.click(sheet === '#btn-display' ? '#btn-display-close' : sheet);
    if (layer) await page.click('#btn-layer-close');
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
