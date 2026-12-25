// 計測の記録を端末に残す試作（src/records/、既定は切）を、Web 版の画面で確かめる。
// ブラウザを本当に閉じて（強制終了も）開き直し、記録が戻るか・別の図面に出ないか・失敗したときに前の記録が残るかを見る。
// 環境変数 E2E_BROWSER=webkit で Safari と同じ WebKit（容量不足は空きの上書きができないので chromium だけ）
// 引数：確かめる組だけ（例 node tools/e2e-recstore.mjs 基本 強制終了）。省けば全部
import { chromium, devices, webkit } from 'playwright';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { makeJww } from './jww-synth.mjs';
import { unitlessDxf } from './dxf-synth.mjs';

process.env.VITE_RECSTORE = 'on';
const { startServer } = await import('./serve.mjs');
const srv = await startServer({ port: Number(process.env.PORT ?? 5361), host: false, quiet: true });
const only = process.argv.slice(2);
const isWebkit = process.env.E2E_BROWSER === 'webkit';
const work = mkdtempSync(path.join(tmpdir(), 'recstore-'));

const results = [];
const errors = [];
const check = (name, ok, info) => {
  results.push({ name, ok });
  console.log(`${ok ? 'ok' : 'NG'}: ${name}${ok ? '' : ` ${JSON.stringify(info ?? {})}`}`);
};

// ---------- 図面（縮尺 1/50、用紙の mm で書く） ----------
const S = 50;
const plan = (wide = 200) => makeJww({
  scale: S,
  entities: [
    { line: [0, 0, wide, 0] }, { line: [wide, 0, wide, 120] }, { line: [wide, 120, 0, 120] }, { line: [0, 120, 0, 0] }, { line: [80, 0, 80, 120] },
    { dim: [0, -20, 80, -20], value: '4000' }, { dim: [80, -20, 200, -20], value: '6000' },
  ],
});
const file = (name, bytes) => ({ name, mimeType: 'application/octet-stream', buffer: Buffer.from(bytes) });
const A = file('1階平面図.jww', plan());
const A2 = file('1階平面図_最新.jww', plan());
const REV = file('1階平面図.jww', plan(200.5));
const B = file('2階平面図.jww', plan(180));

