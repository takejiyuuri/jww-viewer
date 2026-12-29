// こわれた図面への対応（年末開発強化 作業4 の試作、既定は切）を、アプリの画面で確かめる。
//   node tools/e2e-damage.mjs [画面の写しを置くフォルダ]
// 図面はその場で組み立てる（tools/jww-synth.mjs）。切り替えは開発用の記録（{"damage":true}）で入れる
//   1. 切：こわれた図形のある図面も、途中で切れた図面も、今までどおり（知らせなし・開けないだけ）
//   2・3. 入：こわれた図形のある図面・途中で切れた図面は、案内が出て「読めた所だけ見る」を押すまで開かない（D-218）。
//      開くと「図面の一部だけです」がずっと出る。前の図面とその計測の記録は、押すまで残る
//   4. 入：「読めた所だけ」の図面で測れるのは、縮尺と位置を確かめられた図形だけ
//   5. 入：計測の記録とコピーに「図面の一部だけを表示して計測」と書く
//   6・7. 入：「読めた所だけ」の図面は、最近開いた図面にも前回の図面にも入らない。前から残っていた図面も、起動時に勝手に開かない
import { chromium, devices } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { startServer } from './serve.mjs';
import { makeJww } from './jww-synth.mjs';

const shots = process.argv[2] ? path.resolve(process.argv[2]) : null;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-damage-'));
const put = (name, bytes) => { const f = path.join(dir, name); fs.writeFileSync(f, bytes); return f; };
const N = NaN;
const room = (more = {}) => {
  const dims = [0, 1000, 2500, 4000, 6000];
  return {
    entities: [
      ...Array.from({ length: 60 }, (_, i) => ({ line: [(i % 10) * 600, Math.floor(i / 10) * 600, (i % 10) * 600 + 500, Math.floor(i / 10) * 600 + 200] })),
      ...dims.slice(1).map((x, i) => ({ dim: [dims[i], -800, x, -800], value: String(x - dims[i]), size: 150, ...(i === 3 && more.dim ? { lineAs: [N, N, N, N] } : {}) })),
      { arc: [3000, 2000, 800, 0, Math.PI * 2, true] },
      { ref: 1, at: [500, 4500] },
      ...(more.extra ?? []),
    ],
    defs: [{ no: 1, entities: [{ line: [0, 0, 400, 400] }, { line: [0, 400, 400, 0] }] }],
  };
};
const good = put('good.jww', makeJww(room()));
const bad = put('bad.jww', makeJww(room({ dim: true, extra: [{ line: [N, 0, 100, 100] }, { arc: [0, 0, Infinity, 0, 1, false] }, { ref: 9, at: [0, 0] }] })));
// 後ろに線を 400 本足し、その途中で切る。5 のグループは縮尺の欄がこわれている
const pad = Array.from({ length: 400 }, (_, i) => ({ line: [(i % 40) * 150, -2000 - Math.floor(i / 40) * 150, (i % 40) * 150 + 100, -2000 - Math.floor(i / 40) * 150] }));
const TOTAL = 466 + 1;
const all = makeJww({ ...room({ extra: [{ line: [5000, 5000, 5400, 5400], layer: [5, 0] }, ...pad] }), groupScales: { 5: 0 } });
const junk = put('junk.jww', all.slice(0, 900));
const cut = put('cut.jww', all.slice(0, Math.floor(all.length * 0.9)));

const srv = await startServer({ port: 5356, host: false, quiet: true });
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
let failures = 0;
const check = (msg, ok, info) => {
  if (ok) console.log(`OK  ${msg}`);
  else { failures++; console.log(`NG  ${msg}`, info === undefined ? '' : JSON.stringify(info)); }
};

