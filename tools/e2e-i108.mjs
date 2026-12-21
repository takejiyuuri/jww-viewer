// I-108 の最終検証（D-196・D-197）：同じ座標に別の図形が重なる図面で、本当に読み直して（K が作れない → K の予定なしで読み直す）
// 計測の記録が別の図形・別の位置へつながらないことを、アプリの経路でブラウザで確かめる。
//   node tools/e2e-i108.mjs
// 図面はその場で組み立てる（tools/jww-synth.mjs、実際の図面は使わない）：
//   前のほう：線 A（0,0）-（1000,0）・線 B（0,500）-（1000,500）（レイヤグループ 0）
//   まんなか：大きな円 10,000 個（1 個 720 本の線分として数える＝約 720 万本。K なら全部表示、K なしの読み直しは 500 万本までなので後ろが欠ける）
//   後ろのほう（レイヤグループ 1、ファイルのいちばん後ろの円。読み直すと表示しない）：
//     Co＝中心（0,0）の円（中心が A の端と同じ座標）、Cn＝中心（-1000,0）の円・Cf＝中心（-5000,-5000）の円（どこにも重ならない）、
//     Ce＝中心（300,0）の円（中心が A の線の途中）
//   ※ 読み込みは図形を種類ごとに分けて入れる（線が先、円はあと。src/jww/parser.ts の arraySink）。上限（線分 500 万本）で欠けるのは
//     後ろの円で、後ろの線は残る（線で作ると重なりを起こせない）ので、消える図形は円で作る
// 計測の記録：
//   ① A と B の端だけ（前のほうの図形）
//   ② Co の中心（0,0）と A の端（1000,0）＝表示しなくなった図形の点だが、表示している A の端と同じ座標
//   ③ Cn の中心と A の端＝Cn の中心はどこにも重ならない
//   ④ Cf の中心と Cn の中心＝どこにも重ならない
//   ⑤ 任意点だけ
//   ⑥ Ce の中心（300,0、A の線の途中）と A の端
// 確かめること：読み直しが本当に起きる・後ろの図形は表示されない・記録 6 件の中身（座標・レイヤグループ・種類・値・縮尺）が 1 つも変わらない・
// 表示している図形と同じ座標の点だけの記録は図面に出る（その座標に吸い付く点がある）・重ならない点を含む記録は一覧にだけ残り押しても図面を動かさない・
// 計測中の点と累進の起点も同じ決まり
import { chromium, devices } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { startServer } from './serve.mjs';
import { makeJww } from './jww-synth.mjs';

const CIRCLES = 10_000;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-i108-'));
const file = path.join(dir, 'i108-overlap.jww');
{
  const late = [1, 0];
  const entities = [{ line: [0, 0, 1000, 0] }, { line: [0, 500, 1000, 500] }];
  // 円は原点から 1km 以内に並べる（1km 超は K を使わないため）。半径 3000mm で 720 本（上限）になる
  const side = Math.ceil(Math.sqrt(CIRCLES));
  for (let i = 0; i < CIRCLES; i++) entities.push({ arc: [10000 + (i % side) * 7000, 10000 + Math.floor(i / side) * 7000, 3000, 0, Math.PI * 2, true] });
  entities.push({ arc: [0, 0, 200, 0, Math.PI * 2, true], layer: late });          // Co
  entities.push({ arc: [-1000, 0, 200, 0, Math.PI * 2, true], layer: late });      // Cn
  entities.push({ arc: [-5000, -5000, 500, 0, Math.PI * 2, true], layer: late });  // Cf
  entities.push({ arc: [300, 0, 100, 0, Math.PI * 2, true], layer: late });        // Ce
  fs.writeFileSync(file, makeJww({ entities }));
}
const name = path.basename(file);

const srv = await startServer({ port: 5373, host: false, quiet: true });
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--js-flags=--max-old-space-size=8192'] });
const context = await browser.newContext({ ...devices['iPhone 14 Pro'], hasTouch: true });
const page = await context.newPage();
const errors = [];
page.on('console', (m) => { if (m.type() === 'error' && !/GL Driver|GPU stall/.test(m.text())) errors.push(m.text()); });
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
page.on('crash', () => errors.push('crash'));
let failures = 0;
const check = (msg, ok, info) => {
  if (ok) console.log(`OK  ${msg}`);
  else { failures++; console.log(`NG  ${msg}`, info === undefined ? '' : JSON.stringify(info)); }
};
const t0 = Date.now();
const settled = (ms = 600000) => page.waitForFunction((n) => document.getElementById('title')?.textContent === n && !window.__jww.active
  && document.getElementById('loading').classList.contains('hidden'), name, { timeout: ms, polling: 250 }).then(() => true, () => false);

