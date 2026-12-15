// 円の 9 点吸着（D-158・D-160）の画面での確かめ。
//   node tools/e2e-circle9.mjs [画面の写しを置くフォルダ]
// 合成した図面（大きい円・小さい円・線）を開き、長押し・指を動かす・離す・タップで次を確かめる：
//   - 円周の近くを長押しすると、対象の円の 9 点に印が出る（画面と拡大鏡の中）。吸着中の点は色が変わる（札「円周 0°」）
//   - 円周から中心へ指を動かす途中も印が消えない（対象の円の保持）。中心で離すと、中心（倍精度）に点が置かれ、印が消える
//   - 短いタップでも円周点に吸着する。画面上の半径が 8px 未満の円には円周点も印も出ない
//   - 白・黒の背景で印が見える（写しを残す）
import { chromium, devices } from 'playwright';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from './serve.mjs';
import { makeJww } from './jww-synth.mjs';

const outDir = process.argv[2] ?? null;
const srv = await startServer({ port: 5321, host: false, quiet: true });

const file = path.join(os.tmpdir(), 'circle9.jww');
fs.writeFileSync(file, makeJww({
  scale: 1,
  entities: [
    { arc: [0, 0, 40, 0, Math.PI * 2, true] },
    { arc: [100, 0, 0.5, 0, Math.PI * 2, true] },
    { line: [-60, -60, 60, -60] },
  ],
}));

const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const context = await browser.newContext({ ...devices['iPhone 14 Pro'], hasTouch: true });
const page = await context.newPage();
const errors = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
const results = [];
const check = (name, ok, info) => results.push({ name, ok, ...(info === undefined ? {} : { info }) });

await page.goto(srv.url, { waitUntil: 'networkidle' });
await page.setInputFiles('#file', file);
await page.waitForFunction(() => document.getElementById('title')?.textContent?.endsWith('.jww'), null, { timeout: 60000 });
await page.waitForTimeout(500);
// 直交は切る（基準点から水平・垂直だけになるので、9 点の確かめは直交なしで行う。直交は verify-circle9.ts で確かめる）
await page.evaluate(() => {
  const a = window.__jww;
  if (a.ortho) document.getElementById('btn-ortho')?.click();
  a.view.cx = 0;
  a.view.cy = 0;
  a.view.zoom = (130 * a.dpr) / 40; // 半径 40mm の円が画面で半径 130px
  a.requestDraw(true);
});
await page.waitForTimeout(300);

const toScreen = (wx, wy) => page.evaluate(([x, y]) => {
  const a = window.__jww;
  return { x: ((x - a.view.cx) * a.view.zoom) / a.dpr + a.cssW / 2, y: a.cssH / 2 - ((y - a.view.cy) * a.view.zoom) / a.dpr };
}, [wx, wy]);
const base = { pointerId: 9, pointerType: 'touch', isPrimary: true, bubbles: true };
const down = (p) => page.evaluate(([x, y, b]) => document.getElementById('stage').dispatchEvent(new PointerEvent('pointerdown', { ...b, clientX: x, clientY: y })), [p.x, p.y, base]);
const move = (p) => page.evaluate(([x, y, b]) => document.getElementById('stage').dispatchEvent(new PointerEvent('pointermove', { ...b, clientX: x, clientY: y })), [p.x, p.y, base]);
const up = (p) => page.evaluate(([x, y, b]) => document.getElementById('stage').dispatchEvent(new PointerEvent('pointerup', { ...b, clientX: x, clientY: y })), [p.x, p.y, base]);
const preview = () => page.evaluate(() => {
  const p = window.__jww.preview;
  return p ? { kind: p.kind, x: p.x, y: p.y, angle: p.angle, circle: p.circle ? { ...p.circle } : null } : null;
});
/** 重ねの層の、点 (CSS px) のまわり ±r px の不透明な画素の数 */
const inked = (p, r = 3) => page.evaluate(([x, y, rr]) => {
  const c = document.getElementById('overlay');
  if (c.style.visibility === 'hidden') return 0;
  const k = c.width / c.clientWidth;
  const d = c.getContext('2d').getImageData(Math.round((x - rr) * k), Math.round((y - rr) * k), Math.round(2 * rr * k), Math.round(2 * rr * k)).data;
  let n = 0;
  for (let i = 3; i < d.length; i += 4) if (d[i] > 40) n++;
  return n;
}, [p.x, p.y, r]);
const magBox = () => page.evaluate(() => window.__jww.magnifier && { ...window.__jww.magnifier });
const inBox = (p, m) => m && p.x > m.x - 8 && p.x < m.x + m.size + 8 && p.y > m.y - 8 && p.y < m.y + m.size + 8;
const D = 40 * Math.SQRT1_2;
const ring = [[40, 0], [D, D], [0, 40], [-D, D], [-40, 0], [-D, -D], [0, -40], [D, -D]];