async function start(on) {
  const context = await browser.newContext({ ...devices['iPhone 14 Pro'], hasTouch: true });
  if (on !== null) await context.addInitScript((v) => localStorage.setItem('jww-viewer:dev-stage5', JSON.stringify({ damage: v })), on);
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error' && !/GL Driver|GPU stall/.test(m.text())) errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(srv.url);
  await page.waitForFunction(() => window.__jww);
  const idle = () => page.waitForFunction(() => !window.__jww.active && !window.__jww.earlyReading
    && document.getElementById('loading').classList.contains('hidden'), null, { timeout: 30000 });
  const open = async (file) => { await page.setInputFiles('#file', file); await page.waitForTimeout(300); await idle(); await page.waitForTimeout(300); };
  const visible = (sel) => page.evaluate((s) => { const e = document.querySelector(s); return !!e && !e.classList.contains('hidden') && e.getClientRects().length > 0; }, sel);
  const text = (sel) => page.evaluate((s) => document.querySelector(s)?.textContent ?? '', sel);
  const shot = async (n) => { if (shots) { fs.mkdirSync(shots, { recursive: true }); await page.screenshot({ path: path.join(shots, `${n}.png`) }); } };
  const settle = async () => { await page.waitForTimeout(300); await idle(); await page.waitForTimeout(400); };
  const choose = async () => { await page.click('#partial-open'); await settle(); };
  const points = () => page.evaluate(() => window.__jww.points.length);
  /** 図面の座標を画面の真ん中に大きく出して、そこを押す（画面の真ん中はどのパネルにも隠れない） */
  const tapWorld = async (x, y) => {
    const at = await page.evaluate(([wx, wy]) => {
      const a = window.__jww;
      a.view = { cx: wx, cy: wy, zoom: 1 };
      a.requestDraw(true);
      return a.toCss(wx, wy);
    }, [x, y]);
    await page.waitForTimeout(250);
    await page.touchscreen.tap(at[0], at[1]);
    await page.waitForTimeout(300);
  };
  /** 直交を切り、点を順に置く */
  const measure = async (pts) => {
    await page.evaluate(() => { window.__jww.ortho = false; });
    for (const [x, y] of pts) await tapWorld(x, y);
    await page.waitForTimeout(500);
  };
  /** いちばん後ろの線の始まり（切れた所のすぐ前） */
  const lastPad = () => page.evaluate(() => { const s = window.__jww.scene; let i = -1; for (let e = 0; e < s.entities.count; e++) if (s.entities.kind[e] === 0) i = e; const p = s.linePos; const k = s.lineEntity.lastIndexOf(i); return [p[k * 4], p[k * 4 + 1]]; });
  return { settle, choose, points, tapWorld, measure, lastPad, context, page, errors, open, idle, visible, text, shot };
}