try {
  await page.goto(srv.url, { waitUntil: 'networkidle' });
  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: 'networkidle' });
  await page.setInputFiles('#file', file);
  const opened = await settled();
  await page.waitForTimeout(800);

  // 1. 開いた直後：K の予定で全部表示、後ろの図形もある
  const s1 = await page.evaluate(async () => {
    const app = window.__jww;
    const { segsOf } = await import('/src/render/segs.ts');
    const sc = app.scene;
    return { segs: segsOf(sc).count, kPlan: sc.kPlan, method: app.renderer.lineMethod.method, causes: sc.missing?.causes ?? null };
  });
  console.log(`--  開く ${((Date.now() - t0) / 1000).toFixed(0)} 秒・描く線分 ${s1.segs.toLocaleString()}`);
  check('1 開ける・K の予定で読み K で描く・全部表示（線分は 500 万本より多い）', opened && s1.kPlan && s1.method === 'k' && s1.causes === null && s1.segs > 5_000_000, s1);

  // 記録を置く（読み直す前は全部の図形が表示されているので、どの点にも吸い付く点がある）
  const made = await page.evaluate(() => {
    const app = window.__jww;
    const P = (x, y, glayer, kind = 'endpoint') => ({ x, y, glayer, kind, scale: null });
    const late = 16; // レイヤグループ 1・レイヤ 0
    const rec = (no, points) => ({ no, mode: 'length', value: `${no}`, detail: '', points, scale: 1, fixedScale: false, scaleText: 'S=1/1', color: 'red', height: 2500, time: Date.now() });
    const A0 = P(0, 0, 0), A1 = P(1000, 0, 0), B1 = P(1000, 500, 0);
    app.records = [
      rec(1, [A0, B1]),
      rec(2, [P(0, 0, late, 'center'), A1]),
      rec(3, [P(-1000, 0, late, 'center'), A1]),
      rec(4, [P(-5000, -5000, late, 'center'), P(-1000, 0, late, 'center')]),
      rec(5, [P(100, 100, 0, 'free'), P(200, 300, 0, 'free')]),
      rec(6, [P(300, 0, late, 'center'), A1]),
    ];
    app.nextRecordNo = 7;
    app.points = [P(-5000, -5000, late, 'center')];
    // 起点の覚え（1.5.3 で寸法線の位置ごとの起点から変えた。見分けの文字に名前を入れて、残ったものを数える）
    const mem = (name, origin, seq) => ({ ux: 1, uy: 0, offset: -seq * 100, group: 0, spans: [{ a: 0, b: 1, tag: name }], origin, seq });
    app.originMems = [mem('e2e-over', { x: 0, y: 0 }, 1), mem('e2e-lone', { x: -5000, y: -5000 }, 2), mem('e2e-dend', { x: -1000, y: 0 }, 3)];
    app.updateRecordsUi();
    window.__recKey = () => JSON.stringify(app.records.map((r) => ({ no: r.no, v: r.value, s: r.scale, t: r.scaleText, p: r.points.map((q) => [q.x, q.y, q.glayer, q.kind]) })));
    window.__recBefore = window.__recKey();
    // 読み直す前：記録の点のうち任意点以外は全部、同じ座標に吸い付く点がある
    const hit = (p) => { const g = app.snapIndex.query(p.x, p.y, 1e-6 * Math.max(1, Math.abs(p.x), Math.abs(p.y))); return g.kind !== 'free' && Math.hypot(g.x - p.x, g.y - p.y) < 1e-6 * Math.max(1, Math.abs(p.x), Math.abs(p.y)) + 1e-9; };
    return app.records.every((r) => r.points.every((p) => p.kind === 'free' || hit(p)));
  });
  check('1 記録 6 件・計測中の点・累進の起点 3 つを置けた（読み直す前はどの点にも吸い付く点がある）', made);

  // 2. 本当に読み直す：描画面を取り上げられて戻ったとき K が作れない（GPU のメモリ不足）
  await page.evaluate(() => {
    const P = WebGL2RenderingContext.prototype;
    window.__origGetError = P.getError;
    P.getError = function () { return this.OUT_OF_MEMORY; };
  });
  await page.evaluate(async () => {
    const gl = window.__jww.renderer.gl;
    const ext = gl.getExtension('WEBGL_lose_context');
    const c = gl.canvas;
    const lost = new Promise((r) => c.addEventListener('webglcontextlost', () => r(true), { once: true }));
    ext.loseContext();
    await lost;
    await new Promise((r) => setTimeout(r, 300));
    const back = new Promise((r) => c.addEventListener('webglcontextrestored', () => r(true), { once: true }));
    ext.restoreContext();
    await back;
    await new Promise((r) => setTimeout(r, 1500));
  });
  const ok2 = await settled();
  await page.waitForTimeout(1000);
  await page.evaluate(() => { WebGL2RenderingContext.prototype.getError = window.__origGetError; });
  const s2 = await page.evaluate(async () => {
    const app = window.__jww;
    const { segsOf } = await import('/src/render/segs.ts');
    const { stageEntries } = await import('/src/stagelog.ts');
    const sc = app.scene, R = segsOf(sc), q = new Float64Array(2);
    // 読み直した図面に、後ろの図形（レイヤグループ 1）の線分が 1 本でも残っているか
    let lateSegs = 0;
    for (let i = 0; i < R.count; i++) if (sc.entities.group[R.entity(i)] === 1) lateSegs++;
    // 表示している線分の中に、後ろの円の範囲（中心のまわり）にかかるものがあるか（あってはいけない）
    let loneShown = false;
    for (let i = 0; i < R.count && !loneShown; i++) for (const end of [false, true]) {
      R.pointOf(i, end, q);
      if (Math.hypot(q[0] + 1000, q[1]) < 300 || Math.hypot(q[0] + 5000, q[1] + 5000) < 600) loneShown = true;
    }
    const stages = stageEntries().slice(-40).map((e) => `${e.s}${e.a !== undefined ? `:${e.a}` : ''}`);
    return { ents: sc.entities.count, kinds: (() => { const m = {}; for (let i = 0; i < sc.entities.count; i++) { const k = sc.entities.kind?.[i]; m[k] = (m[k] ?? 0) + 1; } return m; })(), missing: JSON.stringify(sc.missing).slice(0, 400), lateEnts: (() => { let n = 0; for (let i = 0; i < sc.entities.count; i++) if (sc.entities.group[i] === 1) n++; return n; })(), segs: R.count, kPlan: sc.kPlan, method: app.renderer.lineMethod.method, causes: sc.missing?.causes ?? null, lateSegs, loneShown, stages, hint: document.getElementById('hint').textContent ?? '' };
  });
  if (process.env.I108_DEBUG) console.log('DBG', JSON.stringify({ ents: s2.ents, kinds: s2.kinds, lateEnts: s2.lateEnts, missing: s2.missing }));
  check('2 本当に読み直した（K が作れない → 線を描かない → K の予定なしで読み直す）', ok2 && s2.stages.some((x) => x.startsWith('m-over')) && s2.stages.some((x) => x.startsWith('m-reload')), s2.stages.slice(-14));
  check('2 読み直した図面は線分 500 万本まで・一部未表示（原因「線分」）・後ろの円 Co・Cn・Cf・Ce は 1 本も表示しない', !s2.kPlan && s2.segs <= 5_000_000 && (s2.causes ?? []).includes('lines') && s2.lateSegs === 0 && !s2.loneShown, { segs: s2.segs, kPlan: s2.kPlan, causes: s2.causes, lateSegs: s2.lateSegs, loneShown: s2.loneShown });

  // 3. 記録の当て直し
  const c = await page.evaluate(() => {
    const app = window.__jww;
    const before = { zoom: app.view.zoom, cx: app.view.cx, cy: app.view.cy };
    const focus = {};
    for (const no of [1, 2, 3, 4, 5, 6]) {
      app.focusRecord(no, false);
      focus[no] = app.focusNo;
      app.clearFocus();
    }
    const after = { zoom: app.view.zoom, cx: app.view.cx, cy: app.view.cy };
    const snapAt = (x, y) => { const g = app.snapIndex.query(x, y, 1e-6 * Math.max(1, Math.abs(x), Math.abs(y)) + 1e-9); return { kind: g.kind, x: g.x, y: g.y, glayer: g.glayer }; };
    return {
      n: app.records.length, outside: app.records.map((r) => !!r.outside), badges: app.recordBadges().map((b) => b.no),
      same: window.__recKey() === window.__recBefore, key: window.__recKey(),
      focus, viewSame: JSON.stringify(before) === JSON.stringify(after),
      points: app.points.length, origins: app.originMems.map((m) => m.spans[0].tag).sort(),
      snap00: snapAt(0, 0), snap10: snapAt(1000, 0), snap300: snapAt(300, 0), snapD: snapAt(-1000, 0), snapF: snapAt(-5000, -5000),
      list: [...document.querySelectorAll('#records-list li, #records li')].map((li) => li.textContent).slice(0, 8),
    };
  });
  console.log(`--  読み直したあとの吸着：(0,0) ${c.snap00.kind}・グループ ${c.snap00.glayer}／(1000,0) ${c.snap10.kind}／(300,0) ${c.snap300.kind}／(-1000,0) ${c.snapD.kind}／(-5000,-5000) ${c.snapF.kind}`);
  check('3 記録は 6 件とも残る', c.n === 6, c);
  check('3 記録の中身（点の座標・レイヤグループ・種類・値・縮尺）は 1 つも変わらない＝別の図形・別の位置へつなぎ直さない', c.same, { key: c.key });
  check('3 同じ座標に表示している図形 A の端がある（そこに吸い付く点がある）。その点は A のもの（レイヤグループ 0）', c.snap00.kind !== 'free' && c.snap00.x === 0 && c.snap00.y === 0 && c.snap10.kind !== 'free' && c.snap10.x === 1000 && c.snap10.y === 0, c);
  check('3 重ならない点（Cn・Cf の中心）には吸い付く点がない', c.snapD.kind === 'free' && c.snapF.kind === 'free', { d: c.snapD, f: c.snapF });
  check('3 ① ② ⑤ は図面に出る（② は消えた円 Co の中心だが、表示している A の端と同じ座標なのでその座標のまま）', !c.outside[0] && !c.outside[1] && !c.outside[4] && [1, 2, 5].every((n) => c.badges.includes(n)), c);
  check('3 ③ ④（重ならない点を含む）は一覧にだけ残り、図面に出ない・押しても図面を動かさない', c.outside[2] && c.outside[3] && !c.badges.includes(3) && !c.badges.includes(4) && c.focus[3] === null && c.focus[4] === null, c);
  console.log(`--  ⑥（消えた円 Ce の中心・A の線の途中）：${c.outside[5] ? '一覧にだけ残す' : '図面に出る（A の線の上の同じ座標）'}・(300,0) の吸い付き先 ${c.snap300.kind}`);
  check('3 ⑥ は、表示している A の線の上に同じ座標の吸い付き先があれば図面に出て、なければ一覧にだけ残る（どちらでも座標は変わらない）', c.outside[5] === (c.snap300.kind === 'free' || c.snap300.x !== 300 || c.snap300.y !== 0) && c.badges.includes(6) === !c.outside[5], { outside6: c.outside[5], snap300: c.snap300 });
  check('3 計測中の点（Cf の中心）は外す。累進の起点は A の端と同じ座標のものだけ残し、Cn・Cf の中心のものは外す', c.points === 0 && JSON.stringify(c.origins) === '["e2e-over"]', { points: c.points, origins: c.origins });
  check('3 記録を残したことと、一覧にだけ残した件数を知らせる', /計測の記録（6 件）と累進の状態は残しています/.test(s2.hint) && new RegExp(`うち ${c.outside.filter(Boolean).length} 件は表示できなくなった図形の計測`).test(s2.hint), s2.hint);
  check('エラー・落ちなし', errors.length === 0, errors.slice(0, 5));
} finally {
  await browser.close();
  await srv.close?.();
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${failures === 0 ? 'すべて OK' : `NG ${failures} 件`}（${((Date.now() - t0) / 1000).toFixed(0)} 秒）`);
process.exit(failures === 0 ? 0 : 1);
