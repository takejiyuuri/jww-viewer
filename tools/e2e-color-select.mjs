// 色選択モード（1.6.0 ③、D-191・D-192・D-206 2-4〜2-6）を画面で確かめる。
// 見本の図面（線色の違う線が同じ所に重なる・隠すレイヤの線・累進の列）を開き、「色・背景」を開いて次を見る。
//   1. パネルを開いているあいだが色選択モード。開いただけでは何も強調しない。閉じると強調が消え、元の操作に戻る
//   2. 線をタップするとその色を選ぶ（帯に色名と同じ色の数、一覧の行が黄色、図面はほかの色を薄く）。同じ所をもう一度で次の色
//   3. 強調は色の表の差し替えだけ：見える色（吸着・列の判定）は変わらない。薄くした色にも吸着できる
//   4. 「この色だけ」「隠す」「反転」と色の ↶ ↷。隠すと強調が消え、行の黄色だけ残る。レイヤは変わらない
//   5. 隠したレイヤ・隠した色の線は選べない（隠したレイヤを勝手に出さない）
//   6. モード中のタップ・長押しで計測点・起点・属性の選択が変わらない
//   8. 属性の第 1 段階（D-213 ⑦）：レイヤ選択・色選択の帯の下に「図形の情報」（属性と同じ行）。たたむ・開くを覚える。
//      レイヤの帯の「このレイヤだけ」「隠す」。累進表示中に寸法線を選ぶと、図形の情報に元の寸法値が出る
// 引数：出力先のフォルダ（画面の写し）。node tools/e2e-color-select.mjs [出力先]
import { chromium, devices } from 'playwright';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startServer } from './serve.mjs';
import { makeJww } from './jww-synth.mjs';

const srv = await startServer({ port: 5352, host: false, quiet: true });
const outDir = process.argv[2] ?? '.';

// ---------- 見本の図面（縮尺 1/1、用紙 mm） ----------
const ents = [
  // y = 0 に線色 2（レイヤ 0-0）と線色 3（レイヤ 0-1）が重なる
  { line: [-60, 0, 60, 0], color: 2 },
  { line: [-60, 0, 60, 0], color: 3, layer: [0, 1] },
  // 線色 2 をもう 1 本、線色 4 の縦線
  { line: [-60, 30, 60, 30], color: 2 },
  { line: [40, -40, 40, 40], color: 4 },
  // 隠すレイヤ 0-2 の線色 5
  { line: [-60, -30, 60, -30], color: 5, layer: [0, 2] },
  // 累進の列（線色 1）
  { dim: [-60, 50, -20, 50], value: '40', ext: 3 },
  { dim: [-20, 50, 20, 50], value: '40', ext: 3 },
];
const work = mkdtempSync(path.join(tmpdir(), 'color-select-'));
const file = path.join(work, 'colors.jww');
writeFileSync(file, makeJww({ entities: ents, scale: 1 }));