// 1. 切
{
  const p = await start(false);
  await p.open(bad);
  check('切：こわれた図形があっても、今までどおり知らせない', await p.text('#title') === 'bad.jww' && !await p.visible('#btn-missing'));
  await p.open(cut);
  check('切：途中で切れた図面は、今までどおり開けないと知らせるだけ', await p.text('#title') === 'bad.jww' && !await p.visible('#partial-offer'), await p.text('#title'));
  check('切：エラーが出ていない', p.errors.length === 0, p.errors);
  await p.context.close();
}
// 2〜6. 入
{
  const p = await start(true);
  const stored = () => p.page.evaluate(() => JSON.stringify(Object.keys(localStorage).sort().map((k) => [k, localStorage.getItem(k)]).filter(([k]) => /recent|last/.test(k))));
  const hint = () => p.text('#hint');
  await p.open(good);
  check('入：正常な図面では何も知らせない', await p.text('#title') === 'good.jww' && !await p.visible('#btn-missing') && !await p.visible('#partial-offer'));
  const recentBefore = await stored();

  // 2. こわれた図形のある図面
  await p.open(bad);
  check('入：こわれた図形のある図面は、押すまで開かない（前の図面のまま）', await p.visible('#partial-offer') && await p.text('#title') === 'good.jww' && !await p.visible('#btn-missing'), await p.text('#title'));
  const offerBad = await p.text('#partial-offer');
  check('案内に、出せない図形の種類と数が出る', ['線 1 個', '円・円弧 1 個', '部品（ブロック）の配置 1 個', '寸法 1 個', '図形のデータの一部がこわれています'].every((t) => offerBad.includes(t)), offerBad);
  await p.shot('1_こわれた図形_案内');
  await p.choose();
  check('「読めた所だけ見る」で開き、「図面の一部だけです」が出る', await p.text('#title') === 'bad.jww' && (await p.text('#btn-missing')).includes('図面の一部だけです'), [await p.text('#title'), await p.text('#btn-missing')]);
  await p.page.click('#btn-missing');
  const detail = await p.text('#missing-body');
  check('内訳：理由が「こわれている」で、量の上限とは書かない', detail.includes('図形のデータの一部がこわれている') && detail.includes('部品のデータがこわれています') && !detail.includes('上限'), detail);
  check('内訳：線 1・円弧 1・部品 1 がまったく出ない、寸法 1 が一部', ['線：まったく表示していない1 個', '円・円弧：まったく表示していない1 個', '部品（ブロック）の配置：まったく表示していない1 個', '寸法：一部を表示していない1 個'].every((s) => detail.includes(s)), detail);
  await p.page.waitForTimeout(400);
  await p.shot('2_こわれた図形_内訳');
  await p.page.click('#btn-missing-close');

  // 3. 途中で切れた図面
  await p.open(good);
  await p.open(cut);
  check('入：途中で切れた図面も、押すまで開かない（前の図面のまま）', await p.visible('#partial-offer') && await p.text('#title') === 'good.jww', await p.text('#title'));
  const offer = await p.text('#partial-offer');
  check('案内に、読めた図形の数が出る', new RegExp(`図形 ${TOTAL} 個のうち \\d+ 個まで`).test(offer), offer);
  await p.shot('3_途中で切れた図面_案内');
  await p.page.click('#partial-close');
  check('「閉じる」で案内が消え、前の図面のまま使える', !await p.visible('#partial-offer') && await p.text('#title') === 'good.jww');
  // 前の図面に計測の記録があるとき
  // 記録は端末に残るので、ふだんは消えない（e2e-recstore.mjs）。ここでは残す先がないときの、これまでの確かめ方を見る
  await p.measure([[0, 0], [600, 600]]);
  await p.page.click('#btn-record');
  await p.page.evaluate(() => window.__jww.recStore?.leave());
  await p.open(cut, true);
  const n0 = await p.page.evaluate(() => window.__jww.records.length);
  await p.page.click('#partial-open');
  await p.page.waitForTimeout(200);
  const asked = await p.text('#confirm-dialog');
  await p.page.click('#btn-confirm-cancel');
  check('前の図面の計測の記録は、案内が出ても消えず、開く前に消えてよいかを聞く。やめれば残る', n0 === 1 && asked.includes('記録') && await p.page.evaluate(() => window.__jww.records.length) === 1 && await p.text('#title') === 'good.jww', [n0, asked]);
  await p.page.click('#partial-open');
  await p.page.waitForTimeout(700);
  await p.page.click('#btn-confirm-ok');
  await p.settle();
  check('「読めた所だけ見る」で開き、「図面の一部だけです」が出る', await p.text('#title') === 'cut.jww' && await p.visible('#btn-missing') && (await p.text('#btn-missing')).includes('図面の一部だけです'), [await p.text('#title'), await p.text('#btn-missing')]);
  await p.shot('4_読めた所だけ');
  await p.page.waitForTimeout(9000);
  check('時間がたっても「図面の一部だけです」は消えない', await p.visible('#btn-missing') && (await p.text('#btn-missing')).includes('図面の一部だけです'));
  await p.page.click('#btn-missing');
  const cutDetail = await p.text('#missing-body');
  check('内訳に、読めた所と理由が出る', cutDetail.includes('読めた所：図形') && cutDetail.includes('ファイルが途中で切れている'), cutDetail);
  check('内訳に、位置を確かめられない図形の数と、縮尺を確かめられないグループが出る', /読めた図形 \d+ 個のうち \d+ 個は、こわれた所の近く/.test(cutDetail) && cutDetail.includes('レイヤグループ（5）'), cutDetail);
  await p.page.waitForTimeout(400);
  await p.shot('5_読めた所だけ_内訳');
  await p.page.click('#btn-missing-close');

  // 4. 計測できるのは、縮尺と位置を確かめられた図形だけ
  const doubt = await p.page.evaluate(() => { const t = window.__jww.scene.trust; return t && { n: t.doubtful, total: t.total, groups: Array.from(t.groups).join('') }; });
  check('切れた所の近くの図形だけが「確かめられない」になり、離れた図形はならない', doubt && doubt.n >= 40 && doubt.n <= 90 && doubt.total > 300 && doubt.groups === '1111101111111111', doubt);
  await p.measure([[0, 0]]);
  check('確かめられた図形の端は測り始められ、注意が出る', await p.points() === 1 && (await hint()).includes('測れるのは、縮尺と位置を確かめられた図形だけ'), [await p.points(), await hint()]);
  check('計測中の値の所にも「図面の一部だけです」がある', (await p.text('#readout-missing')).includes('図面の一部だけです'));
  await p.tapWorld(300, 5600);
  check('何もない所は測れず、理由が出る', await p.points() === 1 && (await hint()).includes('何もない所や、こわれた所に近い図形は測れません'), [await p.points(), await hint()]);
  const near = await p.lastPad();
  await p.tapWorld(...near);
  check('切れた所の近くの図形は、見えていても測れない', await p.points() === 1 && (await hint()).includes('こわれた所に近い図形は測れません'), [await p.points(), await hint(), near]);
  await p.tapWorld(5000, 5000);
  check('縮尺を確かめられないグループの図形は測れず、理由が出る', await p.points() === 1 && (await hint()).includes('縮尺を確かめられない'), [await p.points(), await hint()]);
  await p.tapWorld(600, 600);
  const v = await p.text('#readout-value');
  check('確かめられた図形どうしは測れ、値は元の図面と同じ', await p.points() === 2 && v === '848.5 mm', [await p.points(), v]);
  await p.shot('6_読めた所だけ_計測中');
  // 置いた点を、測れない所へ動かしても動かない
  const moved = await p.page.evaluate(() => { const a = window.__jww; const b = { ...a.points[1] }; a.movePoint(1, { x: 300, y: 5600, glayer: 0, kind: 'free' }); return a.points[1].x === b.x && a.points[1].y === b.y; });
  check('置いた点を、測れない所へは動かせない', moved);

  // 5. 記録とコピーに「一部だけ」と書く
  await p.page.waitForTimeout(500);
  await p.page.click('#btn-record');
  await p.page.click('#btn-records');
  await p.page.waitForTimeout(400);
  check('記録の一覧に「図面の一部だけを表示して計測」が出る', (await p.text('#records-list')).includes('⚠ 図面の一部だけを表示して計測'), await p.text('#records-list'));
  await p.shot('7_読めた所だけ_記録');
  await p.page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (t) => { window.__copied = t; } } }));
  await p.page.click('#btn-records-copy');
  await p.page.waitForTimeout(200);
  const copied = await p.page.evaluate(() => (window.__copied ?? '').split('\n'));
  check('コピーした文の 1 行目と記録の行に「図面の一部だけを表示して計測」がある', copied.length === 2 && copied.every((l) => l.includes('図面の一部だけを表示して計測')) && copied[0].startsWith('cut.jww'), copied);
  await p.page.click('#btn-records-close');
  // 縮尺を選ぶ所
  await p.page.click('#btn-info');
  await p.page.waitForTimeout(300);
  check('縮尺を確かめられないグループは、計測に使う縮尺として選べない', await p.page.evaluate(() => {
    const rows = [...document.querySelectorAll('#info-body .group-row')].filter((r) => r.textContent.includes('グループ 5'));
    return rows.length === 1 && !rows[0].classList.contains('pick') && rows[0].textContent.includes('縮尺を確かめられません');
  }));
  await p.page.click('#btn-info-close').catch(() => {});
  // 属性・レイヤの一覧でも、確かめられない長さと縮尺は出さない
  await p.page.waitForTimeout(300);
  await p.page.click('#btn-tool-inspect');
  const attr = async (x, y) => { await p.tapWorld(x, y); return p.text('#inspect-body'); };
  const sureLine = await attr(250, 100), doubtLine = await attr(near[0] + 50, near[1]), noScale = await attr(5200, 5200);
  check('属性：確かめられた線の長さは出る', sureLine.includes('長さ538.5 mm'), sureLine);
  check('属性：切れた所の近くの線・縮尺を確かめられないグループの線は、長さの値を出さない', [doubtLine, noScale].every((t) => t.includes('長さ確かめられません') && !/\d mm|\d m /.test(t)), [doubtLine, noScale]);
  await p.shot('8_読めた所だけ_属性');
  await p.page.click('#btn-layers');
  await p.page.waitForTimeout(300);
  const scales = await p.page.evaluate(() => [...document.querySelectorAll('#layers-body .lscale, .lg .lscale')].map((e) => e.textContent));
  check('レイヤの一覧：縮尺を確かめられないグループは「縮尺不明」', scales.length === 2 && scales[0] === '1/1' && scales[1] === '縮尺不明', scales);

  // 6. 端末に残さない・元に戻る
  const recentAfter = await stored();
  check('端末の記録（最近・前回）は変わらない', recentAfter === recentBefore && !recentAfter.includes('cut.jww') && !recentAfter.includes('bad.jww'), recentAfter);
  await p.page.reload();
  await p.page.waitForFunction(() => window.__jww);
  await p.page.waitForTimeout(1500);
  await p.idle();
  check('開き直すと、前回の図面は「読めた所だけ」の図面ではなく、その前の図面', await p.text('#title') === 'good.jww', await p.text('#title'));
  check('正常な図面では知らせが無く、計測の決まりも今までどおり（何もない所も測れる）', !await p.visible('#btn-missing'));
  await p.measure([[0, 0], [300, 5600]]);
  await p.page.waitForTimeout(500);
  await p.page.click('#btn-record');
  check('正常な図面の記録には「一部だけ」と書かない', await p.page.evaluate(() => { const r = window.__jww.records; return r.length >= 1 && r.every((x) => !('partial' in x)); }));
  check('入：エラーが出ていない', p.errors.length === 0, p.errors);
  await p.context.close();
}
// 7. 切のときに端末に残っていた、こわれた図形のある図面を、入にして起動する（前回の図面の出し直し）
{
  const p = await start(null);
  // 1.6.1 からは既定が入なので、切にしてから開く
  await p.page.evaluate(() => localStorage.setItem('jww-viewer:dev-stage5', JSON.stringify({ damage: false })));
  await p.open(bad);
  await p.page.waitForTimeout(800);
  await p.page.evaluate(() => localStorage.setItem('jww-viewer:dev-stage5', JSON.stringify({ damage: true, releaseMinBytes: 0 })));
  await p.page.reload();
  await p.page.waitForFunction(() => window.__jww);
  await p.page.waitForTimeout(1500);
  await p.idle();
  check('前から端末に残っていた図面でも、起動時に勝手に開かず、案内を出す', await p.visible('#partial-offer') && await p.text('#title') !== 'bad.jww' && !await p.page.evaluate(() => window.__jww.scene), [await p.text('#title')]);
  await p.shot('8_起動時の案内');
  await p.choose();
  check('そこからも「読めた所だけ見る」で開ける', await p.text('#title') === 'bad.jww' && (await p.text('#btn-missing')).includes('図面の一部だけです'));
  // 次の図面のために手放したあと、次が開けなかったら、「読めた所だけ」のまま元に戻る（計測の点も残る）
  await p.measure([[0, 0]]);
  await p.open(junk);
  await p.settle();
  check('次の図面が開けないとき、「読めた所だけ」の図面がそのまま戻る', await p.text('#title') === 'bad.jww' && (await p.text('#btn-missing')).includes('図面の一部だけです')
    && await p.points() === 1 && await p.page.evaluate(() => !!window.__jww.scene?.trust), [await p.text('#title'), await p.text('#hint'), await p.points()]);
  check('起動時：エラーが出ていない', p.errors.length === 0, p.errors);
  await p.context.close();
}
await browser.close();
await srv.close();
console.log(failures ? `${failures} 件 NG` : 'すべて OK');
process.exit(failures ? 1 : 0);