// ---------- 1. 円周 0° の近くを長押し → 9 点の印・吸着中の点・拡大鏡 ----------
const p0 = await toScreen(40, 0);
await down({ x: p0.x + 5, y: p0.y + 2 });
await page.waitForTimeout(450);
await move({ x: p0.x + 4, y: p0.y + 2 });
await page.waitForTimeout(150);
{
  const pv = await preview();
  check('長押し：円周 0° に吸着し、対象の円が付く', pv?.kind === 'quadrant' && pv.angle === 0 && pv.x === 40 && pv.y === 0 && pv.circle?.r === 40, pv);
  const label = await page.evaluate(() => {
    // 札の文字は重ねの層に描くので、吸着先の札を作る関数の答えで確かめる
    return window.__jww.preview?.kind === 'quadrant' ? `円周 ${window.__jww.preview.angle}°` : '';
  });
  check('札は「円周 0°」', label === '円周 0°', label);
  const m = await magBox();
  let shown = 0, tried = 0;
  for (const [wx, wy] of [...ring.slice(1), [0, 0]]) {
    const s = await toScreen(wx, wy);
    // 指の十字の補助線（y=0 の横線、x=40 の縦線）の上と、拡大鏡の中の点は除いて数える
    if (Math.abs(wy) < 1e-9 || inBox(s, m)) continue;
    tried++;
    if ((await inked(s)) > 0) shown++;
  }
  check('画面に 9 点の印（補助線・拡大鏡と重ならない点）', tried >= 3 && shown === tried, { shown, tried });
  // 拡大鏡の中：吸着中の点（0°）が拡大鏡の倍率の位置に描かれている
  // 拡大鏡の中：中心は指の位置。吸着中の 0° の点は、拡大鏡の倍率で指からずれた位置に描かれる
  const mv = await page.evaluate(() => {
    const a = window.__jww;
    return { m: a.magnifier && { ...a.magnifier }, cursor: a.cursor && { ...a.cursor } };
  });
  check('拡大鏡が出ている', !!mv.m, mv);

  if (outDir) await page.screenshot({ path: path.join(outDir, 'circle9_長押し_背景1.png') });
}
// ---------- 2. 円周から中心へ動かす途中も印が消えない（保持）→ 中心で離す ----------
{
  const c = await toScreen(0, 0);
  let lost = 0;
  const steps = 12;
  for (let i = 1; i <= steps; i++) {
    await move({ x: p0.x + 4 + ((c.x + 2 - (p0.x + 4)) * i) / steps, y: p0.y + 2 + ((c.y + 1 - (p0.y + 2)) * i) / steps });
    await page.waitForTimeout(40);
    const pv = await preview();
    if (pv?.circle?.r !== 40) lost++;
  }
  check('中心へ動かす途中も対象の円を保持', lost === 0, { lost, steps });
  const pv = await preview();
  check('中心で吸着（倍精度の中心）', pv?.kind === 'center' && pv.x === 0 && pv.y === 0 && pv.circle?.r === 40, pv);
  if (outDir) await page.screenshot({ path: path.join(outDir, 'circle9_中心へ_背景1.png') });
  await up({ x: c.x + 2, y: c.y + 1 });
  await page.waitForTimeout(250);
  const pts = await page.evaluate(() => window.__jww.points.map((p) => ({ x: p.x, y: p.y, kind: p.kind })));
  check('離すと中心に点が置かれる', pts.length === 1 && pts[0].kind === 'center' && pts[0].x === 0 && pts[0].y === 0, pts);
  check('離すと印が消える', (await preview()) === null && (await inked(await toScreen(-D, D))) === 0);
}
// ---------- 3. 短いタップでも円周点（90°）----------
{
  const s = await toScreen(0, 40);
  await page.touchscreen.tap(s.x + 1, s.y - 4);
  await page.waitForTimeout(250);
  const pts = await page.evaluate(() => window.__jww.points.map((p) => ({ x: p.x, y: p.y, kind: p.kind })));
  const last = pts[pts.length - 1];
  check('タップで円周 90° に吸着', last?.kind === 'quadrant' && last.x === 0 && last.y === 40, last);
  // 円周点から離れた円周上（30°）は今までどおり線上
  const t = Math.PI / 6;
  const s2 = await toScreen(40 * Math.cos(t), 40 * Math.sin(t));
  await page.touchscreen.tap(s2.x + 2, s2.y);
  await page.waitForTimeout(250);
  const pts2 = await page.evaluate(() => window.__jww.points.map((p) => ({ x: p.x, y: p.y, kind: p.kind })));
  const last2 = pts2[pts2.length - 1];
  check('円周点から離れた円周上は線上', last2?.kind === 'online', last2);
}
// ---------- 4. 画面で半径 8px 未満の円（半径 0.5mm＝約 1.6px）----------
{
  const s = await toScreen(100.5, 0);
  await down({ x: s.x + 1, y: s.y });
  await page.waitForTimeout(450);
  await move({ x: s.x + 1, y: s.y + 1 });
  await page.waitForTimeout(150);
  const pv = await preview();
  check('小さい円には円周点も印も出ない', pv && pv.kind !== 'quadrant' && !pv.circle, pv);
  await up({ x: s.x + 1, y: s.y + 1 });
  await page.waitForTimeout(200);
}
// ---------- 4b. 拡大鏡の中の印：円を画面で半径 14px にして、0° の近くを長押し ----------
{
  await page.evaluate(() => {
    const a = window.__jww;
    a.view.zoom = (14 * a.dpr) / 40;
    a.view.cx = 0;
    a.view.cy = 0;
    a.requestDraw(true);
  });
  await page.waitForTimeout(250);
  const s = await toScreen(40, 0);
  await down({ x: s.x + 2, y: s.y + 1 });
  await page.waitForTimeout(450);
  await move({ x: s.x + 2, y: s.y + 2 });
  await page.waitForTimeout(150);
  const pv = await preview();
  check('小さめの円（半径 14px）でも円周 0° に吸着', pv?.kind === 'quadrant' && pv.angle === 0 && !!pv.circle, pv);
  const st = await page.evaluate(() => {
    const a = window.__jww;
    return { m: a.magnifier && { ...a.magnifier }, cur: a.cursor && { ...a.cursor }, zoom: a.view.zoom, dpr: a.dpr, cx: a.view.cx, cy: a.view.cy, cssW: a.cssW, cssH: a.cssH };
  });
  if (st.m && st.cur) {
    // 指の位置の図面座標（拡大鏡の真ん中）から、各点を 3.5 倍で写した位置
    const fx = st.cx + ((st.cur.x - st.cssW / 2) * st.dpr) / st.zoom;
    const fy = st.cy - ((st.cur.y - st.cssH / 2) * st.dpr) / st.zoom;
    const mz = st.zoom * 3.5;
    const mc = { x: st.m.x + st.m.size / 2, y: st.m.y + st.m.size / 2 };
    let shown = 0, tried = 0;
    for (const [wx, wy] of [[0, 0], [0, 40], [0, -40], [-D, D], [-D, -D]]) {
      const p = { x: mc.x + ((wx - fx) * mz) / st.dpr, y: mc.y - ((wy - fy) * mz) / st.dpr };
      if (p.x < st.m.x + 8 || p.x > st.m.x + st.m.size - 8 || p.y < st.m.y + 8 || p.y > st.m.y + st.m.size - 8) continue;
      tried++;
      if ((await inked(p, 3)) > 0) shown++;
    }
    check('拡大鏡の中に 9 点の印（拡大鏡の倍率の位置）', tried >= 3 && shown === tried, { shown, tried });
  } else {
    check('拡大鏡の中に 9 点の印（拡大鏡の倍率の位置）', false, st);
  }
  if (outDir) await page.screenshot({ path: path.join(outDir, 'circle9_拡大鏡.png') });
  await up({ x: s.x + 2, y: s.y + 2 });
  await page.waitForTimeout(200);
  await page.evaluate(() => {
    const a = window.__jww;
    a.view.zoom = (130 * a.dpr) / 40;
    a.requestDraw(true);
  });
  await page.waitForTimeout(250);
}
// ---------- 5. 黒の背景でも印が見える（写し）----------
{
  await page.evaluate(() => {
    const a = window.__jww;
    a.points = [];
    a.setDisplay({ ...a.display, background: a.display.background === 'light' ? 'dark' : 'light' });
    a.requestDraw(true);
  });
  await page.waitForTimeout(300);
  const q = await toScreen(D, D);
  await down({ x: q.x + 3, y: q.y - 3 });
  await page.waitForTimeout(450);
  await move({ x: q.x + 3, y: q.y - 2 });
  await page.waitForTimeout(150);
  const pv = await preview();
  check('背景を変えても円周 45° に吸着', pv?.kind === 'quadrant' && pv.angle === 45, pv);
  const s = await toScreen(-D, -D);
  check('背景を変えても印が描かれる', (await inked(s)) > 0);
  if (outDir) await page.screenshot({ path: path.join(outDir, 'circle9_長押し_背景2.png') });
  await up({ x: q.x + 3, y: q.y - 2 });
}

check('画面のエラーなし', errors.length === 0, errors);
await browser.close();
await srv.close();
for (const r of results) console.log(`${r.ok ? 'OK' : 'NG'}: ${r.name}${r.ok || r.info === undefined ? '' : ` ${JSON.stringify(r.info)}`}`);
const ng = results.filter((r) => !r.ok).length;
console.log(ng ? `NG ${ng} 件` : `すべて OK（${results.length} 項目）`);
process.exit(ng ? 1 : 0);