const browser = await chromium.launch({
  ...(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {}),
  args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
const errors = [];
const context = await browser.newContext({ ...devices['iPhone 14 Pro'], hasTouch: true });
const page = await context.newPage();
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
await page.goto(srv.url, { waitUntil: 'networkidle' });
await page.setInputFiles('#file', file);
await page.waitForFunction(() => window.__jww?.scene?.entities?.count > 0, null, { timeout: 60000 });
await page.waitForTimeout(800);

const results = [];
const check = (name, ok, info) => { results.push({ name, ok, ...(info ? { info } : {}) }); if (!ok) console.log('NG', name, JSON.stringify(info ?? {})); };

/** 図面の点 (wx, wy) が、パネルに隠れずに見えている所に来るように 1 mm = ppm px で表示し、その画面の位置を返す */
const showAt = (wx, wy, ppm = 3) => page.evaluate(([wx, wy, ppm]) => {
  const a = window.__jww;
  const v = { ...a.visibleArea() };
  for (const id of ['layer-panel', 'display-panel']) {
    const panel = document.getElementById(id);
    if (panel.classList.contains('hidden')) continue;
    const r = panel.getBoundingClientRect();
    if (r.top > a.cssH * 0.3) v.bottom = Math.min(v.bottom, r.top);
    else v.right = Math.min(v.right, r.left);
  }
  a.view.zoom = ppm * a.dpr;
  const mx = (v.left + v.right) / 2;
  const my = (v.top + v.bottom) / 2;
  a.view.cx = wx - ((mx - a.cssW / 2) * a.dpr) / a.view.zoom;
  a.view.cy = wy + ((my - a.cssH / 2) * a.dpr) / a.view.zoom;
  a.textLayer.render(a.view);
  a.requestDraw(true);
  return { x: mx, y: my };
}, [wx, wy, ppm]);
const tapAt = async (wx, wy) => {
  const s = await showAt(wx, wy);
  await page.waitForTimeout(150);
  await page.touchscreen.tap(s.x, s.y);
  await page.waitForTimeout(300);
  return s;
};
/** 状態をまとめて取る */
const st = () => page.evaluate(() => {
  const a = window.__jww;
  const s = a.scene;
  const bar = document.getElementById('color-pick');
  const g = a.colorPick >= 0 ? s.colorGroup[s.entities.color[a.colorPick]] : -1;
  const pal = a.renderer.palette;
  // 色のグループ → 描いている色（線の色の表の最初の 1 つ）と見えるか
  const drawn = s.groups.map((gr, i) => {
    const c = s.colorGroup.indexOf(i);
    return { label: gr.label, pen: gr.penColor, rgb: [pal[c * 4], pal[c * 4 + 1], pal[c * 4 + 2]].join(','), a: pal[c * 4 + 3], visible: a.colorVisible[c] };
  });
  return {
    mode: a.pickMode(),
    pick: a.colorPick,
    pen: g >= 0 ? s.groups[g].penColor : null,
    emphasis: a.emphasisApplied,
    barHidden: bar.hidden,
    bar: bar.textContent,
    acts: [...bar.querySelectorAll('.lp-act')].map((b) => `${b.textContent}${b.disabled ? '(押せない)' : ''}`),
    marked: [...document.querySelectorAll('#color-list .color-row.mark .color-name')].map((e) => e.textContent),
    hidden: [...a.hiddenGroups].map((i) => s.groups[i].penColor).sort(),
    layers: JSON.stringify(a.layers.snapshot()),
    points: a.points.length,
    selected: a.selected,
    origins: JSON.stringify([...a.origins.entries()]),
    drawn,
    undo: document.getElementById('btn-color-undo').disabled,
    redo: document.getElementById('btn-color-redo').disabled,
  };
});
const penOfGroup = (s, pen) => s.drawn.find((d) => d.pen === pen);
/** 元の（強調なしの）色 */
const plain = await st();

// ---------- 1. 入る・出る ----------
check('1a パネルを開く前はモードではない', plain.mode === null && plain.barHidden, plain);
// 計測点を 1 つ置いておく（モード中に増えないことを見る）
await page.evaluate(() => { const a = window.__jww; a.points.push({ x: 0, y: 30 }); a.requestDraw(true); });
const before = await st();
await page.click('#btn-display');
await page.waitForTimeout(400);
const s1 = await st();
check('1b 「色・背景」を開くと色選択モード、帯は案内、何も強調しない', s1.mode === 'color' && !s1.barHidden && s1.bar.includes('線をタップすると、その色を示します') && s1.emphasis === null
  && JSON.stringify(s1.drawn) === JSON.stringify(plain.drawn), { mode: s1.mode, bar: s1.bar, emphasis: s1.emphasis });

// ---------- 2. 選ぶ・次の色 ----------
await tapAt(0, 30);
const s2 = await st();
check('2a 線色 2 の線をタップ：帯に色名と同じ色の数、「この色だけ」「隠す」', s2.pen === 2 && s2.bar.includes('線色2') && s2.bar.includes('同じ色 2 個を強調') && s2.acts.join() === 'この色だけ,隠す', { bar: s2.bar, acts: s2.acts });
check('2b 一覧の行が黄色', s2.marked.length === 1 && s2.marked[0].includes('2'), { marked: s2.marked });
const c2 = penOfGroup(s2, 2), c4 = penOfGroup(s2, 4);
check('2c 図面は選んだ色のまま、ほかの色は薄く（背景に寄せる）', c2.rgb === penOfGroup(plain, 2).rgb && c4.rgb !== penOfGroup(plain, 4).rgb && s2.emphasis !== null, { c2, c4, plain4: penOfGroup(plain, 4) });
check('2d 薄くしても見える色は同じ（吸着・列の判定は変えない）', s2.drawn.every((d, i) => d.visible === plain.drawn[i].visible && d.a === plain.drawn[i].a));
await page.screenshot({ path: path.join(outDir, 'color-select-2-線色2.png') });
// 同じ所（線色 2 と 3 が重なる y = 0）をタップ → もう一度で次の色
const p0 = await tapAt(0, 0);
const s2e = await st();
await page.touchscreen.tap(p0.x, p0.y);
await page.waitForTimeout(300);
const s2f = await st();
check('2e 重なった所：もう一度タップで次の色（同じ色は 1 つ）', [s2e.pen, s2f.pen].sort().join() === '2,3' && s2e.bar.includes('もう一度タップで次の色（1/2）') && s2f.bar.includes('（2/2）'), { first: s2e.pen, next: s2f.pen, bar: s2f.bar });
// 何もない所で選びを消す
await tapAt(-50, -15);
const s2g = await st();
check('2f 何もない所をタップすると選びが消え、強調も消える', s2g.pick === -1 && s2g.emphasis === null && JSON.stringify(s2g.drawn) === JSON.stringify(plain.drawn), { pick: s2g.pick });

// ---------- 3. 薄くした色にも吸着できる ----------
await tapAt(40, 20);
const snap = await page.evaluate(() => {
  const a = window.__jww;
  const r = a.snapIndex.query(-30, 30, 2);
  return { kind: r.kind, y: r.y };
});
check('3 線色 4 を選んで線色 2 を薄くしても、線色 2 の線に吸着できる', snap.kind !== 'free' && Math.abs(snap.y - 30) < 1e-6, snap);

// ---------- 4. この色だけ・隠す・反転・戻る・進む ----------
await tapAt(0, 30);
const layersBefore = (await st()).layers;
await page.click('#color-pick .lp-act[data-act="only"]');
await page.waitForTimeout(300);
const s4a = await st();
check('4a 「この色だけ」：線色 2 だけ見え、ほかは隠れる。レイヤは変わらない', s4a.hidden.length === plain.drawn.length - 1 && !s4a.hidden.includes(2) && s4a.layers === layersBefore, { hidden: s4a.hidden });
check('4b 色の ↶ が押せる', !s4a.undo);
await page.click('#btn-color-undo');
await page.waitForTimeout(250);
const s4c = await st();
check('4c ↶ で元どおり（全部見える）', s4c.hidden.length === 0 && !s4c.redo, { hidden: s4c.hidden });
await page.click('#btn-color-redo');
await page.waitForTimeout(250);
check('4d ↷ で線色 2 だけ', (await st()).hidden.length === plain.drawn.length - 1);
await page.click('#btn-color-undo');
await page.waitForTimeout(250);
await page.click('#color-pick .lp-act[data-act="hide"]');
await page.waitForTimeout(300);
const s4e = await st();
check('4e 「隠す」：線色 2 が隠れ、強調は消え、一覧の行の黄色は残る。「隠す」は押せない', s4e.hidden.join() === '2' && s4e.emphasis === null && s4e.marked.length === 1
  && s4e.acts.join() === 'この色だけ,隠す(押せない)' && s4e.bar.includes('この色は隠しています'), { hidden: s4e.hidden, emphasis: s4e.emphasis, marked: s4e.marked, acts: s4e.acts, bar: s4e.bar });
check('4f 隠した色の図形の強調（黄色）は描かない', (await page.evaluate(() => window.__jww.layerPickHighlight())) === null);
await page.click('#btn-color-invert');
await page.waitForTimeout(300);
const s4g = await st();
check('4g 「反転」：線色 2 だけが見える（一覧の上の反転と同じもの）', s4g.hidden.length === plain.drawn.length - 1 && !s4g.hidden.includes(2) && s4g.emphasis !== null, { hidden: s4g.hidden, emphasis: s4g.emphasis });
await page.click('#btn-color-all');
await page.waitForTimeout(250);

// ---------- 5. 隠したレイヤ・隠した色の線は選べない ----------
await page.evaluate(() => { const a = window.__jww; a.toggleLayer(2); });
await page.waitForTimeout(200);
await page.click('#btn-display');
await page.waitForTimeout(300);
const back = await st();
if (back.mode !== 'color') { await page.click('#btn-display'); await page.waitForTimeout(300); }
await tapAt(0, -30);
const s5 = await st();
check('5a 隠したレイヤの線はタップしても選べず、レイヤも出ない', s5.pick === -1 && s5.layers === (await st()).layers && s5.layers !== layersBefore, { pick: s5.pick });
await page.evaluate(() => { const a = window.__jww; a.toggleLayer(2); });
await page.waitForTimeout(200);
if ((await st()).mode !== 'color') { await page.click('#btn-display'); await page.waitForTimeout(300); }
await tapAt(40, 20);
await page.click('#color-pick .lp-act[data-act="hide"]');
await page.waitForTimeout(250);
await tapAt(40, 20);
const s5b = await st();
check('5b 隠した色の線はタップしても選べない', s5b.pen !== 4, { pen: s5b.pen });
await page.click('#btn-color-all');
await page.waitForTimeout(250);

// ---------- 6. ほかの操作を変えない・閉じると元へ ----------
{
  const p = await showAt(0, 30);
  await page.touchscreen.tap(p.x, p.y);
  await page.waitForTimeout(250);
  // 長押し（拡大鏡）して離す
  await page.evaluate(([x, y]) => {
    const c = document.getElementById('gl');
    const ev = (type) => new PointerEvent(type, { pointerId: 7, pointerType: 'touch', clientX: x, clientY: y, bubbles: true, isPrimary: true });
    c.dispatchEvent(ev('pointerdown'));
    window.__holdUp = () => c.dispatchEvent(ev('pointerup'));
  }, [p.x, p.y]);
  await page.waitForTimeout(600);
  const holding = await page.evaluate(() => ({ holding: window.__jww.holding, bar: document.getElementById('color-pick').textContent }));
  await page.evaluate(() => window.__holdUp());
  await page.waitForTimeout(300);
  const s6 = await st();
  check('6a 長押しで指の下の線の色を帯に出し、離すとその色を選ぶ', holding.holding && holding.bar.includes('線色2') && s6.pen === 2, { holding, pen: s6.pen });
  check('6b モード中のタップ・長押しで計測点・属性の選択・起点は変わらない', s6.points === before.points && s6.selected === before.selected && s6.origins === before.origins, { points: [before.points, s6.points], selected: [before.selected, s6.selected] });
  await page.click('#btn-display-close');
  await page.waitForTimeout(400);
  const s6c = await st();
  check('6c 閉じるとモードが終わり、強調が消えて元の色に戻る', s6c.mode === null && s6c.emphasis === null && JSON.stringify(s6c.drawn) === JSON.stringify(plain.drawn), { mode: s6c.mode, emphasis: s6c.emphasis });
  // レイヤ一覧へ切り替えると色選択の強調は残らない
  await page.click('#btn-display');
  await page.waitForTimeout(300);
  await tapAt(0, 30);
  await page.click('#btn-layers');
  await page.waitForTimeout(400);
  const s6d = await st();
  check('6d 「レイヤ」に切り替えると、レイヤ選択になり、色の強調は消える', s6d.mode === 'layer' && s6d.emphasis === null && s6d.pick === -1, { mode: s6d.mode, emphasis: s6d.emphasis });
  await page.click('#btn-layer-close');
  await page.waitForTimeout(300);
}

// ---------- 8. 図形の情報・このレイヤだけ・隠す ----------
{
  const ent = (id) => page.evaluate((id) => {
    const b = document.getElementById(id);
    return {
      hidden: b.hidden, title: b.querySelector('.ent-title')?.textContent ?? null, toggle: b.querySelector('.ent-toggle')?.textContent ?? null,
      rows: [...b.querySelectorAll('.inspect-body .k')].map((k) => `${k.textContent}=${k.nextElementSibling?.textContent}`),
    };
  }, id);
  /** 属性で同じ図形を選んだときの行（比べる相手） */
  const inspectRows = (i) => page.evaluate((i) => {
    const a = window.__jww;
    const keep = a.selected;
    a.selected = i;
    a.updateInspect();
    const rows = [...document.querySelectorAll('#inspect-body .k')].map((k) => `${k.textContent}=${k.nextElementSibling?.textContent}`);
    const kind = document.getElementById('inspect-kind').textContent;
    a.selected = keep;
    a.updateInspect();
    return { rows, kind };
  }, i);
  // レイヤ選択：選ぶ前は出さない → 選ぶと属性と同じ行
  await page.click('#btn-layers');
  await page.waitForTimeout(400);
  const e0 = await ent('layer-ent');
  check('8a レイヤ選択で線を選ぶ前は、図形の情報を出さない', e0.hidden, e0);
  await tapAt(40, 20);
  const pick = await page.evaluate(() => window.__jww.layerPick);
  const e1 = await ent('layer-ent');
  const want = await inspectRows(pick);
  check('8b 線を選ぶと、帯の下に「図形の情報（種類）」と属性と同じ行', !e1.hidden && e1.title === `図形の情報（${want.kind}）` && JSON.stringify(e1.rows) === JSON.stringify(want.rows) && e1.rows.length >= 3,
    { e1, want });
  const acts = await page.evaluate(() => [...document.querySelectorAll('#layer-pick .lp-act')].map((b) => b.textContent));
  check('8c レイヤの帯に「このレイヤだけ」「隠す」', acts.join() === 'このレイヤだけ,隠す', { acts });
  // たたむ → 覚える（色選択でも、開き直しても）
  await page.click('#layer-ent .ent-toggle');
  await page.waitForTimeout(150);
  const e2 = await ent('layer-ent');
  check('8d 「たたむ」で見出しの 1 行だけ（「開く ▼」）', !e2.hidden && e2.rows.length === 0 && e2.toggle === '開く ▼', e2);
  const stored = await page.evaluate(() => localStorage.getItem('jww-viewer:ent-info'));
  check('8e たたんだことを端末に覚える', stored === 'folded', { stored });
  await page.click('#layer-ent .ent-toggle');
  await page.waitForTimeout(150);
  check('8f 「開く」で行が戻る', (await ent('layer-ent')).rows.length === want.rows.length);
  // このレイヤだけ → レイヤの ↶ で戻る
  const layersBefore = await page.evaluate(() => JSON.stringify(window.__jww.layers.snapshot()));
  const hiddenColorsBefore = (await st()).hidden.join();
  await page.click('#layer-pick .lp-act[data-act="only"]');
  await page.waitForTimeout(250);
  const only = await page.evaluate(() => {
    const a = window.__jww;
    const k = a.scene.entities.layer[a.layerPick];
    const mask = a.layers.mask();
    return { k, shownOnlyK: [...mask].every((v, j) => (j === k ? v === 1 : v === 0 || a.scene.layerCounts[j] === 0)), undo: !document.getElementById('btn-layer-list-undo').disabled };
  });
  check('8g 「このレイヤだけ」：選んだ線のレイヤだけ見え、レイヤの ↶ が押せる。色の表示は変わらない', only.shownOnlyK && only.undo && (await st()).hidden.join() === hiddenColorsBefore, only);
  await page.click('#btn-layer-list-undo');
  await page.waitForTimeout(250);
  check('8h レイヤの ↶ で元の表示', (await page.evaluate(() => JSON.stringify(window.__jww.layers.snapshot()))) === layersBefore);
  await page.click('#layer-pick .lp-act[data-act="hide"]');
  await page.waitForTimeout(250);
  const hid = await page.evaluate(() => { const a = window.__jww; return { visible: a.entityVisible(a.layerPick), yellow: !!a.layerPickHighlight(), mark: !!document.querySelector('#layer-list .l-row.mark') }; });
  check('8i 「隠す」：選んだ線のレイヤが隠れ、図面の黄色は消え、一覧の行の黄色は残る', !hid.visible && !hid.yellow && hid.mark, hid);
  await page.click('#btn-layer-list-undo');
  await page.waitForTimeout(250);
  await page.click('#btn-layer-close');
  await page.waitForTimeout(300);
  // 色選択でも同じ図形の情報（たたむ・開くはレイヤと同じものを覚える）
  await page.click('#btn-display');
  await page.waitForTimeout(400);
  await tapAt(40, 20);
  const pickC = await page.evaluate(() => window.__jww.colorPick);
  const e3 = await ent('color-ent');
  const wantC = await inspectRows(pickC);
  check('8j 色選択でも、帯の下に属性と同じ「図形の情報」', !e3.hidden && JSON.stringify(e3.rows) === JSON.stringify(wantC.rows), { e3, wantC });
  await page.click('#btn-display-close');
  await page.waitForTimeout(300);
  // 累進表示中：寸法線を選ぶと、図形の情報に元の寸法値（累進の値ではない）
  await page.click('#btn-tool-ruishin');
  await page.waitForTimeout(250);
  if (!(await page.evaluate(() => window.__jww.ruishinOn))) await page.click('#btn-ruishin-on');
  await page.waitForTimeout(250);
  await page.click('#btn-tool-measure');
  await page.waitForTimeout(250);
  await page.click('#btn-layers');
  await page.waitForTimeout(400);
  await tapAt(0, 50);
  const e4 = await ent('layer-ent');
  const ru = await page.evaluate(() => ({ on: window.__jww.ruishinOn, shown: window.__jww.ruishinShown() }));
  check('8k 累進表示のまま寸法線を選ぶと、図形の情報に元の寸法値（40）が出る', ru.on && ru.shown && e4.rows.some((r) => r.startsWith('寸法値=') && r.includes('40') && !r.includes('80')), { e4, ru });
  await page.click('#btn-layer-close');
  await page.waitForTimeout(300);
  // 開き直しても覚えている（たたんでおいて、ページを開き直す）
  await page.click('#btn-layers');
  await page.waitForTimeout(300);
  await tapAt(40, 20);
  await page.click('#layer-ent .ent-toggle');
  await page.waitForTimeout(150);
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.__jww?.scene?.entities?.count > 0, null, { timeout: 60000 });
  await page.waitForTimeout(800);
  await page.click('#btn-layers');
  await page.waitForTimeout(400);
  await tapAt(40, 20);
  const e5 = await ent('layer-ent');
  check('8l アプリを開き直しても、たたんだまま', !e5.hidden && e5.rows.length === 0 && e5.toggle === '開く ▼', e5);
  await page.click('#layer-ent .ent-toggle');
  await page.waitForTimeout(150);
  await page.click('#btn-layer-close');
  await page.waitForTimeout(300);
}

// ---------- 7. 狭い画面で帯が収まる ----------
for (const [w, h] of [[320, 568], [852, 393]]) {
  await page.setViewportSize({ width: w, height: h });
  await page.waitForTimeout(300);
  await page.click('#btn-display');
  await page.waitForTimeout(400);
  await tapAt(0, 30);
  const r = await page.evaluate(() => {
    const bar = document.getElementById('color-pick');
    const q = bar.getBoundingClientRect();
    // 文字の幅はボタンの文字そのもので測る（ボタンは押せる所を ::after で外へ広げているので scrollWidth は使えない）
    const acts = [...bar.querySelectorAll('.lp-act')].map((b) => {
      const x = b.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(b);
      const t = range.getBoundingClientRect();
      return { ok: x.right <= q.right + 0.5 && x.bottom <= q.bottom + 0.5 && t.left >= x.left && t.right <= x.right, r: [x.right, q.right, x.bottom, q.bottom, t.width, x.width].map(Math.round) };
    });
    return { h: Math.round(q.height), acts };
  });
  check(`7 幅${w}：帯の高さは決まった 58px、「この色だけ」「隠す」が帯に収まる`, r.h === 58 && r.acts.length === 2 && r.acts.every((a) => a.ok), r);
  await page.screenshot({ path: path.join(outDir, `color-select-7-${w}.png`) });
  await page.click('#btn-display-close');
  await page.waitForTimeout(300);
  // レイヤの帯：重なった所（「重なり ▸」も出る）で「このレイヤだけ」「隠す」が収まる
  await page.click('#btn-layers');
  await page.waitForTimeout(400);
  await tapAt(0, 0);
  const rl = await page.evaluate(() => {
    const bar = document.getElementById('layer-pick');
    const q = bar.getBoundingClientRect();
    return [...bar.querySelectorAll('.lp-next, .lp-act')].map((b) => {
      const x = b.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(b);
      const t = range.getBoundingClientRect();
      return { text: b.textContent, ok: x.left >= q.left && x.right <= q.right + 0.5 && x.bottom <= q.bottom + 0.5 && t.left >= x.left - 0.5 && t.right <= x.right + 0.5 };
    });
  });
  check(`7 幅${w}：レイヤの帯（重なり ▸・このレイヤだけ・隠す）が帯に収まる`, rl.length === 3 && rl.every((b) => b.ok), { rl });
  await page.screenshot({ path: path.join(outDir, `color-select-7-layer-${w}.png`) });
  await page.click('#btn-layer-close');
  await page.waitForTimeout(300);
}

check('画面のエラーなし', errors.length === 0, { errors: errors.slice(0, 5) });
const ng = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? 'OK' : 'NG'} ${r.name}`);
console.log(`\n${results.length - ng.length}/${results.length} OK`);
await browser.close();
await srv.close?.();
process.exit(ng.length ? 1 : 0);
