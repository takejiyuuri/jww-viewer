// 段階 A-3（D-163）：M（線分の数の代わりに量の予算で止める。K で描く図面だけ）を、アプリの経路でブラウザで確かめる。
//   node tools/e2e-mdraw.mjs <100MB 級の図面 ...> [--far 遠い所の大きな図面] [--seq 150MB 195MB 195MB]
// 開発用の切り替え {"kDraw":true,"mDraw":true}（CPU 本命は既定 ON）で、
// 1. 100MB 級の図面を開く：K の予定で全部表示（欠けなし・一部未表示が出ない）・K で描く・描く線分の数が図面と同じ・
//    いちばん後ろの線分の端点に吸着する・画面に何か描かれている・GPU の線データが予算の中
// 2. 描画面を取り上げられて戻る：K を作り直して、読み直さずにそのまま（線分の数も同じ）
// 3. 描画面が戻ったときに K が作れない（GPU のメモリ不足）：今の描き方のデータは作らず、K の予定なしで読み直す
//    （線分 500 万本まで・一部未表示の警告と内訳・吸着は表示した線分だけ・知らせ）
// 4. 開いたときに K が作れない（GPU のメモリ不足・シェーダが作れない）：同じく K の予定なしで読み直す（同じ図面で繰り返さない）
// 5. 比べる検査の「K を止める」は、予算を超える図面では止めない（今の描き方のデータを作らない）
// 6. 原点から 1km 超で今の描き方の予算を超える図面：裏で K の予定なしで読み直し、線分 500 万本まで・一部未表示
// 7. 小さい図面：M を入れても開ける・欠けない・K で描く。M を切ると 100MB 級は今までどおり線分 500 万本で一部未表示
// 8. 続けて開く（--seq、150→195→195MB など）：毎回開ける・ページが落ちない・欠けの原因が表示と合う・JS のメモリ
// 図面の名前や中身は結果に出さない（数と時間だけ）
import { chromium, devices } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';
import { startServer } from './serve.mjs';
import { samplesDir } from './samples.mjs';

const args = process.argv.slice(2);
const take = (flag, n) => { const i = args.indexOf(flag); if (i < 0) return []; return args.splice(i, n + 1).slice(1); };
const far = take('--far', 1)[0] ?? null;
const seqArg = (() => { const i = args.indexOf('--seq'); if (i < 0) return []; const r = args.splice(i).slice(1); return r; })();
const bigs = args;
const small = fs.readdirSync(samplesDir).filter((f) => f.endsWith('.jww')).sort().map((f) => path.join(samplesDir, f));
const tag = (f) => `${(fs.statSync(f).size / 1e6).toFixed(0)}MB`;

const srv = await startServer({ port: 5371, host: false, quiet: true });
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--js-flags=--max-old-space-size=8192', '--enable-precise-memory-info'] });
const context = await browser.newContext({ ...devices['iPhone 14 Pro'], hasTouch: true });
let page = null;
const errors = [];
let failures = 0;
const check = (msg, ok, info) => {
  if (ok) console.log(`OK  ${msg}`);
  else { failures++; console.log(`NG  ${msg}`, info === undefined ? '' : JSON.stringify(info)); }
};
const t0 = Date.now();