// ---------- 操作 ----------
let profileNo = 0;
const profile = () => path.join(work, `p${++profileNo}`);
const launch = async (dir, opts = {}) => {
  const ctx = await (isWebkit ? webkit : chromium).launchPersistentContext(dir, {
    ...devices['iPhone 14 Pro'], hasTouch: true, ...opts,
    ...(isWebkit ? {} : { args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--remote-debugging-port=0'] }),
  });
  ctx.setDefaultTimeout(8000);
  const page = ctx.pages()[0] ?? await ctx.newPage();
  await visit(page);
  return { ctx, page };
};
const visit = async (page) => {
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(srv.url, { waitUntil: 'load' });
  await page.waitForFunction(() => window.__jww?.recPlus);
};
/** 図面が出て、前の記録を読み終えるまで待つ */
const settled = async (page) => {
  await page.waitForFunction(() => {
    const a = window.__jww;
    const r = a.recPlus;
    return a.scene && !a.active && r.cur && r.keptView !== '';
  }, null, { timeout: 30000 });
  await page.waitForTimeout(150);
};
const openFile = async (page, f) => {
  const n = await page.evaluate(() => window.__jww.recPlus.opened);
  await page.setInputFiles('#file', f);
  // 図面を外したときに 1 つ、開いたときに 1 つ進む
  await page.waitForFunction((n) => window.__jww.recPlus.opened >= n + 2, n);
  await settled(page);
};
/** 起動したときに前回の図面が出ればそのまま、出なければ（空きがなくて図面を覚えられなかったときなど）開き直す */
const again = async (page, f) => {
  if (!await page.waitForFunction(() => window.__jww.scene, null, { timeout: 2500 }).then(() => true, () => false)) await openFile(page, f);
  await settled(page);
};
const tapWorld = async (page, x, y) => {
  const [cx, cy] = await page.evaluate(([x, y]) => window.__jww.toCss(x, y), [x, y]);
  await page.touchscreen.tap(cx, cy);
  await page.waitForTimeout(120);
};
const record = async (page, pts, mode = 'length') => {
  if (await page.evaluate(() => window.__jww.measurePrefs.mode) !== mode) {
    await page.click(`#seg-mode [data-mode="${mode}"]`);
    await page.waitForTimeout(300);
  }
  await page.evaluate(() => window.__jww.fitView?.());
  // 札の上を押すと、点を置かずにその記録を見せる（今と同じ）ので、置くあいだは札を隠す
  await page.evaluate(() => { window.__b = window.__jww.showBadges; window.__jww.showBadges = false; });
  for (const [x, y] of pts) await tapWorld(page, x, y);
  await page.evaluate(() => { window.__jww.showBadges = window.__b; });
  await page.waitForTimeout(450);
  await page.click('#btn-record');
};
const idle = (page) => page.evaluate(() => window.__jww.recPlus.idle());
/** 端末から読み戻したものを比べる形（1 件ずつの中身） */
const live = (page) => page.evaluate(() => window.__jww.records.map((r) => ({
  uid: r.uid, no: r.no, mode: r.mode, name: r.name, value: r.value, scaleText: r.scaleText, raw: r.raw, pts: r.points.map((p) => [p.x, p.y, p.kind]), outside: !!r.outside,
})));
const hint = (page) => page.evaluate(() => document.getElementById('hint').textContent);
const shown = (page, id) => page.evaluate((id) => !document.getElementById(id).classList.contains('hidden'), id);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const openList = async (page) => { if (!await shown(page, 'records-panel')) await page.click('#btn-records'); await page.waitForTimeout(150); };
const rows = (page) => page.evaluate(() => [...document.querySelectorAll('#rec-list .recent-row')].map((r) => r.textContent));

const groups = {
  async 基本() {
    const dir = profile();
    let { ctx, page } = await launch(dir);
    await openFile(page, A);
    await record(page, [[0, 0], [80, 0]]);
    check('記録した直後、値の段に「① 距離… 記録しました［名前を付ける］」が出る', await page.isVisible('#rec-named-btn') && (await page.textContent('#rec-named-main')).startsWith('① 距離 4.000 m'), await page.textContent('#rec-named-main'));
    await page.click('#rec-named-btn');
    await page.fill('#rec-name-input', '廊下 南側');
    await page.click('#rec-name-ok');
    await record(page, [[80, 0], [200, 0]]);
    await tapWorld(page, 80, 60);
    check('名前を付けずに次の点を置くと、「名前を付ける」の段は消え、そのまま測れる', !await page.isVisible('#rec-named-btn') && await page.evaluate(() => window.__jww.points.length) === 1);
    await page.waitForTimeout(400);
    await page.click('#btn-clear');
    await page.waitForTimeout(1200);
    await record(page, [[0, 0], [80, 0], [80, 120], [0, 120]], 'area');
    await record(page, [[0, 0], [80, 0], [80, 120]], 'angle');
    await idle(page);
    const before = await live(page);
    await ctx.close();

    ({ ctx, page } = await launch(dir));
    await settled(page);
    const after = await live(page);
    check('ブラウザを閉じて開き直すと、前回の図面といっしょに 4 件とも同じ中身・同じ位置で戻る', before.length === 4 && same(before, after) && before[0].name === '廊下 南側', { before, after });
    check('戻したことを知らせる', (await hint(page)).includes('前回の計測の記録 4 件を戻しました'), await hint(page));
    check('図面の札も 4 つ出る', await page.evaluate(() => window.__jww.recordBadges().length) === 4);

    // 続きの番号で記録できる
    await record(page, [[0, 120], [200, 120]]);
    const five = await live(page);
    check('続けて記録すると ⑤ になる', five.length === 5 && five[4].no === 5);

    // 別の図面を開くとき、消える確認は出ない
    await page.click('#btn-open');
    await page.waitForSelector('#recent-list [data-open]');
    check('残せていれば、別の図面を開くときの「消えます」の窓は出ない', await page.evaluate(() => { let ran = false; window.__jww.whenDiscardOk(() => { ran = true; }); return ran; }) && !await shown(page, 'confirm-dialog'));
    await page.click('#btn-files-close');
    await openFile(page, B);
    check('別の図面には出ない', (await live(page)).length === 0 && !(await hint(page)).includes('消えました'), await hint(page));
    await openFile(page, A2);
    check('名前を変えた同じ図面では戻る', (await live(page)).length === 5);
    await openFile(page, REV);
    check('改訂した（同じ名前・中身が違う）図面には戻さず、前の版の記録があると知らせる', (await live(page)).length === 0 && (await hint(page)).includes('同じ名前で中身の違う図面の記録があります'), await hint(page));
    await record(page, [[0, 0], [80, 0]]);
    await openFile(page, A);
    check('元の図面に戻ると、元の 5 件だけ', (await live(page)).length === 5);
    await ctx.close();
  },

  async 一覧() {
    const dir = profile();
    let { ctx, page } = await launch(dir);
    await openFile(page, A);
    await record(page, [[0, 0], [80, 0]]);
    await record(page, [[80, 0], [200, 0]]);
    await record(page, [[0, 0], [80, 0], [80, 120], [0, 120]], 'area');
    await record(page, [[0, 0], [80, 0], [80, 120]], 'angle');
    await openList(page);
    check('どこまで残るかの説明が、決まった文のとおりに出る（D-225 の審査の 3）', (await page.textContent('#rec-kept'))
      === '記録は、このブラウザの中だけに残ります。ブラウザのデータを消したとき、長期間利用しなかったとき、空き容量が不足したときなどに、消えることがあります。大事な値は『コピー』で控えてください', await page.textContent('#rec-kept'));
    // 選んで合計
    await page.click('#rec-pick');
    for (let i = 0; i < 4; i++) await page.click(`#rec-list [data-pick] >> nth=${i}`);
    const sum = await page.textContent('#rec-sum');
    check('選ぶと、種類ごとの合計が出て、角度は合計しないと分かる', (await page.textContent('#rec-title')) === '4 件を選択' && sum.includes('距離（2）10.000 m') && sum.includes('面積（1）') && sum.includes('角度（1）は合計なし'), sum);
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (t) => { window.__copied = t; } } }));
    await page.click('#rec-pick-copy');
    const copied = await page.evaluate(() => window.__copied);
    check('コピーに、図面の名前・番号・種類・値・合計が入る', copied.split('\n').length === 6 && copied.startsWith('1階平面図.jww 計測の記録') && copied.includes('合計　距離（2 件）10.000 m'), copied);
    // 選んで消す → 元に戻す
    await page.click('#rec-list [data-pick] >> nth=3');
    await page.click('#rec-list [data-pick] >> nth=2');
    const four = await live(page);
    await page.click('#rec-pick-del');
    check('選んだ 2 件だけ消え、「元に戻す」が出る', (await live(page)).map((r) => r.no).join() === '3,4' && (await rows(page))[0].includes('2 件'), await rows(page));
    await page.click('[data-undo]');
    check('元に戻すと、番号も順番も元どおり', same(await live(page), four));
    // 1 件消して閉じる
    await page.click('#rec-list [data-del] >> nth=1');
    await page.click('#rec-close');
    await openList(page);
    check('一覧を閉じたら「元に戻す」は消える', !(await rows(page)).some((r) => r.includes('元に戻す')) && (await live(page)).length === 3);
    // 名前の候補
    await page.click('#rec-list [data-edit] >> nth=0');
    await page.fill('#rec-name-input', '柱芯');
    await page.keyboard.press('Enter');
    await page.click('#rec-list [data-edit] >> nth=1');
    check('前に付けた名前が候補に出る', (await page.textContent('#rec-name-chips')) === '柱芯');
    await page.click('#rec-name-chips [data-name]');
    check('候補を押すだけで名前が付く', (await live(page)).filter((r) => r.name === '柱芯').length === 2);
    const kept = await live(page);
    await idle(page);
    await ctx.close();
    ({ ctx, page } = await launch(dir));
    await settled(page);
    check('消した記録は戻らず、名前は残る', same(await live(page), kept), await live(page));
    // すべて消す
    await openList(page);
    await page.click('#rec-clear');
    check('すべて消すときは確かめる', await shown(page, 'confirm-dialog') && (await page.textContent('#confirm-title')).includes('（3 件）'));
    await page.click('#btn-confirm-cancel');
    check('やめれば残る', (await live(page)).length === 3);
    // 「選ぶ → すべて選ぶ → 消す」でも同じ窓。やめれば選んだまま、消しても一覧を閉じるまでは元に戻せる
    await page.click('#rec-pick');
    await page.click('#rec-pick');
    await page.click('#rec-pick-del');
    const asked = await shown(page, 'confirm-dialog') && (await page.textContent('#confirm-title')).includes('（3 件）をすべて');
    await page.click('#btn-confirm-cancel');
    check('「すべて選ぶ」から消すときも確かめ、やめれば選んだまま残る', asked && (await live(page)).length === 3 && (await page.textContent('#rec-title')) === '3 件を選択');
    await page.click('#rec-pick-del');
    await page.waitForTimeout(600);
    await page.click('#btn-confirm-ok');
    const zero = (await live(page)).length;
    await page.click('[data-undo]');
    check('全部消しても、一覧を閉じるまでは元に戻せる', zero === 0 && same(await live(page), kept), await live(page));
    // 1 件ずつ消して、最後の 1 件だけ確かめる
    await page.click('#rec-list [data-del] >> nth=0');
    await page.click('#rec-list [data-del] >> nth=0');
    const quiet = !await shown(page, 'confirm-dialog') && (await live(page)).length === 1;
    await page.click('#rec-list [data-del] >> nth=0');
    check('1 件ずつ消すときは聞かず、最後の 1 件だけ確かめる', quiet && await shown(page, 'confirm-dialog') && (await page.textContent('#confirm-title')).startsWith('最後の記録'), await page.textContent('#confirm-title'));
    await page.click('#btn-confirm-cancel');
    check('最後の 1 件も、やめれば残る', (await live(page)).length === 1);
    await page.click('#rec-clear');
    await page.waitForTimeout(600); // 出た直後の押し間違いよけ
    await page.click('#btn-confirm-ok');
    await idle(page);
    await ctx.close();
    ({ ctx, page } = await launch(dir));
    await settled(page);
    check('すべて消したあと開き直しても戻らない', (await live(page)).length === 0, await live(page));
    await record(page, [[0, 0], [80, 0]]);
    check('次の記録は ① から', (await live(page))[0].no === 1);

    // 残した記録の一覧
    await openFile(page, REV);
    await record(page, [[0, 0], [80, 0]]);
    await record(page, [[0, 120], [80, 120]]);
    await page.click('#rec-named-btn');
    await page.fill('#rec-name-input', '南の壁');
    await page.click('#rec-name-ok');
    await idle(page);
    await page.click('#btn-open');
    await page.waitForSelector('#rec-saved:not(.hidden)');
    await page.click('#rec-saved');
    await page.waitForSelector('#rec-list [data-drawing]');
    const list = await rows(page);
    check('残した計測の記録に、同じ名前の 2 枚が別々に並ぶ', list.length === 2 && list[0].includes('2 件') && list[0].includes('表示中') && list[1].includes('1 件') && list.every((r) => r.includes('同じ名前の別の図面あり')), list);
    const y = new Date();
    check('一覧には、計測した年月日・時刻と記録の名前（なければ値）が出て、図面の大きさは出さない', list.every((r) => r.includes(`${y.getFullYear()}/${y.getMonth() + 1}/${y.getDate()} `) && /\d:\d\d/.test(r) && !/\dKB|\dMB/.test(r)) && list[0].includes('南の壁') && list[1].includes('距離 4.000 m'), list);
    await page.click('#rec-list [data-drawing] >> nth=1');
    await page.waitForSelector('[data-copy-doc]');
    check('図面を開かずに、前の版の記録の値を見られる', (await rows(page)).length === 1 && (await rows(page))[0].includes('4.000 m'), await rows(page));
    await page.click('#rec-close');
    await page.click('#rec-list [data-drop] >> nth=1');
    check('図面ごとに消すときも確かめる', await shown(page, 'confirm-dialog') && (await page.textContent('#confirm-title')).includes('1階平面図.jww'));
    await page.waitForTimeout(600); // 出た直後の押し間違いよけ
    await page.click('#btn-confirm-ok');
    await page.waitForFunction(() => document.querySelectorAll('#rec-list .recent-row').length === 1);
    check('図面ごとに消せる。表示中の図面の記録は残る', (await live(page)).length === 2);
    await page.click('#rec-close');
    check('「戻る」で図面の一覧に戻る', await shown(page, 'files-panel'));
    await ctx.close();
  },

  async 起点とDXF() {
    const dir = profile();
    let { ctx, page } = await launch(dir);
    await openFile(page, A);
    await page.click('#btn-tool-ruishin');
    await page.waitForTimeout(200);
    await page.evaluate(() => { const a = window.__jww; a.setRuishinOn?.(true); });
    await page.click('#btn-ruishin-flip');
    await page.waitForTimeout(200);
    const flip = await page.evaluate(() => [...window.__jww.origins.values()].map((o) => [o.x, o.y]));
    await idle(page);
    await ctx.close();
    ({ ctx, page } = await launch(dir));
    await settled(page);
    const back = await page.evaluate(() => [...window.__jww.origins.values()].map((o) => [o.x, o.y]));
    check('動かした起点が戻る（I-041）', flip.length > 0 && same(flip, back) && (await hint(page)).includes('動かした起点を戻しました'), { flip, back, hint: await hint(page) });
    // 開いただけの図面には何も書かない
    await openFile(page, B);
    await idle(page);
    const docs = await page.evaluate(() => new Promise((res) => {
      const q = indexedDB.open('jww-records');
      q.onsuccess = () => { const g = q.result.transaction('docs').objectStore('docs').getAllKeys(); g.onsuccess = () => { q.result.close(); res(g.result.length); }; };
    }));
    check('開いただけの図面の分は書かない', docs === 1, docs);

    // DXF
    const D = file('敷地.dxf', unitlessDxf());
    // 開発サーバは、DXF を初めて開いたときに部品を読み足してページを読み直すことがある。先に 1 回開いて落ち着かせる
    await page.setInputFiles('#file', D);
    await page.waitForTimeout(2500);
    await page.goto(srv.url, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__jww?.recPlus);
    await openFile(page, B);
    await openFile(page, D);
    await page.evaluate(() => { const a = window.__jww; a.dxfUnit = 6; a.dxfScale = 100; a.applyDxfScale(a.scene, a.info); a.updateReadout(); a.recPlus.touched(); });
    const b = await page.evaluate(() => { const a = window.__jww; const e = a.scene.bounds ?? null; return e; });
    const seg = await page.evaluate(() => { const s = window.__jww.scene; return Array.from((s.segs?.data ?? s.lines ?? s.segments ?? []).slice?.(0, 4) ?? []); });
    void b;
    await page.evaluate((seg) => {
      const a = window.__jww;
      const pts = seg.length === 4 ? [[seg[0], seg[1]], [seg[2], seg[3]]] : [[0, 0], [100, 0]];
      a.points = pts.map(([x, y]) => ({ x, y, glayer: 0, kind: 'free', scale: null }));
      a.updateReadout();
      a.recordMeasure();
    }, seg);
    const r1 = await live(page);
    await idle(page);
    // 「最近開いた図面」の側の覚えを消しても、記録の側の単位・縮尺で戻るか
    await page.evaluate(() => localStorage.clear());
    await openFile(page, B);
    await openFile(page, D);
    const r2 = await live(page);
    const dxf = await page.evaluate(() => [window.__jww.dxfUnit, window.__jww.dxfScale]);
    check('DXF は、記録したときの単位・縮尺もいっしょに戻る', same(r1, r2) && same(dxf, [6, 100]), { r1, r2, dxf });
    check('戻した単位・縮尺の内容を知らせる', (await hint(page)).includes('計測の単位・縮尺（m・1/100）'), await hint(page));
    // 前の記録を読み終える前に、利用者が単位・縮尺を選んだとき：選んだほうを変えない
    await openFile(page, B);
    await page.evaluate(() => {
      localStorage.clear();
      const s = window.__jww.recPlus.store;
      s.__load = s.load;
      s.load = async (id) => { await new Promise((r) => { window.__go = r; }); return s.__load(id); };
    });
    await page.setInputFiles('#file', D);
    await page.waitForFunction(() => window.__go && window.__jww.info?.format === 'dxf' && document.getElementById('dxf-scale'));
    await page.evaluate(() => { const e = document.getElementById('dxf-scale'); e.value = '50'; e.dispatchEvent(new Event('change')); });
    await page.evaluate(() => { const s = window.__jww.recPlus.store; s.load = s.__load; window.__go(); });
    await settled(page);
    const mine = await page.evaluate(() => [window.__jww.dxfUnit, window.__jww.dxfScale]);
    const said = await hint(page);
    check('今回選んだ縮尺は変えず、前回の内容だけを知らせる。記録は前の値のまま戻る', mine[1] === 50 && mine[0] !== 6 && said.includes('いま選んだ') && said.includes('前回は m・1/100') && same((await live(page)).map((r) => [r.uid, r.value]), r1.map((r) => [r.uid, r.value])), { mine, said });
    await idle(page);
    await openFile(page, B);
    await page.evaluate(() => localStorage.clear());
    await openFile(page, D);
    check('次に開いたときは、最後に選んだ縮尺で戻る', same(await page.evaluate(() => [window.__jww.dxfUnit, window.__jww.dxfScale]), mine), mine);
    await ctx.close();
  },

  async 二つの窓() {
    const { ctx, page } = await launch(profile());
    await openFile(page, A);
    await record(page, [[0, 0], [80, 0]]);
    await idle(page);
    const two = await ctx.newPage();
    await visit(two);
    await settled(two);
    await record(two, [[80, 0], [200, 0]]);
    await idle(two);
    await page.bringToFront();
    await record(page, [[0, 120], [200, 120]]);
    await page.click('#btn-records');
    await idle(page);
    await openFile(two, B);
    await openFile(two, A);
    const all = await live(two);
    check('同じ図面を 2 つの窓で記録しても、互いの記録を消さない（番号が重なったら続きの番号になる）', all.length === 3 && same(all.map((r) => r.no), [1, 2, 3]), all);
    // 片方の窓で消した記録は、もう片方（消したことを知らない窓）が記録しても戻らない
    await page.reload();
    await page.waitForFunction(() => window.__jww?.recPlus);
    await settled(page);
    await two.bringToFront();
    await openList(two);
    await two.click('#rec-list [data-del] >> nth=0');
    await two.click('#rec-close');
    await idle(two);
    await page.bringToFront();
    await record(page, [[0, 60], [200, 60]]);
    await idle(page);
    await openFile(page, B);
    await openFile(page, A);
    const after = await live(page);
    check('片方の窓で消した記録は、もう片方の窓で記録しても戻らない', after.length === 3 && !after.some((r) => r.uid === all[0].uid), after.map((r) => r.no));
    await ctx.close();
  },

  async 容量不足() {
    const dir = profile();
    let { ctx, page } = await launch(dir);
    await openFile(page, A);
    await record(page, [[0, 0], [80, 0]]);
    await idle(page);
    await ctx.close();
    // ブラウザは書くたびに空きを調べ直さない（しばらく覚えている）ので、開き直して、書く前に空きを無くす
    ({ ctx, page } = await launch(dir));
    await settled(page);
    const cdp = await ctx.newCDPSession(page);
    const origin = new URL(srv.url).origin;
    await cdp.send('Storage.overrideQuotaForOrigin', { origin, quotaSize: 1 });
    await record(page, [[80, 0], [200, 0]]);
    await idle(page);
    check('空きがないとき、上のバーの「記録」に印が付き、記録は画面に残る', await page.evaluate(() => document.getElementById('btn-records').classList.contains('rec-bad')) && (await live(page)).length === 2,
      await page.evaluate(() => window.__jww.recPlus.keeper.state(window.__jww.recPlus.cur.id)));
    await openList(page);
    check('一覧に「端末に残せていません」と「もう一度」が出る', (await page.textContent('#rec-alert')).includes('端末に残せていません') && await page.isVisible('[data-retry]'));
    check('残せていないあいだは、別の図面を開く前に確かめる', await page.evaluate(() => { let ran = false; window.__jww.whenDiscardOk(() => { ran = true; }); return !ran; }) && await shown(page, 'confirm-dialog'));
    const kept2 = (await page.textContent('#confirm-title')).includes('まだ端末に残せていません');
    await page.click('#btn-confirm-cancel');
    // 残せないまま別の図面へ移り、戻ってくる
    const two2 = await live(page);
    await openFile(page, B);
    const away = await page.evaluate(() => document.getElementById('btn-records').classList.contains('rec-bad') && !document.getElementById('btn-records').classList.contains('hidden'));
    const said = await hint(page);
    await openList(page);
    const alert = await page.textContent('#rec-alert');
    await page.click('#rec-close');
    check('残せないまま別の図面を開くと、消えると言わず、印と「まだ端末に残せていません」が残る', kept2 && away && alert.includes('前に開いた図面の計測の記録を、まだ端末に残せていません') && !said.includes('消えました'), { kept2, away, alert, said });
    await openFile(page, A);
    check('元の図面に戻ると、残せていなかった分も 2 件とも出る', same(await live(page), two2), await live(page));
    // このまま終わっても、前の 1 件は残っている
    const other = await ctx.newPage();
    await visit(other);
    await again(other, A);
    check('残せなかったときも、前の記録はそのまま残っている', (await live(other)).length === 1);
    await other.close();
    await cdp.send('Storage.overrideQuotaForOrigin', { origin });
    if (!await shown(page, 'records-panel')) await openList(page);
    await page.click('[data-retry]');
    await idle(page);
    check('空きができて「もう一度」を押すと入り、印が消える', !await shown(page, 'rec-alert') && !await page.evaluate(() => document.getElementById('btn-records').classList.contains('rec-bad')));
    await ctx.close();
    ({ ctx, page } = await launch(dir));
    await again(page, A);
    check('開き直すと 2 件とも戻る', (await live(page)).length === 2);
    // 残せないまま別の図面へ移ったあとで空きができたら、元の図面に戻らなくても入る
    await ctx.close();
    ({ ctx, page } = await launch(dir));
    await again(page, A);
    const cdp3 = await ctx.newCDPSession(page);
    await cdp3.send('Storage.overrideQuotaForOrigin', { origin, quotaSize: 1 });
    await record(page, [[0, 120], [200, 120]]);
    await idle(page);
    const failed = await page.evaluate(() => window.__jww.recPlus.fate());
    await openFile(page, B);
    await cdp3.send('Storage.overrideQuotaForOrigin', { origin });
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await idle(page);
    const cleared = !await page.evaluate(() => document.getElementById('btn-records').classList.contains('rec-bad'));
    await ctx.close();
    ({ ctx, page } = await launch(dir));
    await again(page, A);
    await openFile(page, A);
    check('別の図面を開いているあいだに空きができれば、前の図面の記録も端末に入る', failed === 'held' && cleared && (await live(page)).length === 3, { failed, cleared, n: (await live(page)).length });
    // 消したことを残せないとき：1 件も無くなっても印を出して、前の内容に戻ると知らせる
    const cdp4 = await ctx.newCDPSession(page);
    await cdp4.send('Storage.overrideQuotaForOrigin', { origin, quotaSize: 1 });
    await page.evaluate(() => { const s = window.__jww.recPlus.store; s.save = async () => { throw new DOMException('空きがありません', 'QuotaExceededError'); }; });
    await openList(page);
    await page.click('#rec-clear');
    await page.waitForTimeout(600);
    await page.click('#btn-confirm-ok');
    await idle(page);
    check('消したことを残せないときも印が出て、閉じると前の内容に戻ると知らせる', (await live(page)).length === 0 && await page.evaluate(() => { const b = document.getElementById('btn-records'); return b.classList.contains('rec-bad') && !b.classList.contains('hidden'); }) && (await page.textContent('#rec-alert')).includes('前に残した内容に戻ります'), await page.textContent('#rec-alert'));
    await ctx.close();
  },

  async 強制終了() {
    const dir = profile();
    let expect = 0;
    let lost = 0, bad = 0, mid = 0;
    const rounds = 20;
    for (let k = 0; k < rounds; k++) {
      const { ctx, page } = await launch(dir);
      // 開いてすぐ強制終了すると、次の起動では前回の図面を自動で開かない（落ち続けるのを防ぐ今の決まり）ので、そのときは開き直す
      const auto = k > 0 && await page.waitForFunction(() => window.__jww.scene, null, { timeout: 2500 }).then(() => true, () => false);
      if (!auto) await openFile(page, A);
      await settled(page);
      const now = await live(page);
      if (now.length < expect) { lost++; }
      if (now.some((r, i) => r.no !== i + 1 || r.pts.length !== 2)) bad++;
      if (k === rounds - 1) { await ctx.close(); break; }
      // 続けて記録しながら、書き終わったと返った数を外へ出し、途中でブラウザごと止める
      let saved = now.length;
      await page.exposeFunction('__saved', (n) => { saved = Math.max(saved, n); });
      await page.evaluate(() => {
        const a = window.__jww;
        const one = () => {
          a.points = [{ x: 0, y: 0, glayer: 0, kind: 'free', scale: null }, { x: 80, y: a.records.length, glayer: 0, kind: 'free', scale: null }];
          a.updateReadout();
          a.recordMeasure();
          const n = a.records.length;
          void a.recPlus.keeper.running?.then(() => { if (a.recPlus.fate() === 'safe' && !a.recPlus.keeper.dirty(a.recPlus.cur.id)) window.__saved(n); });
        };
        window.__t = setInterval(() => { if (a.records.length < 200) one(); }, 6);
      });
      await page.waitForTimeout(40 + Math.floor(Math.random() * 60));
      const inFlight = await page.evaluate(() => window.__jww.recPlus.keeper.running !== null).catch(() => true);
      if (inFlight) mid++;
      const browserPid = pidOf(dir);
      for (const p of browserPid) { try { process.kill(p, 'SIGKILL'); } catch { /* もう終わっている */ } }
      await ctx.close().catch(() => {});
      expect = saved;
      rmSync(path.join(dir, 'SingletonLock'), { force: true });
    }
    check(`書いている途中でブラウザごと強制終了 ${rounds - 1} 回（うち書いている最中 ${mid} 回）：書き終えた記録は 1 件も失わず、こわれない（最後 ${expect} 件）`, lost === 0 && bad === 0 && expect > 10, { lost, bad, expect });
  },

  async 削除中の強制終了() {
    const dir = profile();
    let revived = 0, missing = 0, deleted = 0, mid = 0;
    const gone = new Set(), asked = new Set();
    let all = [];
    const rounds = 11;
    for (let k = 0; k < rounds; k++) {
      const { ctx, page } = await launch(dir);
      const auto = k > 0 && await page.waitForFunction(() => window.__jww.scene, null, { timeout: 2500 }).then(() => true, () => false);
      if (!auto) await openFile(page, A);
      await settled(page);
      if (k === 0) {
        await page.evaluate(() => {
          const a = window.__jww;
          for (let i = 0; i < 200; i++) {
            a.points = [{ x: 0, y: 0, glayer: 0, kind: 'free', scale: null }, { x: 80, y: i / 4, glayer: 0, kind: 'free', scale: null }];
            a.updateReadout();
            a.recordMeasure();
          }
        });
        await idle(page);
        all = (await live(page)).map((r) => r.uid);
      }
      const now = new Set((await live(page)).map((r) => r.uid));
      for (const u of gone) if (now.has(u)) revived++;
      if (all.filter((u) => !now.has(u)).length > asked.size) missing++;
      for (const u of all) if (!now.has(u) && !asked.has(u)) missing++;
      if (k === rounds - 1) { await ctx.close(); break; }
      await page.exposeFunction('__ask', (u) => { asked.add(u); });
      await page.exposeFunction('__gone', (u) => { gone.add(u); });
      // 1 件ずつ消し続ける。端末に入ったと返ったものだけを「消えたはず」に数える
      await page.evaluate(() => {
        const a = window.__jww, p = a.recPlus;
        window.__t = setInterval(async () => {
          if (a.records.length < 2) return;
          const u = a.records[Math.floor(Math.random() * a.records.length)].uid;
          await window.__ask(u);
          p.remove(new Set([u]));
          await p.keeper.running;
          if (!p.keeper.dirty(p.cur.id) && p.keeper.state(p.cur.id) === 'saved') void window.__gone(u);
        }, 8);
      });
      await page.waitForTimeout(60 + Math.floor(Math.random() * 60));
      if (await page.evaluate(() => window.__jww.recPlus.keeper.running !== null).catch(() => true)) mid++;
      for (const p of pidOf(dir)) { try { process.kill(p, 'SIGKILL'); } catch { /* もう終わっている */ } }
      await ctx.close().catch(() => {});
      rmSync(path.join(dir, 'SingletonLock'), { force: true });
    }
    deleted = gone.size;
    check(`消している途中でブラウザごと強制終了 ${rounds - 1} 回（うち書いている最中 ${mid} 回、消し終えた ${deleted} 件）：消した記録は 1 件も戻らず、消していない記録は減らない`, revived === 0 && missing === 0 && deleted > 10, { revived, missing, deleted });
  },

  async 小さい画面() {
    // iPhone SE の横向き（初代 568×320、第 2・3 世代 667×375）。キーボードの高さは iPhone の横向きの目安（変換候補の段も入れて 200）
    for (const [w, h] of [[568, 320], [667, 375]]) {
      const { ctx, page } = await launch(profile(), { viewport: { width: w, height: h }, screen: { width: w, height: h } });
      const at = `${w}×${h}`;
      await openFile(page, A);
      await page.evaluate(() => {
        const a = window.__jww;
        const pt = ([x, y]) => ({ x, y, glayer: 0, kind: 'free', scale: null });
        const put = (mode, pts) => { a.setMeasurePrefs({ ...a.measurePrefs, mode, height: 2400 }); a.points = pts.map(pt); a.updateReadout(); a.recordMeasure(); };
        for (let i = 0; i < 4; i++) put('length', [[0, 0], [80.0085, i]]);
        for (const mode of ['area', 'area', 'volume', 'volume', 'angle']) put(mode, [[0, 0], [80.013, 0], [80, 60.007], [0, 60]]);
        for (const r of a.records) a.recPlus.rename(r.uid, '2階 廊下 北側の壁 手すりまで');
      });
      await idle(page);
      await openList(page);
      const look = (sel) => page.evaluate((sel) => {
        const box = (e) => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, b: r.bottom, r: r.right }; };
        const body = document.querySelector('#records-panel .sheet-body');
        body.scrollTop = body.scrollHeight;
        const rows = [...document.querySelectorAll('#rec-list .recent-row')];
        rows.at(-1).scrollIntoView({ block: 'nearest' });
        const foot = document.getElementById('rec-foot');
        return { body: box(body), last: box(rows.at(-1)), btns: sel.map((s) => box([...document.querySelectorAll(s)].at(-1))), foot: box(foot),
          sums: [...document.querySelectorAll('#rec-sum .rec-sum-item')].map((e) => ({ ...box(e), cut: e.scrollWidth > e.clientWidth + 1 })), sumW: box(document.getElementById('rec-sum')) };
      }, sel);
      const l = await look(['#rec-list [data-edit]', '#rec-list [data-del]']);
      check(`${at} 横：一覧の最終行が全部見えて、名前・消すのボタンが押せる大きさ（44 以上）で並ぶ`, l.last.y >= l.body.y - 1 && l.last.b <= l.body.b + 1 && l.btns.every((b) => b.w >= 44 && b.h >= 44 && b.b <= h && b.r <= w) && l.btns[1].x - l.btns[0].r >= 6, l);
      await page.click('#rec-pick');
      await page.click('#rec-pick');
      const s = await look(['#rec-pick-copy', '#rec-pick-del']);
      check(`${at} 横：合計が 3 種類と断り書きまで全部見える（はみ出し・重なりなし）`, s.sums.length === 5 && s.sums.every((x) => x.b <= h + 1 && x.r <= s.btns[0].x + 1 && x.h > 0), s);
      check(`${at} 横：合計の段が出ても最終行が見え、一覧は 1 行以上見える`, s.last.b <= s.foot.y + 1 && s.last.y >= s.body.y - 1 && s.body.h >= s.last.h, s);
      check(`${at} 横：「コピー」「消す」は高さ 44 以上、間が 8 以上`, s.btns.every((b) => b.h >= 44 && b.w >= 44 && b.b <= h) && s.btns[1].x - s.btns[0].r >= 8, s.btns);
      await page.click('#rec-close');
      await page.click('#rec-list [data-edit] >> nth=0');
      const n = await page.evaluate(() => ['rec-name-input', 'rec-name-ok', 'rec-name-cancel'].map((id) => { const r = document.getElementById(id).getBoundingClientRect(); return { top: r.top, b: r.bottom, h: r.height }; }));
      check(`${at} 横：名前を入れるとき、入れる欄・決定・やめるがキーボードの上に出る`, n.every((r) => r.top >= 0 && r.b <= h - 200), n);
      await ctx.close();
    }
  },

  async 上限() {
    const { ctx, page } = await launch(profile());
    await openFile(page, A);
    const add = (n) => page.evaluate((n) => {
      const a = window.__jww;
      for (let i = 0; i < n; i++) {
        a.points = [{ x: 0, y: 0, glayer: 0, kind: 'free', scale: null }, { x: 80, y: a.records.length / 4, glayer: 0, kind: 'free', scale: null }];
        a.updateReadout();
        a.recordMeasure();
      }
      return { n: a.records.length, points: a.points.length };
    }, n);
    const n199 = await add(199);
    await idle(page);
    const n200 = await add(1);
    await idle(page);
    const before = await live(page);
    const n201 = await add(1);
    const full = await hint(page);
    await idle(page);
    check('199 件目・200 件目は入り、201 件目は入らない。知らせて、置いた点は残し、前の 200 件はそのまま', n199.n === 199 && n200.n === 200 && n200.points === 0 && n201.n === 200 && n201.points === 2 && full.includes('200 件まで') && same(await live(page), before), { n199, n200, n201, full });
    await openList(page);
    check('一覧に上限が出る', (await page.textContent('#rec-sub')).includes('200 件（上限 200 件）'), await page.textContent('#rec-sub'));
    await page.click('#rec-list [data-del] >> nth=0');
    await page.click('#rec-close');
    const again = await add(1);
    check('1 件消せば、また 1 件入る', again.n === 200);
    await idle(page);
    const two = await ctx.newPage();
    await visit(two);
    await settled(two);
    check('開き直すと 200 件とも戻る', same((await live(two)).map((r) => r.uid), (await live(page)).map((r) => r.uid)));
    // 2 つの窓で 1 件ずつ余分に入って上限を超えても、勝手に消さない
    await openList(two);
    await two.click('#rec-list [data-del] >> nth=0');
    await two.click('#rec-close');
    await idle(two);
    await page.reload();
    await page.waitForFunction(() => window.__jww?.recPlus);
    await settled(page);
    const put = (p, y) => p.evaluate((y) => {
      const a = window.__jww;
      a.points = [{ x: 0, y: 0, glayer: 0, kind: 'free', scale: null }, { x: 200, y, glayer: 0, kind: 'free', scale: null }];
      a.updateReadout();
      a.recordMeasure();
      return a.records.at(-1).uid;
    }, y);
    const u1 = await put(page, 1), u2 = await put(two, 2);
    await idle(page);
    await idle(two);
    await openFile(page, B);
    await openFile(page, A);
    const over = await live(page);
    const more = await add(1);
    check('上限を超えて戻った 201 件は 1 件も消さず、新しい記録だけを止める', over.length === 201 && over.some((r) => r.uid === u1) && over.some((r) => r.uid === u2) && more.n === 201, { n: over.length, more });
    await ctx.close();
  },
};

/** そのプロファイルで動いているブラウザの番号（この検査が起動したものだけ） */
function pidOf(dir) {
  return execFileSync('ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8', maxBuffer: 1 << 26 }).split('\n')
    .filter((l) => l.includes(dir)).map((l) => Number(l.trim().split(/\s+/)[0])).filter((p) => p && p !== process.pid);
}

for (const [name, fn] of Object.entries(groups)) {
  if (only.length && !only.includes(name)) continue;
  console.log(`--- ${name}`);
  try {
    await fn();
  } catch (e) {
    check(`${name}：最後まで動く`, false, String(e).slice(0, 600));
  }
}
await srv.close();
rmSync(work, { recursive: true, force: true });
const real = errors.filter((e) => !/ERR_ABORTED|net::/.test(e));
check('画面のエラーが出ない', real.length === 0, real.slice(0, 5));
const ng = results.filter((r) => !r.ok).length;
console.log(ng ? `NG ${ng} / ${results.length}` : `全部 OK（${results.length} 項目）`);
process.exit(ng ? 1 : 0);