/** 新しいページ（開発用の切り替えを入れて開き直す）。patch はページの読み込み前に入れる差し替え */
async function fresh(dev, patch = null) {
  if (page) await page.close();
  page = await context.newPage();
  page.on('console', (m) => { if (m.type() === 'error' && !/GL Driver|GPU stall/.test(m.text())) errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('crash', () => errors.push('crash'));
  if (patch) await page.addInitScript(patch);
  await page.goto(srv.url, { waitUntil: 'networkidle' });
  await page.evaluate((d) => {
    localStorage.clear();
    if (d) localStorage.setItem('jww-viewer:dev-stage5', JSON.stringify(d));
  }, dev);
  await page.reload({ waitUntil: 'networkidle' });
}
const settled = (name, ms = 300000) => page.waitForFunction((n) => document.getElementById('title')?.textContent === n && !window.__jww.active
  && document.getElementById('loading').classList.contains('hidden'), name, { timeout: ms, polling: 250 }).then(() => true, () => false);
async function open(file) {
  const t = Date.now();
  await page.setInputFiles('#file', file);
  const ok = await settled(path.basename(file));
  await page.waitForTimeout(800);
  return { ok, ms: Date.now() - t };
}
/** 表示中の図面の様子（数だけ） */
const look = () => page.evaluate(async () => {
  const app = window.__jww;
  const { segsOf } = await import('/src/render/segs.ts');
  const { stageEntries } = await import('/src/stagelog.ts');
  const sc = app.scene;
  const r = app.renderer;
  const out = {
    scene: !!sc, title: document.getElementById('title')?.textContent ?? '',
    segs: sc ? segsOf(sc).count : 0, phys: sc ? sc.linePos.length / 4 : 0, entities: sc?.entities.count ?? 0,
    kPlan: sc?.kPlan ?? false, dropped: sc?.kPlanDropped ?? null, causes: sc?.missing?.causes ?? null,
    badge: !document.getElementById('btn-missing').classList.contains('hidden'),
    method: r.lineMethod.method, fallback: r.lineMethod.fallback ?? null, kSegs: r.lineMethod.stats?.segments ?? null,
    kAlloc: r.lineMethod.stats?.allocBytes ?? null, overBudget: r.overBudget, lineCount: r.lineCount,
    hint: document.getElementById('hint').textContent ?? '',
    welcome: !document.getElementById('welcome').classList.contains('hidden'),
    stages: stageEntries().slice(-40).map((e) => `${e.s}${e.a !== undefined ? `:${e.a}` : ''}`),
    heapMB: Math.round((performance.memory?.usedJSHeapSize ?? 0) / 1e6),
    snap: null, snapFar: null,
  };
  if (sc && app.snapIndex) {
    // いちばん後ろの吸着する線分の端点（描いた線分の中）に吸着するか。吸着した線分は描く線分の中か
    const R = segsOf(sc);
    const p = new Float64Array(2);
    for (let i = R.count - 1; i >= Math.max(0, R.count - 100000); i--) {
      if (R.snap(i) === 0) continue;
      R.pointOf(i, false, p);
      const g = app.snapIndex.query(p[0], p[1], 0.5);
      const near = app.snapIndex.nearestLine(p[0], p[1], 0.5);
      out.snap = { i, kind: g.kind, err: Math.hypot(g.x - p[0], g.y - p[1]), nearIn: near.index >= 0 && near.index < R.count && R.entity(near.index) < sc.entities.count };
      break;
    }
  }
  return out;
});
const missingText = () => page.evaluate(() => { window.__jww.showMissing(); return document.getElementById('missing-panel').textContent ?? ''; });
const closeSheets = () => page.evaluate(() => window.__jww.openSheet(null));
const loseRestore = () => page.evaluate(async () => {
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
const blank = async () => {
  const shot = await page.locator('#gl').screenshot();
  return shot.length < 3000;
};
const nowCheck = (label, s, cause) => {
  check(`${label}：K の予定なしで読み直し、線分 500 万本まで・一部未表示（原因「${cause}」）・今の描き方で描く`,
    s.scene && !s.kPlan && s.segs <= 5_000_000 && s.segs >= 4_990_000 && s.badge && (s.causes ?? []).includes(cause) && s.method === 'lines' && s.overBudget === null,
    { segs: s.segs, kPlan: s.kPlan, causes: s.causes, badge: s.badge, method: s.method, fallback: s.fallback });
  check(`${label}：吸着は表示した線分だけ（いちばん後ろの線分の端の点に吸着）`, s.snap && s.snap.kind !== 'free' && s.snap.err < 1e-3 && s.snap.nearIn, s.snap);
};

// ---------------- 1〜5：100MB 級 ----------------
for (const f of bigs) {
  const name = path.basename(f);
  const T = tag(f);
  await fresh({ kDraw: true, mDraw: true });
  const o = await open(f);
  const s = await look();
  console.log(`--  ${T}：開く ${(o.ms / 1000).toFixed(1)} 秒（swiftshader）・描く線分 ${s.segs.toLocaleString()}（実 ${s.phys.toLocaleString()}）・図形 ${s.entities.toLocaleString()}・GPU 確保 ${s.kAlloc ? (s.kAlloc / 1e6).toFixed(1) : '-'}MB・JS ${s.heapMB}MB・原因 ${JSON.stringify(s.causes)}`);
  check(`1 ${T}：M で開ける`, o.ok && s.scene, { ok: o.ok, title: s.title === name });
  check(`1 ${T}：K の予定で読み、K で描く（描く線分の数が図面と同じ、GPU 確保が予算の中）`,
    s.kPlan && s.method === 'k' && s.kSegs === s.segs && s.kAlloc <= 140_000_000 && s.stages.includes('m-plan:1'), { kPlan: s.kPlan, method: s.method, kSegs: s.kSegs, segs: s.segs, kAlloc: s.kAlloc });
  if (s.causes === null) check(`1 ${T}：全部表示（一部未表示が出ない）`, !s.badge, s);
  else {
    const txt = await missingText();
    await closeSheets();
    check(`1 ${T}：一部未表示なら、原因は予算か図形の上限で、内訳にも同じ原因が出る（${s.causes.join('・')}）`,
      s.badge && !s.causes.includes('lines') && (s.causes.includes('budget') ? /予算/.test(txt) : true) && (s.causes.includes('entities') ? /部品/.test(txt) || /図形/.test(txt) : true), { causes: s.causes, txt: txt.slice(0, 200) });
  }
  // 円の線分の継ぎ目は端点ではないので「線の上」に吸着する（単精度の位置との差は 1e-3 mm 未満）
  check(`1 ${T}：いちばん後ろの線分の端の点に吸着し、吸着した線分は描く線分の中`, s.snap && s.snap.kind !== 'free' && s.snap.err < 1e-3 && s.snap.nearIn, s.snap);
  check(`1 ${T}：画面に何か描かれている`, !(await blank()));

  // 2. 描画面を取り上げられて戻る
  await loseRestore();
  const s2 = await look();
  check(`2 ${T}：描画面が戻ると K を作り直し、読み直さない（線分の数も同じ）`, s2.method === 'k' && s2.segs === s.segs && s2.kPlan && !s2.stages.includes('m-reload:' + Math.round(fs.statSync(f).size / 1048576)) && !s2.stages.some((x) => x.startsWith('m-over')), { method: s2.method, segs: s2.segs, st: s2.stages.slice(-8) });

  // 5. 比べる検査の「K を止める」
  const p5 = await page.evaluate(() => {
    const app = window.__jww, r = app.renderer;
    r.kPaused = true;
    r.setScene(app.scene);
    const out = { method: r.lineMethod.method, refused: r.pauseRefused, lineCount: r.lineCount };
    r.kPaused = false;
    r.setScene(app.scene);
    app.requestDraw(true);
    return out;
  });
  if (s.segs > 5_000_000) check(`5 ${T}：予算を超える図面は、比べる検査の間も K のまま（今の描き方のデータを作らない）`, p5.method === 'k' && p5.refused && p5.lineCount === 0, p5);

  // 3. 描画面が戻ったときに K が作れない（GPU のメモリ不足）
  if (s.segs > 5_000_000) {
    // I-108（D-165）：計測の記録を 3 つ（① 前のほうの図形だけ ② 後ろのほうの図形（読み直すと表示しない）を含む ③ 任意点だけ）と、
    // 計測中の点（後ろのほうの図形）を置いておく
    const made = await page.evaluate(async () => {
      const app = window.__jww;
      const { segsOf } = await import('/src/render/segs.ts');
      const sc = app.scene, R = segsOf(sc), p = new Float64Array(2);
      const snapAt = (from, step) => {
        for (let i = from; i >= 0 && i < R.count; i += step) {
          if (R.snap(i) === 0) continue;
          R.pointOf(i, false, p);
          const g = app.snapIndex.query(p[0], p[1], 0.5);
          if (g.kind === 'endpoint') return { x: g.x, y: g.y, glayer: g.glayer, kind: g.kind, scale: null };
        }
        return null;
      };
      const a = snapAt(0, 1), b = snapAt(1000, 1), late = snapAt(R.count - 1, -1);
      const rec = (no, points) => ({ no, mode: 'length', value: `${no}`, detail: '', points, scale: 1, fixedScale: false, scaleText: 'S=1/1', color: 'red', height: 2500, time: Date.now() });
      app.records = [rec(1, [a, b]), rec(2, [a, late]), rec(3, [{ x: a.x + 1, y: a.y + 1, glayer: 0, kind: 'free', scale: null }, { x: a.x + 2, y: a.y + 3, glayer: 0, kind: 'free', scale: null }])];
      app.nextRecordNo = 4;
      app.points = [late];
      // 累進の起点の覚え（1.5.3：見分けの文字に名前を入れる）：前のほうの図形の上と、後ろのほうの図形の上
      const mem = (name, o, seq) => ({ ux: 1, uy: 0, offset: -seq * 100, group: 0, spans: [{ a: 0, b: 1, tag: name }], origin: { x: o.x, y: o.y }, seq });
      app.originMems = [mem('e2e-early', a, 1), mem('e2e-late', late, 2)];
      app.updateRecordsUi();
      window.__late = late;
      // I-108（D-195）：読み直す前の記録の中身（点の座標・レイヤグループ・種類・値・縮尺）。読み直しても 1 つも変わらない（別の図形・別の場所へつなぎ直さない）こと
      window.__recKey = () => JSON.stringify(app.records.map((r) => ({ no: r.no, v: r.value, s: r.scale, t: r.scaleText, p: r.points.map((q) => [q.x, q.y, q.glayer, q.kind]) })));
      window.__recBefore = window.__recKey();
      return !!(a && b && late);
    });
    check(`3 ${T}：計測の記録を置けた（前のほうの図形・後ろのほうの図形・任意点）`, made);
    await page.evaluate(() => {
      const P = WebGL2RenderingContext.prototype;
      window.__origGetError = P.getError;
      P.getError = function () { return this.OUT_OF_MEMORY; };
    });
    await loseRestore();
    const ok3 = await settled(name);
    await page.waitForTimeout(1000);
    const s3 = await look();
    await page.evaluate(() => { WebGL2RenderingContext.prototype.getError = window.__origGetError; });
    check(`3 ${T}：描画面が戻って K が作れないと、線を描かない（m-over）→ 読み直す（m-reload）`, ok3 && s3.stages.some((x) => x.startsWith('m-over')) && s3.stages.some((x) => x.startsWith('m-reload')), s3.stages.slice(-14));
    nowCheck(`3 ${T}`, s3, 'lines');
    check(`3 ${T}：読み直したことを知らせる`, /扱える量まで読み直しました/.test(s3.hint), s3.hint);
    const txt = await missingText();
    await closeSheets();
    check(`3 ${T}：一部未表示の内訳に線分の上限の原因が出る`, /線分/.test(txt), txt.slice(0, 160));
    check(`3 ${T}：画面に何か描かれている`, !(await blank()));
    // I-108（D-165）：読み直しても計測の記録は消えない。表示しなくなった図形に乗った記録は一覧にだけ残し、図面の上に出さない
    const c3 = await page.evaluate(async () => {
      const app = window.__jww;
      // 後ろのほうの図形の端の点が、読み直した図面のどれかの線分の端と重なるか（同じ図形を重ねて並べた図面では重なることがある）。
      // 重なれば表示している図形の上の点なので、記録はそのまま図面に出るのが正しい
      const { segsOf } = await import('/src/render/segs.ts');
      const R = segsOf(app.scene), q = new Float64Array(2), L = window.__late;
      const eps = 1e-6 * Math.max(1, Math.abs(L.x), Math.abs(L.y));
      let lateShown = false;
      for (let i = 0; i < R.count && !lateShown; i++) {
        for (const end of [false, true]) {
          R.pointOf(i, end, q);
          if (Math.abs(q[0] - L.x) <= eps && Math.abs(q[1] - L.y) <= eps) { lateShown = true; break; }
        }
      }
      const before = app.view.zoom;
      app.focusRecord(2, false);
      const after2 = { focus: app.focusNo, zoom: app.view.zoom };
      app.focusRecord(1, false);
      const after1 = app.focusNo;
      app.clearFocus();
      return {
        n: app.records.length, outside: app.records.map((r) => !!r.outside), points: app.points.length,
        badges: app.recordBadges().map((b) => b.no), after2, before, after1,
        early: app.originMems.some((m) => m.spans[0].tag === 'e2e-early'), late: app.originMems.some((m) => m.spans[0].tag === 'e2e-late'), lateShown,
        same: window.__recKey() === window.__recBefore,
        // 重なる場合：後ろのほうの図形の点に、表示している図形の吸着点が同じ座標にある（そこに吸い付く）
        snapLate: (() => { const g = app.snapIndex.query(L.x, L.y, 1e-6 * Math.max(1, Math.abs(L.x), Math.abs(L.y)) + 1e-9); return g.kind !== 'free' && g.x === L.x && g.y === L.y; })(),
      };
    });
    check(`3 ${T}：読み直しても計測の記録は 3 件とも残る（I-108）`, c3.n === 3, c3);
    check(`3 ${T}：記録の中身（点の座標・レイヤグループ・種類・値・縮尺）は読み直しても 1 つも変わらない＝別の図形・別の場所へつなぎ直さない（I-108、D-195）`, c3.same, c3);
    if (c3.lateShown) check(`3 ${T}：同じ座標に表示している別の図形が重なる：その座標に吸い付く点があり、記録 ② はその座標のまま図面に出る（I-108 重なり、D-195）`, c3.snapLate && !c3.outside[1], c3);
    if (c3.lateShown) {
      console.log(`--  3 ${T}：後ろのほうの図形の端の点が、読み直した図面の線分の端と重なる（表示している図形の上）ので、記録 ② はそのまま図面に出るのが正しい`);
      check(`3 ${T}：表示している図形の上の記録は 3 件とも図面に出る・計測中の点と起点も残る`,
        JSON.stringify(c3.outside) === '[false,false,false]' && JSON.stringify(c3.badges) === '[1,2,3]' && c3.after2.focus === 2 && c3.after1 === 1 && c3.points === 1 && c3.early && c3.late, c3);
      check(`3 ${T}：記録を残したことを知らせ、一覧にだけ残した記録はない`, /計測の記録（3 件）と累進の状態は残しています/.test(s3.hint) && !/うち \d+ 件は表示できなくなった/.test(s3.hint), s3.hint);
    } else {
      check(`3 ${T}：表示しなくなった図形に乗った記録（②）だけ「表示していない図形の計測」になり、図面の上に出ない・押しても図面を動かさない`,
        JSON.stringify(c3.outside) === '[false,true,false]' && JSON.stringify(c3.badges) === '[1,3]' && c3.after2.focus === null && c3.after2.zoom === c3.before && c3.after1 === 1, c3);
      check(`3 ${T}：表示しなくなった図形の上の計測中の点・累進の起点は外し、表示している図形の上の起点は残す`, c3.points === 0 && c3.early && !c3.late, c3);
      check(`3 ${T}：記録を残したことと、一覧にだけ残した件数を知らせる`, /計測の記録（3 件）と累進の状態は残しています/.test(s3.hint) && /うち 1 件は表示できなくなった図形の計測/.test(s3.hint), s3.hint);
    }
  }
}

// 4. 開いたときに K が作れない
if (bigs.length) {
  const f = bigs.find((x) => fs.statSync(x).size > 100e6) ?? bigs[0];
  const name = path.basename(f), T = tag(f);
  const oom = () => {
    const P = WebGL2RenderingContext.prototype;
    const o = P.getError;
    P.getError = function () { return window.__noOOM ? o.call(this) : this.OUT_OF_MEMORY; };
  };
  await fresh({ kDraw: true, mDraw: true }, oom);
  const o = await open(f);
  await page.waitForTimeout(1500);
  const s = await look();
  if (s.segs <= 5_000_000 && s.kPlan) {
    console.log(`--  4 ${T}：この図面は今の描き方の予算の中（K が作れなければ今の描き方で描くだけ）`);
  } else {
    check(`4 ${T}：開いたときに K が作れない（GPU のメモリ不足）と、K の予定なしで読み直して開ける`, o.ok && s.stages.some((x) => x.startsWith('m-over')) && s.stages.some((x) => x.startsWith('m-reload')), s.stages.slice(-16));
    nowCheck(`4 ${T}（メモリ不足）`, s, 'lines');
    check(`4 ${T}：読み直しは 1 回だけ（同じ図面で繰り返さない）`, s.stages.filter((x) => x.startsWith('m-reload')).length === 1, s.stages.slice(-16));
  }
  const shader = () => {
    const P = WebGL2RenderingContext.prototype;
    const o = P.getProgramParameter;
    const src = P.shaderSource;
    // K のシェーダ（曲線の表を読む頂点シェーダ）だけ、つなぐのに失敗させる
    P.shaderSource = function (sh, s) { if (/uRuns/.test(s)) window.__kShader = sh; return src.call(this, sh, s); };
    const att = P.attachShader;
    P.attachShader = function (prog, sh) { if (sh === window.__kShader) window.__kProg = prog; return att.call(this, prog, sh); };
    P.getProgramParameter = function (prog, pname) { return pname === this.LINK_STATUS && prog === window.__kProg ? false : o.call(this, prog, pname); };
  };
  await fresh({ kDraw: true, mDraw: true }, shader);
  const o2 = await open(f);
  await page.waitForTimeout(1500);
  const s2 = await look();
  if (!(s2.segs <= 5_000_000 && s2.kPlan)) {
    check(`4 ${T}：K のシェーダが作れないと、K の予定なしで読み直して開ける`, o2.ok && s2.stages.some((x) => x.startsWith('m-over')) && s2.stages.some((x) => x.startsWith('m-reload')), s2.stages.slice(-16));
    nowCheck(`4 ${T}（シェーダ）`, s2, 'lines');
  }
}

// 6. 原点から 1km 超で予算を超える
if (far) {
  await fresh({ kDraw: true, mDraw: true });
  const o = await open(far);
  const s = await look();
  check('6 1km 超で予算を超える図面：裏で K の予定なしに読み直し（m-far）、今の描き方で描く', o.ok && s.dropped === 'far' && s.stages.includes('m-far') && s.method === 'lines' && s.fallback === 'far', { dropped: s.dropped, method: s.method, fallback: s.fallback });
  nowCheck('6 1km 超', s, 'lines');
}

// 9. 確認用ビルドの「動かす速さを測る」（D-165）：いまの描き方（K）のまま測り、余分なデータを作らず、元の表示に戻す。
//    swiftshader では 100MB 級の 1 こまが数秒かかるので、ここでは円のある小さい図面で働きだけを確かめる（速さは iPhone で測る）
async function speedCheck(T) {
  // MDRAW_CULLMIN=本数 で B-1 を使う線分の下限を下げて測る（B-1 の「全部描いた」の数え方を小さい図面で確かめるとき）
  const sp = await page.evaluate(async (cullMin) => {
    const app = window.__jww;
    const { runSpeedCheck, speedReportText } = await import('/src/mcheck.ts');
    const { drawTune } = await import('/src/render/renderer.ts');
    const min0 = drawTune.cullMinSegs;
    if (cullMin) drawTune.cullMinSegs = cullMin;
    const { K2Control } = await import('/src/kcheck2.ts');
    const sc = app.scene, before = { ...app.view }, m0 = app.renderer.lineMethod.method;
    // D-179（I-113）：測る倍率がアプリの全体表示と合っているか。描いた倍率を全部記録する（拡大鏡は別の関数なので入らない）
    const zs = [], R = app.renderer, draw0 = R.draw;
    R.draw = function (v, d) { zs.push(v.zoom); return draw0.call(this, v, d); };
    const r = await runSpeedCheck({ scene: sc, renderer: app.renderer, view: { ...app.view }, dpr: app.dpr, width: app.cssW, height: app.cssH, frames: 8, current: () => app.scene === sc }, new K2Control());
    R.draw = draw0;
    drawTune.cullMinSegs = min0;
    app.requestDraw(true);
    // アプリ自身の描き直し（いまの表示の倍率）は除く。測る側の「全体」＝測る側でいちばん小さい倍率
    const mine = zs.filter((z) => z !== before.zoom);
    const zmin = Math.min(...mine);
    // 測る側は全部の図形の範囲（scene.bounds）、アプリの全体表示は離れた所の図形を除いた範囲（scene.fitBounds）で決める。
    // 範囲の決め方の違いで比がずれるので、測る側の倍率を「アプリと同じ範囲で合わせたら」に直して比べる。
    // 測る側の倍率そのものが決めた式（画面いっぱいの 94%、デバイスの画素）どおりかも見る（I-113 の画素の比の取り違えを逃さない）
    const fitTo = (b) => Math.min((app.cssW * app.dpr) / Math.max(1e-9, b.maxX - b.minX), (app.cssH * app.dpr) / Math.max(1e-9, b.maxY - b.minY)) * 0.94;
    const all = fitTo(sc.bounds), seen = fitTo(sc.fitBounds ?? sc.bounds);
    const zoom = { fit: before.zoom, zmin, raw: zmin / before.zoom, formula: zmin / all, ratio: (zmin * (seen / all)) / before.zoom, dpr: app.dpr, levels: [...new Set(mine.map((z) => Math.round((z / zmin) * 1000) / 1000))].filter((x) => [1, 2, 4, 8, 16].includes(x)) };
    return { zoom, r, text: speedReportText(r), same: app.scene === sc && app.view.cx === before.cx && app.view.zoom === before.zoom, m0, after: app.renderer.lineMethod.method };
  }, Number(process.env.MDRAW_CULLMIN ?? 0));
  check(`9 ${T}：動かす速さを測る（K のまま 8 つの動き＋計測中 2 つ・止めた所・B-0 の内訳・B-1/B-2 の比べ、エラーなし、表示と描き方はそのまま）`,
    !sp.r.error && !sp.r.stopped && sp.r.gestures.length === 10 && sp.r.parts.length === 3 && sp.r.modes.length >= 2 && sp.r.still.max > 0 && sp.m0 === 'k' && /K（円を GPU で描く）/.test(sp.text) && sp.same && sp.after === 'k', sp.r);
  console.log('--  ' + sp.text.split('\n').slice(1, 9).join(' ／ '));
  // 全体＝アプリの全体表示とほぼ同じ（アプリは上下のバーを避けるので少し小さい：比 0.95〜1.35。図形の範囲の決め方の違いは直してから比べる）。ビルド36 までは画素の比 3 で 1/3 だった
  console.log(`--  倍率：アプリの全体 ${sp.zoom.fit.toPrecision(4)}・測った全体 ${sp.zoom.zmin.toPrecision(4)}（比 ${sp.zoom.raw.toFixed(3)}、同じ範囲に直すと ${sp.zoom.ratio.toFixed(3)}、決めた式との比 ${sp.zoom.formula.toFixed(6)}、画素の比 ${sp.zoom.dpr}）、全体の何倍で移動・拡大したか ${sp.zoom.levels.join('・')}`);
  check(`9 ${T}：測る「全体」がアプリの全体表示とほぼ同じ倍率（画素の比 ${sp.zoom.dpr}）、2・4・8・16 倍もその倍数`, Math.abs(sp.zoom.formula - 1) < 1e-9 && sp.zoom.ratio >= 0.95 && sp.zoom.ratio <= 1.35 && [1, 2, 4, 8, 16].every((x) => sp.zoom.levels.includes(x)), sp.zoom);
  // D-179：動きごとに 33ms 超・100ms 超のこま数、B-1 を使う描き方では全部描いたこま数も出す
  const gAll = sp.r.modes.flatMap((m) => m.gestures.map((g) => ({ m: m.key, ...g })));
  check(`9 ${T}：動きごとに 33ms 超・100ms 超のこま数（B-1 では全部描いたこま数も）が出る`,
    gAll.length > 0 && gAll.every((g) => g.n > 0 && g.over33 >= g.over100 && g.over33 <= g.n && (g.m.startsWith('now') ? g.full === null : g.full >= 0 && g.full <= g.n))
    && /33ms超 \d+\/\d+・100ms超 \d+\/\d+・全部描いた \d+/.test(sp.text), gAll.slice(0, 4));
  console.log('--  ' + sp.text.split('\n').filter((l) => /全部描いた/.test(l)).slice(0, 10).join(' ／ '));
  check(`9 ${T}：測ったあとも画面に何か描かれている`, !(await blank()));
  // D-177：B-0 の追加の行（拡大鏡の内訳・線の種類・太さ・画素数・MSAA）と、測った順番・最初と最後の同じ 1 こま
  const rows = sp.r.parts.flatMap((p) => p.rows.map((x) => x.label));
  const want = ['拡大鏡だけ・全部の線（表なし）', '拡大鏡だけ・1 画素だけ塗る（頂点の計算の重さ）', '円・円弧だけ（線だけ）', '直線（実線）だけ', '破線・点線（直線）だけ', '線の太さを 1 画素に（線だけ）', '画素を 1/4 に（同じ見え方を縦横半分で、線だけ）', '縦横半分の別の描画先・MSAA なし（線だけ）', '縦横半分の別の描画先・MSAA あり（線だけ）'];
  check(`9 ${T}：B-0 の追加の行がそろう（拡大鏡の内訳・線の種類・太さ・画素数・MSAA）`, want.every((w) => rows.filter((x) => x === w).length === 3), want.filter((w) => rows.filter((x) => x === w).length !== 3));
  check(`9 ${T}：測った順番と、最初と最後の同じ 1 こまが出る`, sp.r.order.some((x) => x.startsWith('同じ 1 こま')) && sp.r.order.length >= 4, sp.r.order);
  // D-182：アプリの今の方式（M-1〜M-3・円の細かい描き直しも）で最初と最後に測る・方式の名前・表ができる前と後・MSAA
  const acts = sp.r.modes.filter((m) => m.key.startsWith('actual'));
  check(`9 ${T}：D-182 アプリの今の方式で最初と最後に測り、方式の名前・拡大鏡の表ができる前と後・MSAA が出る`,
    sp.r.modes[0].key === 'actual-1' && sp.r.modes.at(-1).key === 'actual-2' && acts.length === 2 && sp.r.modes.every((m) => m.methods.length > 0)
    && sp.r.modes.every((m) => m.gestures.filter((g) => g.how).every((g) => g.pre.n + g.post.n + g.how.off === g.n && g.how.own + g.how.share + g.how.finish + g.how.full + g.how.off + (g.how.reuse ?? 0) === g.n))
    && /方式：/.test(sp.text) && /拡大鏡の表ができる前|拡大鏡は表を使わない/.test(sp.text) && /MSAA/.test(sp.text), sp.r.modes.map((m) => [m.key, m.methods]));
  console.log('--  ' + sp.text.split('\n').filter((l) => /方式：|拡大鏡の表ができる前|拡大鏡は表を使わない/.test(l)).slice(0, 6).join(' ／ '));
  // D-177：計測中の拡大鏡の方式の比べ（8 つの方式 × 全体・16 倍 × 指の速さ 3 通り）。表示と切り替えは元に戻る
  const mg = await page.evaluate(async () => {
    const app = window.__jww;
    const { runMagCheck, magReportText } = await import('/src/mcheck.ts');
    const { K2Control } = await import('/src/kcheck2.ts');
    const { drawTune } = await import('/src/render/renderer.ts');
    const sc = app.scene, before = { ...app.view }, sw0 = app.renderer.swOverride, pad0 = drawTune.magPad;
    const r = await runMagCheck({ scene: sc, renderer: app.renderer, view: { ...app.view }, dpr: app.dpr, width: app.cssW, height: app.cssH, frames: 12, current: () => app.scene === sc }, new K2Control());
    app.requestDraw(true);
    return { r, text: magReportText(r), same: app.scene === sc && app.view.cx === before.cx && app.view.zoom === before.zoom, swBack: app.renderer.swOverride === sw0 && drawTune.magPad === pad0 };
  });
  check(`9 ${T}：計測中の拡大鏡の方式を比べる（8 方式 × 6 つの動き、エラーなし、表示と切り替えは元のまま）`,
    !mg.r.error && !mg.r.stopped && mg.r.modes.length === 8 && mg.r.modes.every((m) => m.gestures.length === 6 && m.gestures.every((x) => x.frames.max > 0)) && mg.same && mg.swBack, { error: mg.r.error, stopped: mg.r.stopped, n: mg.r.modes.length });
  console.log('--  ' + mg.text.split('\n').slice(0, 6).join(' ／ '));
}

// 7. 小さい図面
{
  await fresh({ kDraw: true, mDraw: true });
  let good = 0, speedDone = false;
  const bad = [];
  for (const f of small) {
    const o = await open(f);
    const s = await look();
    // 円・円弧の無い図面（持たない円が無い）は K を使わず今の描き方（今までと同じ）
    if (o.ok && s.kPlan && !s.badge && s.causes === null && (s.method === 'k' || s.fallback === 'not-lazy')) good++;
    // MDRAW_SPEED_AT=名前の一部 で、速さを測る図面を選べる（B-1 を使う大きさの図面で確かめるとき）
    const want = process.env.MDRAW_SPEED_AT;
    if (o.ok && s.method === 'k' && !speedDone && (!want || path.basename(f).includes(want))) { speedDone = true; await speedCheck(`小さい図面 ${small.indexOf(f)}`); }
    else bad.push({ f: small.indexOf(f), ok: o.ok, kPlan: s.kPlan, method: s.method, fallback: s.fallback, causes: s.causes });
  }
  check(`7 小さい図面 ${small.length} 枚：M を入れても開け、欠けず、K の予定で K で描く（円・円弧の無い図面は今の描き方）`, good === small.length, bad);
  check('9 円のある小さい図面で、動かす速さを測れた', speedDone);
  if (bigs.length) {
    const f = bigs.find((x) => fs.statSync(x).size > 100e6) ?? bigs[0];
    // 確認用ビルド（M が既定 ON）でも M を切った形を確かめられるよう、M を切ることを明示する
    await fresh({ kDraw: true, mDraw: false });
    await open(f);
    const s = await look();
    check(`7 M を切ると（K だけ）、今までどおり K の予定なしで読む（線分 500 万本まで）`, !s.kPlan && s.segs <= 5_000_000 && s.stages.includes('m-plan:0'), { kPlan: s.kPlan, segs: s.segs });
  }
}

// 8. 続けて開く
if (seqArg.length) {
  await fresh({ kDraw: true, mDraw: true });
  const rows = [];
  for (const f of seqArg) {
    const o = await open(f);
    const s = await look();
    let txt = '';
    if (s.badge) { txt = await missingText(); await closeSheets(); }
    rows.push({ T: tag(f), ok: o.ok, sec: +(o.ms / 1000).toFixed(1), segs: s.segs, ent: s.entities, causes: s.causes, method: s.method, heapMB: s.heapMB, kAllocMB: s.kAlloc ? +(s.kAlloc / 1e6).toFixed(1) : null });
    const causeTextOk = !s.causes || s.causes.every((c) => (c === 'budget' ? /予算/.test(txt) : c === 'entitiesHard' ? /安全のための上限/.test(txt) : c === 'lines' ? /線分/.test(txt) : true));
    check(`8 続けて開く ${tag(f)}：開ける・K の予定で読む・K なら GPU 確保が予算の中（円が無ければ今の描き方で 500 万本まで）・欠けの原因が内訳と合う`,
      o.ok && s.scene && s.kPlan && (s.method === 'k' ? s.kAlloc <= 140_000_000 : s.segs <= 5_000_000 && s.fallback === 'not-lazy') && causeTextOk && s.badge === !!s.causes, { ...rows.at(-1), badge: s.badge, txt: txt.slice(0, 120) });
    check(`8 続けて開く ${tag(f)}：吸着は表示した線分だけ`, s.snap && s.snap.kind !== 'free' && s.snap.nearIn, s.snap);
  }
  console.log('--  続けて開く：' + rows.map((r) => `${r.T} ${r.sec}秒 線分${(r.segs / 1e6).toFixed(2)}百万 図形${(r.ent / 1e6).toFixed(2)}百万 ${r.causes ? `欠け(${r.causes.join('・')})` : '欠けなし'} GPU確保${r.kAllocMB}MB JS${r.heapMB}MB`).join(' → '));
}

// 3c. I-108 の重なり（D-195）：読み直して表示しなくなった図形の点が、表示している別の図形の点と同じ座標にある場合。
// 読み直しの当て直し（applyNoKCarry）は記録の点の座標だけで決めるので、100MB 級を読み直さなくても、表示中の図面に当て直せば同じ判断になる。
// ① 表示している図形の端の点 ② 同じ座標の点を「別の図形（別のレイヤグループ）から取った点」として ③ どの吸着点とも重ならない点（表示しなくなった図形だけの点）
{
  const f = small.find((x) => /jitsumu2/.test(x)) ?? small[0];
  await fresh(null);
  const o3 = await open(f);
  const c = await page.evaluate(async () => {
    const app = window.__jww;
    const { segsOf } = await import('/src/render/segs.ts');
    const R = segsOf(app.scene), p = new Float64Array(2);
    const ends = [];
    for (let i = 0; i < R.count && ends.length < 2; i += 97) {
      if (R.snap(i) === 0) continue;
      R.pointOf(i, false, p);
      const g = app.snapIndex.query(p[0], p[1], 0.5);
      if (g.kind === 'endpoint' && !ends.some((e) => e.x === g.x && e.y === g.y)) ends.push({ x: g.x, y: g.y, glayer: g.glayer, kind: g.kind, scale: null });
    }
    const [a, b] = ends;
    // ② b と同じ座標・別のレイヤグループ（重なる別の図形から取った点のつもり）
    const over = { x: b.x, y: b.y, glayer: (b.glayer + 1) % 16, kind: 'endpoint', scale: null };
    // ③ 近くに吸着する点が無い所（1 mm ずつずらして探す）
    let lone = null;
    for (let k = 1; k < 200 && !lone; k++) {
      const q = { x: a.x + k * 0.73, y: a.y + k * 0.41 };
      const g = app.snapIndex.query(q.x, q.y, 1e-3);
      if (g.kind === 'free') lone = { ...q, glayer: a.glayer, kind: 'endpoint', scale: null };
    }
    const rec = (no, points) => ({ no, mode: 'length', value: `${no}`, detail: '', points, scale: 1, fixedScale: false, scaleText: 'S=1/1', color: 'red', height: 2500, time: Date.now() });
    app.records = [rec(1, [a, b]), rec(2, [a, over]), rec(3, [a, lone])];
    app.nextRecordNo = 4;
    app.points = [over];
    const mem = (name, o, seq) => ({ ux: 1, uy: 0, offset: -seq * 100, group: 0, spans: [{ a: 0, b: 1, tag: name }], origin: { x: o.x, y: o.y }, seq });
    app.originMems = [mem('e2e-over', over, 1), mem('e2e-lone', lone, 2)];
    const key = () => JSON.stringify(app.records.map((r) => ({ no: r.no, v: r.value, s: r.scale, t: r.scaleText, p: r.points.map((q) => [q.x, q.y, q.glayer, q.kind]) })));
    const before = key();
    const carry = app.carryForNoK(app.scene, app.info, null);
    const notes = app.applyNoKCarry(carry, app.scene, app.snapIndex);
    const g2 = app.snapIndex.query(over.x, over.y, 1e-6 * Math.max(1, Math.abs(over.x), Math.abs(over.y)));
    return {
      found: !!(a && b && lone), same: key() === before, outside: app.records.map((r) => !!r.outside), badges: app.recordBadges().map((x) => x.no),
      points: app.points.length, over: app.originMems.some((m) => m.spans[0].tag === 'e2e-over'), lone: app.originMems.some((m) => m.spans[0].tag === 'e2e-lone'),
      snapOver: g2.kind !== 'free' && g2.x === over.x && g2.y === over.y, notes,
    };
  });
  check('3c 重なり：記録を置けた（表示している点・同じ座標の別の図形の点・吸着点の無い点）', o3.ok && c.found, c);
  check('3c 重なり：当て直しても記録の中身（点の座標・レイヤグループ・種類・値・縮尺）は 1 つも変わらない（I-108、D-195）', c.same, c);
  check('3c 重なり：同じ座標に表示している別の図形がある記録 ② は、その座標のまま図面に出る（そこに吸い付く点がある）', c.snapOver && c.outside[1] === false && c.badges.includes(2), c);
  check('3c 重なり：どの図形とも重ならない記録 ③ だけ一覧にだけ残り、図面に出ない', JSON.stringify(c.outside) === '[false,false,true]' && JSON.stringify(c.badges) === '[1,2]', c);
  check('3c 重なり：同じ座標の計測中の点・起点は残し、重ならない起点は外す', c.points === 1 && c.over && !c.lone, c);
}

check('ページのエラー・落ちなし', errors.length === 0, errors.slice(0, 5));
console.log(`\n${Math.round((Date.now() - t0) / 1000)} 秒`);
console.log(failures ? `${failures} 件の NG` : 'すべて OK');
await browser.close();
await srv.close?.();
process.exit(failures ? 1 : 0);
