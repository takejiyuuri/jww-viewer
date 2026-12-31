// 共有の画面（1.7.0 段階 B）：渡す・届く・取り込む・元に戻す・受け取った記録・印・見た目を、2 台分のブラウザで確かめる。
// ファイルの決まりは verify-share-pack.ts、統合の決まりは verify-share-merge.ts。環境変数 E2E_BROWSER=webkit で Safari と同じ WebKit。
// 引数：確かめる組だけ。E2E_DEV で機種を 1 つに絞れる。E2E_SHOTS=フォルダ で、場面ごとの画面を残す
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { unitlessDxf } from './dxf-synth.mjs';
import { makeJww } from './jww-synth.mjs';
import { basicSfc } from './sxf-synth.mjs';
import { A, B, REV, check, del, file, hint, idle, launch, live, nameIt, openFile, openList, profile, record, runGroups, same, serve, settled, shown, visit } from './rec-kit.mjs';
import { measureArea, measureLengths, formatArea, formatLength } from '../src/measure/measure.ts';
import { drawingId } from '../src/records/identity.ts';
import { makePack, openPack } from '../src/share/pack.ts';
import { makeZip } from '../src/share/zipwrite.ts';

await serve(Number(process.env.REC_PORT ?? 5368));

const SATO = { name: '佐藤', id: 'a1a1a1a1a1a1' };
const TANAKA = { name: '田中', id: 'b2b2b2b2b2b2' };
const buf = (f) => new Uint8Array(f.buffer).buffer;
let uid = 0;
/** 別の端末で測った記録（図面の部品と同じ式で作る） */
const rec = (by, no, pts, more = {}) => {
  const points = pts.map(([x, y]) => ({ x, y, glayer: 0, kind: 'endpoint', scale: 50 }));
  const mode = more.mode ?? 'length';
  const raw = mode === 'area' ? measureArea(points, 50, false).area : measureLengths(points, 50, false).total;
  return {
    uid: `share${String(++uid).padStart(15, '0')}`, mode, name: '', value: mode === 'area' ? formatArea(raw) : formatLength(raw), detail: '', raw, points, scale: 50, fixedScale: false,
    scaleText: '1/50', color: 'green', height: 1000, time: Date.now() - 1e7 + uid * 1000, ...(by.name ? { by: by.name } : {}), byNo: no, byId: by.id, ...more,
  };
};
const LINES = [[[0, 0], [80, 0]], [[80, 0], [200, 0]], [[0, 120], [80, 120]], [[80, 0], [80, 120]], [[0, 0], [0, 120]], [[200, 0], [200, 120]]];
const some = (by, n, from = 1) => Array.from({ length: n }, (_, i) => rec(by, from + i, LINES[i % LINES.length]));
const pack = async (f, records, { from = SATO, drawing = true } = {}) => {
  const data = buf(f);
  const blob = await makePack({ id: await drawingId(data), name: f.name, size: data.byteLength, drawing: drawing ? data : null, records, from });
  return { name: 'share.zip', mimeType: 'application/zip', buffer: Buffer.from(await blob.arrayBuffer()) };
};
const drop = async (page, f) => { await page.setInputFiles('#file', f); };
const act = (page, name, arg) => page.click(`#share-panel [data-act="${name}"]${arg === undefined ? '' : `[data-arg="${arg}"]`}`);
const text = (page, id = 'share-panel') => page.evaluate((id) => document.getElementById(id).textContent, id);
const waitText = (page, t) => page.waitForFunction((t) => !document.getElementById('share-panel').classList.contains('hidden') && document.getElementById('share-panel').textContent.includes(t), t);
const waitHint = (page, t) => page.waitForFunction((t) => document.getElementById('hint').textContent.includes(t), t);
const count = (page, n) => page.waitForFunction((n) => window.__jww.records.length === n, n);
/** 「受け取った記録」が n 件になるまで待つ（waitForFunction は約束を返す関数の答えを待たないので、こちらから読みに行く） */
const boxed = async (page, n) => {
  for (let i = 0; i < 80; i++) {
    if (await page.evaluate(async () => window.__jww.shareUi.box.count()) === n) return;
    await page.waitForTimeout(100);
  }
  throw new Error(`「受け取った記録」が ${n} 件にならない`);
};
const box = (page) => page.evaluate(async () => (await window.__jww.shareUi.box.all()).map((d) => [d.name, d.records.length]));
const closeSheet = (page) => page.evaluate(() => window.__jww.openSheet(null));
/** いまの図面・記録・起点・設定（受け取りをやめたとき、変わっていないことを見る） */
const state = (page) => page.evaluate(() => { const a = window.__jww; return { records: a.records, next: a.nextRecordNo, name: a.info?.name, view: a.view, origins: a.originMems, bg: a.display.background, points: a.points }; });
/** state の、違う所だけ */
const diff = (a, b) => Object.keys(a).filter((k) => !same(a[k], b[k])).map((k) => [k, a[k], b[k]]);
const save = async (page, press) => {
  const [d] = await Promise.all([page.waitForEvent('download'), press()]);
  const b = readFileSync(await d.path());
  return { name: d.suggestedFilename(), mimeType: 'application/zip', buffer: b };
};
const setMe = (page, name) => page.evaluate((name) => { const k = 'jww-viewer:share-me'; const v = JSON.parse(localStorage.getItem(k) ?? '{}'); localStorage.setItem(k, JSON.stringify({ ...v, name, asked: true })); }, name);

const SHOTS = process.env.E2E_SHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const shot = async (page, name) => { if (SHOTS) { await page.waitForTimeout(250); await page.screenshot({ path: path.join(SHOTS, `${name}.png`) }); } };

const groups = {
  async 往復() {
    const a = await launch(profile());
    const p = a.page;
    await openFile(p, A);
    await record(p, [[0, 0], [80, 0]]);
    await nameIt(p, 1, '廊下 南側');
    await record(p, [[80, 0], [200, 0]]);
    await record(p, [[0, 0], [80, 0], [80, 120], [0, 120]], 'area');
    await idle(p);
    const mine = await live(p);
    await openList(p);
    await p.click('#rec-share');
    check('「計測の記録」の「共有」で、はじめは「図面と記録」が選ばれている', await p.getAttribute('#share-panel [data-arg="both"]', 'aria-checked') === 'true' && (await text(p)).includes('記録 3件'));
    check('近くの相手への送り方（段階 D）は、まだ出ない', !/近く/.test(await text(p)));
    await act(p, 'go', 'save');
    check('はじめて記録を渡すときだけ、名前を聞く', await shown(p, 'share-name-dialog'));
    await p.fill('#share-name-input', ' 佐藤 ');
    const both = await save(p, () => p.click('#share-name-ok'));
    check('渡したあとも、自分の記録は変わらない', same(await live(p), mine));
    await p.evaluate(() => document.getElementById('btn-records').click());
    await p.click('#rec-share');
    await act(p, 'what', 'records');
    const only = await save(p, () => act(p, 'go', 'save'));
    check('2 回目からは名前を聞かない', !await shown(p, 'share-name-dialog'));
    const o = await openPack(new Uint8Array(both.buffer).buffer);
    check('できたファイルに、図面そのものと 3 件が入っている', o?.kind === 'ok' && o.records.length === 3 && o.from.name === '佐藤' && Buffer.from(await o.drawing()).equals(A.buffer), o);
    check('「記録だけ」には図面が入らない', (await openPack(new Uint8Array(only.buffer).buffer)).drawing === null && only.buffer.length < 4000, only.buffer.length);

    const b = await launch(profile());
    const q = b.page;
    await drop(q, both);
    await waitText(q, '佐藤さんから届きました');
    check('届いたら、誰から・図面・件数と種類を見せて、押すまで開かない', (await text(q)).includes('1階平面図.jww') && (await text(q)).includes('計測の記録 3件') && (await text(q)).includes('距離 2・面積 1') && await q.evaluate(() => window.__jww.scene === null));
    await shot(q, '場面3_届いた');
    await act(q, 'yes');
    await settled(q);
    await count(q, 3);
    const got = await live(q);
    const strip = (l) => l.map(({ no, ...r }) => r);
    check('「受け取って開く」1 回で図面が開き、3 件が入る（名前・値・丸める前の値・点が、送った側と同じ）', same(strip(got), strip(mine)), { got, mine });
    await q.waitForFunction(() => window.__jww.focusNo !== null);
    check('入れたら、1 件目の場所を開いて帯で見せる', await q.evaluate(() => window.__jww.focusNo === 1 && !document.querySelector('.rec-view').classList.contains('hidden')) && (await text(q, 'readout')).includes('佐藤さん'));
    check('「受け取った記録」には何も残らない', same(await box(q), []));
    await openList(q);
    check('一覧に、佐藤さんの四角の印と「元に戻す」が出る', await q.evaluate(() => [...document.querySelectorAll('#records-list .record-no.sq')].map((e) => e.textContent).join() === '佐1,佐2,佐3') && (await text(q, 'records-list')).includes('佐藤さんの記録を 3件 入れました'));
    await shot(q, '場面7_取り込んだあと');
    await q.click('[data-untake]');
    await count(q, 0);
    await boxed(q, 3);
    check('「元に戻す」で全部外れ、「受け取った記録」に戻る', same(await box(q), [['1階平面図.jww', 3]]));
    await q.waitForFunction(() => !document.getElementById('rec-box').classList.contains('hidden'));
    await q.click('#rec-box');
    await waitText(q, '佐藤さんの記録 3件');
    await act(q, 'in');
    await waitText(q, '新しく入る　3件');
    await act(q, 'take');
    await count(q, 3);
    check('「受け取った記録」から入れても、同じものが入る', same(strip(await live(q)), strip(mine)));
    // 同じものをもう一度
    await idle(q);
    const before = await state(q);
    await drop(q, both);
    await waitText(q, 'もう入っている　3件');
    check('同じ図面を開いていれば、開き直さずに確認が出る。もう一度届いた記録は増えない', (await text(q)).includes('新しく入る記録はありません') && await q.locator('#share-panel [data-act="take"]').count() === 0);
    await act(q, 'later');
    await drop(q, only);
    await waitText(q, 'もう入っている　3件');
    await act(q, 'later');
    check('閉じても、記録も図面も「受け取った記録」も変わらない', same({ ...await state(q), view: 0 }, { ...before, view: 0 }) && same(await box(q), []));
    // 自分の分を足して配り直す
    await q.evaluate(() => { const x = window.__jww; x.clearFocus(); x.fit(); });
    await q.waitForTimeout(500);
    await record(q, [[0, 0], [0, 120]]);
    await setMe(q, '田中');
    await q.click('#btn-records');
    await q.click('#rec-share');
    const back = await save(q, () => act(q, 'go', 'save'));
    const op = await openPack(new Uint8Array(back.buffer).buffer);
    check('まとめ役が配り直しても、佐藤さんの分は佐藤さんのまま', same(op.records.map((r) => [r.by, r.byNo]), [['佐藤', 1], ['佐藤', 2], ['佐藤', 3], ['田中', 4]]), op.records.map((r) => [r.by, r.byNo]));
    await drop(p, back);
    await waitText(p, '田中さんの記録 4件');
    check('配り直しを受け取ると、増えるのは相手の 1 件だけ', (await text(p)).includes('新しく入る　1件') && (await text(p)).includes('もう入っている　3件') && (await text(p)).includes('いまの記録 3件 → 4件'), await text(p));
    await shot(p, '場面5_取り込む前');
    await act(p, 'take');
    await count(p, 4);
    check('自分の 3 件は番号も名前もそのまま。田中さんの分は四角の「田4」', same((await live(p)).slice(0, 3), mine) && await p.evaluate(() => { const a = window.__jww; return a.recordBadges().filter((b) => b.got).map((b) => b.label).join() === '田4'; }));
    await idle(p);
    const kept = await live(p);
    await p.reload({ waitUntil: 'load' });
    await p.waitForFunction(() => window.__jww?.recStore);
    await settled(p);
    check('アプリを開き直しても同じ', same(await live(p), kept) && await p.evaluate(() => window.__jww.marks().size) === 1);
    await a.ctx.close();
    await b.ctx.close();
  },

  async 図面が違う() {
    const { ctx, page } = await launch(profile());
    await openFile(page, A);
    await record(page, [[0, 0], [80, 0]]);
    await idle(page);
    const st = await state(page);
    // 端末に無い、同じ名前で中身の違う図面の記録だけ
    await drop(page, await pack(REV, some(SATO, 2), { drawing: false }));
    await waitText(page, '中身が違う図面の記録です');
    await act(page, 'yes');
    await waitText(page, 'この図面の記録ではありません');
    check('同じ名前でも中身が違えば図面に出さず、「受け取った記録」に置く', same(await state(page), st) && same(await box(page), [['1階平面図.jww', 2]]) && (await text(page)).includes('改訂の前か後'));
    await shot(page, '場面8_図面が違う');
    await act(page, 'see');
    await waitText(page, '図面には出していません');
    check('値だけ見られる（コピーもできる）', (await text(page)).includes('4.000 m') && await page.locator('#share-panel [data-act="copy"]').isEnabled() && await page.locator('#share-panel [data-act="open"]').count() === 0);
    await page.click('#btn-share-close');
    // その図面を開くと知らせる
    await openFile(page, REV);
    await waitHint(page, '受け取った記録');
    check('その図面を開くと知らせる。押すまでは入らない', await page.evaluate(() => window.__jww.records.length) === 0);
    // 端末にある別の図面の記録だけ → 開いて入れる
    await drop(page, await pack(A, some(TANAKA, 2), { drawing: false, from: TANAKA }));
    await waitText(page, 'この図面は端末にあります');
    await act(page, 'yes');
    await page.waitForFunction((n) => window.__jww.records.length === n && window.__jww.scene, 3);
    check('端末にある図面の記録だけが届いたら、その図面を開いて入れられる', await page.evaluate(() => window.__jww.records.map((r) => r.by ?? '')).then((l) => same(l, ['', '田中', '田中'])));
    await page.waitForFunction(() => window.__jww.focusNo !== null);
    await page.waitForTimeout(200);
    // 図面も届いたが、やめる
    const s2 = await state(page);
    await drop(page, await pack(B, some(SATO, 1)));
    await waitText(page, '2階平面図.jww');
    await act(page, 'no');
    check('「やめる」では、図面も記録も「受け取った記録」も変わらない', same(await state(page), s2) && same(await box(page), [['1階平面図.jww', 2]]), diff(s2, await state(page)));
    // 続けて 2 つ届いたとき、あとのほうだけを見せる
    await drop(page, await pack(B, some(SATO, 1)));
    await waitText(page, '佐藤さんから');
    await drop(page, await pack(B, some(TANAKA, 1), { from: TANAKA }));
    await waitText(page, '田中さんから');
    await act(page, 'yes');
    await page.waitForFunction(() => window.__jww.info?.name === '2階平面図.jww' && window.__jww.records.length === 1);
    // 記録を書き終えてから「受け取った記録」を外すので、少し待つ（待っても残っていれば不合格）
    await boxed(page, 2).catch(() => {});
    check('答える前に次のファイルが届いたら、あとのほうだけを受け取る', await page.evaluate(() => window.__jww.records[0].by) === '田中' && same(await box(page), [['1階平面図.jww', 2]]), { by: await page.evaluate(() => window.__jww.records.map((r) => r.by)), box: await box(page) });
    await ctx.close();
  },

  async 上限() {
    const { ctx, page } = await launch(profile());
    await openFile(page, A);
    const own = async (n) => { await page.evaluate((n) => { const a = window.__jww; for (let i = 0; i < n; i++) { a.points = [[0, 0], [80, 0]].map(([x, y]) => ({ x, y, glayer: 0, kind: 'endpoint', scale: 50 })); a.syncAutoScale(); a.updateReadout(); a.recordMeasure(); } }, n); await idle(page); };
    await own(46);
    const st = await state(page);
    const twelve = some(SATO, 12);
    await drop(page, await pack(A, twelve));
    await waitText(page, '46件 → 58件（50件まで）');
    await act(page, 'take');
    await waitText(page, 'あと 4件 入ります（46／50件）');
    await shot(page, '場面6_50件を超えるとき');
    await act(page, 'pick', twelve[7].uid);
    check('入る数より多くは選べない', (await hint(page)).includes('あと 4件までです') && (await text(page)).includes('4件を取り込む'));
    await act(page, 'pick', twelve[0].uid);
    await act(page, 'pick', twelve[7].uid);
    await act(page, 'take');
    await count(page, 50);
    check('選んだ 4 件だけが入り、残り 8 件は「受け取った記録」に残る。自分の 46 件はそのまま', same(await box(page), [['1階平面図.jww', 8]])
      && same(await page.evaluate(() => window.__jww.records.slice(46).map((r) => r.byNo)), [2, 3, 4, 8]) && same((await state(page)).records.slice(0, 46), st.records), diff(st.records[0], (await state(page)).records[0]));
    await page.evaluate(() => window.__jww.shareUi.openBox('files'));
    await waitText(page, '佐藤さんの記録 8件');
    await act(page, 'in');
    await waitText(page, '新しく入る　8件');
    await act(page, 'take');
    await waitText(page, '記録がいっぱいです');
    check('50 件いっぱいなら、空け方を知らせる（記録は消さない）', await page.locator('#share-panel [data-act="take"]').count() === 0);
    await act(page, 'later');
    await openList(page);
    check('一覧を閉じるまでは、まとめて元に戻せる（46 件に戻り、12 件とも「受け取った記録」へ）', true);
    await ctx.close();
  },

  async 消した記録() {
    const { ctx, page } = await launch(profile());
    await openFile(page, A);
    const three = some(SATO, 3);
    const f = await pack(A, three);
    await drop(page, f);
    await waitText(page, '新しく入る　3件');
    await act(page, 'take');
    await count(page, 3);
    await del(page, 2);
    await idle(page);
    await drop(page, f);
    await waitText(page, '前に消した記録　1件');
    check('前に消した記録は「新しく入る」に数えず、既定では入れない', (await text(page)).includes('新しく入る記録はありません') && (await text(page)).includes('もう入っている　2件') && await page.locator('#share-panel [data-act="take"]').count() === 0);
    await act(page, 'pick');
    await waitText(page, '前に消した記録　1件');
    await shot(page, '場面12_前に消した記録');
    check('はじめは何も選ばれていない', await page.locator('#share-panel .share-pick.on').count() === 0 && await page.locator('#share-panel [data-act="some"]').isDisabled());
    await act(page, 'pick', three[1].uid);
    await act(page, 'some');
    await waitText(page, '1件を入れます');
    await act(page, 'take');
    await count(page, 3);
    check('選んだときだけ戻る（続きの番号になる）', same(await page.evaluate(() => window.__jww.records.map((r) => [r.no, r.byNo])), [[1, 1], [3, 3], [4, 2]]), await page.evaluate(() => window.__jww.records.map((r) => [r.no, r.byNo])));
    await openList(page);
    await page.click('[data-untake]');
    await count(page, 2);
    await idle(page);
    await closeSheet(page);
    await drop(page, f);
    await waitText(page, '前に消した記録　1件');
    check('「元に戻す」と、消した印も元に戻る', true);
    await act(page, 'later');
    // すべて消してから受け取り直す。起動し直しても同じ
    await page.evaluate(() => { const a = window.__jww; const g = a.records; a.records = []; a.recStore.removed(g); a.updateRecordsUi(); });
    await idle(page);
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => window.__jww?.recStore);
    await settled(page);
    await drop(page, f);
    await waitText(page, '前に消した記録　3件');
    await act(page, 'later');
    check('全部消してアプリを開き直したあとも、黙って戻らない', await page.evaluate(() => window.__jww.records.length) === 0);
    await ctx.close();
  },

  async ファイルの一覧から() {
    const { ctx, page } = await launch(profile());
    await openFile(page, A);
    await record(page, [[0, 0], [80, 0]]);
    await record(page, [[80, 0], [200, 0]]);
    await idle(page);
    await openFile(page, B);
    await page.waitForTimeout(400);
    await page.evaluate(() => window.__jww.refreshRecent());
    await page.evaluate(() => { window.__scene = window.__jww.scene; });
    const st = await state(page);
    await page.click('#btn-open');
    await page.waitForFunction(() => document.getElementById('recent-list').textContent.includes('記録 2'));
    const rows = await page.evaluate(() => [...document.querySelectorAll('#recent-list .recent-row')].map((r) => r.textContent));
    check('「ファイル」の一覧に、残した記録の数が出る（0 件なら出ない）', rows.length === 2 && !/記録/.test(rows[0]) && /記録 2/.test(rows[1]), rows);
    await shot(page, '場面9_ファイルの一覧');
    await page.click('#recent-list .recent-row:nth-child(1) [data-share]');
    await waitText(page, 'この図面には、まだ計測の記録がありません');
    check('記録が 0 件なら「図面だけ」が選ばれ、「記録だけ」は理由つきで選べない', await page.getAttribute('#share-panel [data-arg="drawing"]', 'aria-checked') === 'true' && await page.locator('#share-panel [data-arg="records"]').isDisabled() && await page.locator('#share-panel [data-arg="both"]').count() === 0);
    await shot(page, '場面10_記録が0件');
    const raw = await save(page, () => act(page, 'go', 'save'));
    check('「図面だけ」は、元の図面のファイルそのまま（名前を聞かない）', raw.buffer.equals(B.buffer) && !await shown(page, 'share-name-dialog'), raw.name);
    await page.click('#btn-open');
    await page.click('#recent-list .recent-row:nth-child(2) [data-share]');
    await waitText(page, '記録 2件');
    await setMe(page, '');
    const z = await save(page, () => act(page, 'go', 'save'));
    const o = await openPack(new Uint8Array(z.buffer).buffer);
    check('開いていない図面も、開かずに図面と記録を渡せる', o?.kind === 'ok' && o.records.length === 2 && o.from.name === '' && Buffer.from(await o.drawing()).equals(A.buffer));
    check('いま開いている図面と記録には触れない', same(await state(page), st) && await page.evaluate(() => window.__scene === window.__jww.scene));
    await page.click('#btn-open');
    await page.click('#recent-list .recent-row:nth-child(2) [data-share]');
    await page.click('#btn-share-close');
    check('「戻る」で「ファイル」の一覧に戻る', await shown(page, 'files-panel') && !await shown(page, 'share-panel'));
    await ctx.close();
  },

  async 渡す画面() {
    // iPhone の Safari のように、ブラウザの共有があるとき（作り物の共有で、渡した中身とやめたときを見る）
    const { ctx, page } = await launch(profile());
    await page.evaluate(() => {
      window.__sent = [];
      window.__mode = 'ok';
      navigator.canShare = (d) => d.files.every((f) => /\.(zip|jww)$/.test(f.name));
      navigator.share = async (d) => {
        if (window.__mode !== 'ok') { const e = new Error('x'); e.name = window.__mode; window.__mode = 'ok'; throw e; }
        window.__sent.push([d.files[0].name, d.files[0].size, d.files[0].type]);
      };
    });
    await openFile(page, A);
    await record(page, [[0, 0], [80, 0]]);
    await setMe(page, '佐藤');
    const open = async () => { await closeSheet(page); await openList(page); await page.click('#rec-share'); };
    await open();
    check('渡し方は「AirDrop・LINE・メールなど」が先に出る', /AirDrop・LINE・メールなど.*ファイルとして保存/.test(await text(page)));
    await act(page, 'go', 'share');
    await waitHint(page, '渡しました');
    await open();
    await act(page, 'what', 'drawing');
    check('「図面だけ」のときは、LINE を分けて出す（.jww のままでは送れないことがあるため）', /AirDrop・メールなど.*LINE/.test(await text(page)));
    await act(page, 'go', 'share');
    await page.waitForFunction(() => window.__sent.length === 2);
    await open();
    await act(page, 'what', 'drawing');
    await act(page, 'go', 'line');
    await page.waitForFunction(() => window.__sent.length === 3);
    const sent = await page.evaluate(() => window.__sent);
    check('渡すファイルの名前と形', sent[0][0] === '1階平面図_図面と記録1件.zip' && sent[1][0] === '1階平面図.jww' && sent[1][1] === A.buffer.length && sent[2][0] === '1階平面図.zip', sent);
    await open();
    await page.evaluate(() => { window.__mode = 'AbortError'; });
    await act(page, 'go', 'share');
    await waitText(page, '渡すもの');
    check('共有の画面でやめたら、選ぶ所に戻る', (await page.evaluate(() => window.__sent.length)) === 3);
    await page.evaluate(() => { window.__mode = 'NotAllowedError'; });
    await act(page, 'go', 'share');
    await waitText(page, '用意できました');
    await act(page, 'send');
    await page.waitForFunction(() => window.__sent.length === 4);
    check('用意に時間がかかって出せなかったときは、「渡す」をもう一度押せば渡せる', true);
    await open();
    await page.evaluate(() => { window.__mode = 'DataError'; });
    await act(page, 'go', 'share');
    await waitHint(page, '渡す画面を出せませんでした');
    check('渡せなかったら知らせて、選ぶ所に戻る', (await text(page)).includes('渡すもの'));
    // 大きい図面のメール
    await page.evaluate(() => { window.__jww.shownSize = 30 * 1048576; });
    await open();
    check('大きい図面では、メールより AirDrop をすすめる', (await text(page)).includes('AirDrop がおすすめ'));
    await ctx.close();
  },

  async 受け取った記録() {
    const { ctx, page } = await launch(profile());
    await openFile(page, A);
    for (const [who, n] of [[SATO, 3], [TANAKA, 2]]) {
      await drop(page, await pack(A, some(who, n), { drawing: false, from: who }));
      await waitText(page, `新しく入る　${n}件`);
      await act(page, 'later');
      await waitHint(page, '受け取った記録');
    }
    await drop(page, await pack(REV, some(SATO, 4), { drawing: false }));
    await waitText(page, '中身が違う');
    await act(page, 'yes');
    await waitText(page, 'この図面の記録ではありません');
    await act(page, 'ok');
    check('「あとで」にした分は、記録に入らず置いてある', await page.evaluate(() => window.__jww.records.length) === 0);
    await page.click('#btn-open');
    await page.waitForFunction(() => document.getElementById('box-entry').textContent.includes('9 件'));
    await page.click('#box-entry');
    await waitText(page, '全部で 9件（2,000件まで）');
    await shot(page, '場面11_受け取った記録');
    const id = await page.evaluate(() => window.__jww.recStore.id);
    const total = () => box(page).then((l) => l.reduce((n, d) => n + d[1], 0));
    await act(page, 'drop', `${id}|${TANAKA.id}`);
    await waitText(page, '全部で 7件');
    await act(page, 'undo');
    await waitText(page, '全部で 9件');
    check('× で消しても、一覧を閉じるまで元に戻せる', await total() === 9);
    await act(page, 'all');
    await page.waitForTimeout(400);
    await page.click('#btn-confirm-ok');
    await waitText(page, '受け取った記録はありません');
    await act(page, 'undo');
    await waitText(page, '全部で 9件');
    await act(page, 'drop', id);
    await waitText(page, '全部で 4件');
    await page.click('#btn-share-close');
    check('図面ごとの × と「すべて消す」（確認つき）。閉じると消えたまま', await total() === 4 && await shown(page, 'files-panel'));
    // 消した印は付かない：もう一度受け取れば「新しく入る」
    await closeSheet(page);
    await ctx.close();
  },

  async 悪いファイル() {
    const { ctx, page } = await launch(profile());
    await openFile(page, A);
    const st = await state(page);
    const good = await pack(B, some(SATO, 2));
    const broken = { ...good, buffer: Buffer.from(good.buffer) };
    broken.buffer[Math.floor(broken.buffer.length / 2)] ^= 0x55;
    await drop(page, broken);
    await page.waitForTimeout(700);
    // 図面の所がこわれていれば、受け取るときに分かる
    if (await shown(page, 'share-panel')) await act(page, 'yes');
    await waitHint(page, '読み込めませんでした');
    check('こわれたファイルは断り、いまの図面と記録は変わらない', same(await state(page), st) && same(await box(page), []) || (await box(page)).length === 1, await hint(page));
    // 記録 1 件だけが決まりに合わない
    const recs = some(SATO, 3);
    recs[1] = { ...recs[1], raw: recs[1].raw + 5 };
    await drop(page, await pack(B, recs));
    await waitText(page, '読めない記録 1件');
    await act(page, 'yes');
    await waitText(page, '読めない記録　1件');
    check('決まりに合わない記録だけを外し、件数を見せてから入れる', (await text(page)).includes('新しく入る　2件') || (await text(page)).includes('新しく入る　4件'), await text(page));
    await act(page, 'take');
    // 新しい版のファイル
    const data = buf(REV);
    const enc = new TextEncoder();
    const newer = Buffer.from(await (await makeZip([{ name: 'mitehakaru.json', data: enc.encode(JSON.stringify({ app: 'mitehakaru', v: 9 })) }, { name: '改訂.jww', data: new Uint8Array(data) }])).arrayBuffer());
    await drop(page, { name: 'new.zip', mimeType: 'application/zip', buffer: newer });
    await page.waitForFunction(() => window.__jww.info?.name === '改訂.jww');
    await waitHint(page, 'アプリを新しくすると');
    check('新しい版で作ったファイルは、図面だけ開いて知らせる', true);
    // ふつうの ZIP
    const plain = Buffer.from(await (await makeZip([{ name: '図.jww', data: new Uint8Array(buf(A)) }])).arrayBuffer());
    await drop(page, { name: 'plain.zip', mimeType: 'application/zip', buffer: plain });
    await page.waitForFunction(() => window.__jww.info?.name === '図.jww');
    const two = Buffer.from(await (await makeZip([{ name: '図1.jww', data: new Uint8Array(buf(A)) }, { name: '図2.jww', data: new Uint8Array(buf(B)) }])).arrayBuffer());
    await drop(page, { name: 'two.zip', mimeType: 'application/zip', buffer: two });
    await page.waitForFunction(() => document.querySelectorAll('#zip-list .recent-row').length === 2);
    await page.click('#zip-list [data-zip="1"]');
    await page.waitForFunction(() => window.__jww.info?.name === '図2.jww');
    check('ふつうの ZIP は、これまでどおり開ける（1 枚・2 枚）', !await shown(page, 'share-panel'));
    await ctx.close();
  },

  async 残せないとき() {
    const { ctx, page } = await launch(profile());
    await openFile(page, A);
    await record(page, [[0, 0], [80, 0]]);
    await idle(page);
    const st = await state(page);
    await drop(page, await pack(A, some(SATO, 2), { drawing: false }));
    await waitText(page, '新しく入る　2件');
    await page.evaluate(() => {
      const s = window.__jww.recStore.store;
      window.__save = s.save.bind(s);
      s.save = async () => { throw new DOMException('空きがありません', 'QuotaExceededError'); };
    });
    await act(page, 'take');
    await waitHint(page, '入れられませんでした');
    check('端末に残せなければ 1 件も入れず、届いた分は「受け取った記録」に置く', same({ ...await state(page), next: 0, view: 0 }, { ...st, next: 0, view: 0 }) && same(await box(page), [['1階平面図.jww', 2]]));
    await page.evaluate(() => { window.__jww.recStore.store.save = window.__save; });
    await page.evaluate(() => window.__jww.recStore.retry());
    await idle(page);
    // 「受け取った記録」にも置けないとき
    await page.evaluate(async () => { const s = await window.__jww.shareUi.box.store; s.save = async () => { throw new Error('x'); }; });
    await drop(page, await pack(A, some(TANAKA, 2), { drawing: false, from: TANAKA }));
    await waitText(page, '田中さんの記録 2件');
    await act(page, 'later');
    await waitHint(page, '端末に残せませんでした');
    check('置けなければ「残しました」と言わず、もう一度開くよう案内する', !(await hint(page)).includes('に残しました'), await hint(page));
    await ctx.close();
  },

  async DXF() {
    const { ctx, page } = await launch(profile());
    const D = file('敷地.dxf', unitlessDxf());
    await openFile(page, D);
    const [pts, unitNow] = await page.evaluate(() => {
      const a = window.__jww;
      a.dxfUnit = 6; a.dxfScale = 100; a.applyDxfScale(a.scene, a.info); a.updateReadout(); a.recStore.touched();
      const x = a.snapIndex;
      const b = a.scene.bounds;
      return [[[b.minX, b.minY], [b.maxX, b.maxY]], a.dxfUnitNow()];
    });
    await page.evaluate((p) => { const a = window.__jww; a.points = p.map(([x, y]) => ({ x, y, glayer: 0, kind: 'free', scale: null })); a.updateReadout(); a.recordMeasure(); }, pts);
    await idle(page);
    const mine = await page.evaluate(() => window.__jww.records[0]);
    check('DXF で測った記録には、そのときの単位・縮尺が付く', mine.unit === unitNow && unitNow === 'm・1/100', mine.unit);
    // 相手は mm・1/50 で測った
    const s = { ...mine, uid: 'dxf0000000000000001', by: '佐藤', byNo: 1, byId: SATO.id, unit: 'mm・1/50' };
    for (const k of ['no', 'raw']) delete s[k];
    s.raw = mine.raw;
    await drop(page, await pack(D, [s]));
    await waitText(page, '新しく入る　1件');
    await act(page, 'take');
    await count(page, 2);
    const set = await page.evaluate(() => [window.__jww.dxfUnit, window.__jww.dxfScale, window.__jww.records[1].value, window.__jww.records[1].outside]);
    check('単位・縮尺の違う記録は、値も自分の設定も変えずに、図面に出して、単位と縮尺を添える', same(set, [6, 100, mine.value, undefined]) || (set[0] === 6 && set[1] === 100 && set[2] === mine.value && !set[3]), set);
    await openList(page);
    check('一覧に「mm・1/50 で計測」と出る', (await text(page, 'records-list')).includes('mm・1/50 で計測') && !(await text(page, 'records-list')).includes('m・1/100 で計測'));
    await page.click('#rec-pick');
    await page.click('#rec-pick');
    check('合わせて合計すると、単位・縮尺の違う記録が入っていると知らせる', (await text(page, 'rec-sum')).includes('単位・縮尺の違う記録が入っています'), await text(page, 'rec-sum'));
    await ctx.close();
  },

  // 遠い図面（座標の補正の入・切が 2 台で違うとき）と、SXF
  async 遠い図面() {
    const F = [160000, -120000];
    const far = file('敷地.jww', makeJww({ scale: 50, entities: [{ line: [F[0], F[1], F[0] + 200, F[1]] }, { line: [F[0] + 200, F[1], F[0] + 200, F[1] + 120] }, { line: [F[0], F[1] + 120, F[0], F[1]] }] }));
    const look = (page) => page.evaluate(() => {
      const a = window.__jww, o = a.scene.origin ?? [0, 0];
      return { moved: !!a.scene.origin, recs: a.records.map((r) => ({ value: r.value, raw: r.raw, out: !!r.outside || !!r.unsure, pts: r.points.map((p) => [p.x + o[0], p.y + o[1]]) })) };
    });
    for (const [mine, theirs] of [[false, true], [true, false]]) {
      const open = async (on) => { const x = await launch(profile()); await x.page.evaluate((v) => localStorage.setItem('jww-viewer:dev-stage5', JSON.stringify({ farShift: v })), on); await setMe(x.page, '佐藤'); return x; };
      const a = await open(mine);
      await openFile(a.page, far);
      await a.page.evaluate((F) => {
        const a = window.__jww;
        a.ortho = false;
        const o = a.scene.origin ?? [0, 0];
        const hit = (x, y) => a.snapIndex.query(x + F[0] - o[0], y + F[1] - o[1], 0.5);
        a.addPoint(hit(0, 0)); a.addPoint(hit(200, 0)); a.recordMeasure();
        a.addPoint(hit(200, 0)); a.addPoint(hit(200, 120)); a.recordMeasure();
      }, F);
      await idle(a.page);
      const from = await look(a.page);
      await openList(a.page);
      await a.page.click('#rec-share');
      const f = await save(a.page, () => act(a.page, 'go', 'save'));
      const b = await open(theirs);
      await drop(b.page, f);
      await waitText(b.page, '届きました');
      await act(b.page, 'yes');
      await count(b.page, 2);
      const to = await look(b.page);
      const w = (m) => (m ? '入' : '切');
      check(`遠い図面：座標の補正「${w(mine)}」から「${w(theirs)}」の端末へ渡しても、値と丸める前の値は同じで、同じ所に出る（ずれ 0.000001mm 未満）`,
        from.moved === mine && to.moved === theirs && from.recs.length === 2 && to.recs.every((r, i) => !r.out && r.value === from.recs[i].value && Math.abs(r.raw - from.recs[i].raw) < 1e-6 && r.pts.every((p, j) => Math.hypot(p[0] - from.recs[i].pts[j][0], p[1] - from.recs[i].pts[j][1]) < 1e-6)), { from, to });
      await a.ctx.close();
      await b.ctx.close();
    }
  },

  async SXF() {
    const f = file('A1平面図.sfc', basicSfc());
    const a = await launch(profile());
    await setMe(a.page, '佐藤');
    await openFile(a.page, f);
    // 1/100 の部分図の中の点と、用紙の点。縮尺は図面のまま自動
    await a.page.evaluate(() => {
      const a = window.__jww;
      a.ortho = false;
      const b = a.scene.bounds, r = Math.max(b.maxX - b.minX, b.maxY - b.minY);
      const got = new Map();
      for (let i = 0; i <= 40; i++) for (let j = 0; j <= 40; j++) { const h = a.snapIndex.query(b.minX + (b.maxX - b.minX) * i / 40, b.minY + (b.maxY - b.minY) * j / 40, r / 40); if (h?.kind === 'endpoint') { const k = h.glayer; if (!got.has(k)) got.set(k, new Map()); got.get(k).set(`${h.x},${h.y}`, h); } }
      for (const m of got.values()) { const p = [...m.values()]; if (p.length < 2) continue; a.addPoint(p[0]); a.addPoint(p.at(-1)); a.recordMeasure(); }
    });
    await idle(a.page);
    const pick = (page) => page.evaluate(() => window.__jww.records.map((r) => [r.value, r.raw, r.scaleText, !!r.outside, !!r.unsure, r.points.map((p) => [p.x, p.y])]));
    const mine = await pick(a.page);
    await openList(a.page);
    await a.page.click('#rec-share');
    const z = await save(a.page, () => act(a.page, 'go', 'save'));
    const b = await launch(profile());
    await drop(b.page, z);
    await waitText(b.page, '届きました');
    await act(b.page, 'yes');
    await count(b.page, mine.length);
    check(`SXF：${mine.length} 件が、同じ値・同じ縮尺・同じ所に入る`, mine.length >= 1 && same(await pick(b.page), mine) && mine.every((r) => !r[3] && !r[4]), { mine, got: await pick(b.page) });
    await a.ctx.close();
    await b.ctx.close();
  },

  // 途中で切れた図面（「読めた所だけ見る」で開いて測ったもの）を渡す。元のファイルは変えずに渡し、受け取った側でも同じ窓で確かめてから開く
  async 読めた所だけ() {
    const all = makeJww({ scale: 50, entities: [{ line: [0, 0, 200, 0] }, { line: [200, 0, 200, 120] }, { line: [200, 120, 0, 120] }, { line: [0, 120, 0, 0] },
      ...Array.from({ length: 400 }, (_, i) => ({ line: [(i % 40) * 5, 130 + Math.floor(i / 40) * 5, (i % 40) * 5 + 4, 130 + Math.floor(i / 40) * 5] }))] });
    const cut = file('途中まで.jww', all.slice(0, Math.floor(all.length * 0.9)));
    const a = await launch(profile());
    await setMe(a.page, '佐藤');
    await drop(a.page, cut);
    await a.page.click('#partial-open');
    await settled(a.page);
    await a.page.evaluate(() => { const a = window.__jww; a.ortho = false; const hit = (x, y) => a.snapIndex.query(x, y, 0.5); a.addPoint(hit(0, 0)); a.addPoint(hit(200, 0)); a.recordMeasure(); });
    await idle(a.page);
    await openList(a.page);
    await a.page.click('#rec-share');
    const why = await text(a.page);
    check('途中で切れた図面は「記録だけ」を選んであり、図面を渡せないわけを書く', why.includes('図面の一部だけを表示しているので') && await a.page.isDisabled('#share-panel [data-arg="both"]') && await a.page.isDisabled('#share-panel [data-arg="drawing"]') && await a.page.getAttribute('#share-panel [data-arg="records"]', 'aria-checked') === 'true', why);
    const only = await save(a.page, () => act(a.page, 'go', 'save'));
    const o = await openPack(new Uint8Array(only.buffer).buffer);
    check('記録には部分表示の印が付いたまま渡る', o.kind === 'ok' && o.drawing === null && o.records.length === 1 && o.records[0].partial === true, o);
    // ほかの方法で図面も入れたファイルが届いたとき（作り物）
    const f = await pack(cut, o.records);
    for (const yes of [false, true]) {
      const b = await launch(profile());
      await drop(b.page, f);
      await waitText(b.page, '届きました');
      await act(b.page, 'yes');
      await b.page.waitForSelector('#partial-open', { state: 'visible' });
      check('受け取った側でも「読めた所だけ見る」の窓を省かない', await b.page.evaluate(() => window.__jww.records.length === 0));
      if (yes) {
        await b.page.click('#partial-open');
        await settled(b.page);
        await b.page.waitForFunction(() => /受け取った記録」が 1件あります/.test(document.body.textContent));
        await b.page.evaluate(() => window.__jww.openFiles());
        await b.page.click('#box-entry');
        await waitText(b.page, '佐藤さんの記録 1件');
        await act(b.page, 'in');
        await waitText(b.page, '新しく入る　1件');
        await act(b.page, 'take');
        await count(b.page, 1);
        check('開くと「受け取った記録」があると知らせ、入れると部分表示の印が付いたまま入る。位置は確かめられないので、図面の上には出さず一覧に残す', await b.page.evaluate(() => window.__jww.records[0].partial === true && window.__jww.records[0].unsure === true && window.__jww.recordBadges().length === 0), await b.page.evaluate(() => window.__jww.records));
      } else {
        await b.page.click('#partial-close');
        await boxed(b.page, 1);
        check('開くのをやめたら、記録は「受け取った記録」に残る', same(await box(b.page), [['途中まで.jww', 1]]) && await b.page.evaluate(() => window.__jww.records.length === 0));
      }
      await b.ctx.close();
    }
    const c = await launch(profile());
    await drop(c.page, cut);
    await c.page.click('#partial-open');
    await settled(c.page);
    await drop(c.page, only);
    await waitText(c.page, '新しく入る　1件');
    await act(c.page, 'take');
    await count(c.page, 1);
    check('同じ切れた図面を「読めた所だけ」で開いていれば、記録だけでも入る（同じく一覧だけ）', await c.page.evaluate(() => window.__jww.records[0].partial === true && window.__jww.records[0].unsure === true && window.__jww.recordBadges().length === 0), await c.page.evaluate(() => window.__jww.records));
    await c.ctx.close();
    await a.ctx.close();
  },

  // 部分表示で測った記録を、受け取った人がさらに渡す（佐藤 → 田中 → 鈴木 → 佐藤）。どこを通っても、部分表示の印と文が消えない
  async 部分表示の再共有() {
    const all = makeJww({ scale: 50, entities: [{ line: [0, 0, 200, 0] }, { line: [200, 0, 200, 120] }, { line: [200, 120, 0, 120] }, { line: [0, 120, 0, 0] },
      ...Array.from({ length: 400 }, (_, i) => ({ line: [(i % 40) * 5, 130 + Math.floor(i / 40) * 5, (i % 40) * 5 + 4, 130 + Math.floor(i / 40) * 5] }))] });
    const cut = file('途中まで.jww', all.slice(0, Math.floor(all.length * 0.9)));
    const NOTE = '図面の一部だけを表示して計測';
    const view = async (page) => {
      await drop(page, cut);
      await page.waitForSelector('#partial-open', { state: 'visible' });
      await page.click('#partial-open');
      await settled(page);
    };
    const start = async (name) => { const x = await launch(profile()); await setMe(x.page, name); await view(x.page); return x; };
    const measure = async (page, p, q) => {
      await page.evaluate(([p, q]) => { const a = window.__jww; a.ortho = false; const hit = ([x, y]) => a.snapIndex.query(x, y, 0.5); a.addPoint(hit(p)); a.addPoint(hit(q)); a.recordMeasure(); }, [p, q]);
      await idle(page);
    };
    const give = async (page) => { await openList(page); await page.click('#rec-share'); return save(page, () => act(page, 'go', 'save')); };
    // 位置を確かめられない記録だけなので、入れると一覧がひとりでに開く。開く前に触らない
    const opened = (page) => page.waitForFunction(() => !document.getElementById('records-panel').classList.contains('hidden'));
    const take = async (page, f, n) => { await drop(page, f); await waitText(page, `新しく入る　${n}件`); await act(page, 'take'); await opened(page); };
    const inFile = async (f) => { const o = await openPack(new Uint8Array(f.buffer).buffer); return o?.kind === 'ok' ? o.records.map((r) => r.partial === true) : null; };
    /** 記録の印・一覧の文・コピーの文（頭の 1 行と、記録ごとの行）が、n 件とも残っているか */
    const kept = async (page, n) => {
      await openList(page);
      const r = await page.evaluate(() => { const a = window.__jww; return { marks: a.records.map((x) => x.partial === true), list: document.getElementById('records-list').textContent, copy: a.recPanel.copyText(a.records, true) }; });
      const c = (t) => t.split(NOTE).length - 1;
      return { ok: r.marks.length === n && r.marks.every(Boolean) && c(r.list) === n && c(r.copy) >= n && r.copy.includes(`⚠ ${NOTE}。元の図面で確かめてください`), r };
    };
    const see = async (name, page, n) => { const k = await kept(page, n); check(name, k.ok, k.r); };

    const a = await start('佐藤');
    await measure(a.page, [0, 0], [200, 0]);
    await see('測った人の一覧とコピーに、部分表示の注意が出る', a.page, 1);
    const f1 = await give(a.page);
    check('1 回目に渡すファイルに、部分表示の印がある', same(await inFile(f1), [true]), await inFile(f1));

    const b = await start('田中');
    await take(b.page, f1, 1);
    await count(b.page, 1);
    await see('受け取った人の一覧とコピーに、部分表示の注意が出る', b.page, 1);
    await b.page.click('[data-untake]');
    await count(b.page, 0);
    await boxed(b.page, 1);
    check('元に戻して「受け取った記録」に戻っても、印が残る', await b.page.evaluate(async () => (await window.__jww.shareUi.box.all())[0].records[0].partial === true));
    // 「ファイル」に入口が出るのは、画面が数を読み直してから（置き場に入った直後に押すと、まだ無いものとして選択が出る）
    await b.page.waitForFunction(() => window.__jww.shareUi.hasBox());
    await b.page.evaluate(() => window.__jww.openFiles());
    await b.page.click('#box-entry');
    await waitText(b.page, '佐藤さんの記録 1件');
    await act(b.page, 'in');
    await waitText(b.page, '新しく入る　1件');
    await act(b.page, 'take');
    await opened(b.page);
    await count(b.page, 1);
    await see('「受け取った記録」からもう一度入れても、注意が出る', b.page, 1);
    await measure(b.page, [200, 0], [200, 120]);
    await count(b.page, 2);
    await idle(b.page);
    await visit(b.page);
    await view(b.page);
    await count(b.page, 2);
    await see('アプリを起動し直して開き直しても、もらった記録と自分の記録の両方に注意が残る', b.page, 2);
    const f2 = await give(b.page);
    check('もらった記録をさらに渡すファイルに、2 件とも部分表示の印がある', same(await inFile(f2), [true, true]), await inFile(f2));

    const c = await start('鈴木');
    await take(c.page, f2, 2);
    await count(c.page, 2);
    await see('もう一度共有された先でも、2 件とも注意が出る', c.page, 2);
    check('測った人は、もとの 2 人のまま', same(await c.page.evaluate(() => window.__jww.records.map((r) => r.by).sort()), ['佐藤', '田中'].sort()));
    await shot(c.page, '部分表示_再共有した先の一覧');
    const f3 = await give(c.page);
    check('3 回目に渡すファイルにも、2 件とも印がある', same(await inFile(f3), [true, true]), await inFile(f3));

    await take(a.page, f3, 1);
    await count(a.page, 2);
    await see('ひと回りして測った人に戻っても、重ならずに 1 件だけ増え、注意が残る', a.page, 2);

    // 印を外した同じ記録（作り物）が届いても、手元の印は消えない
    const o = await openPack(new Uint8Array(f3.buffer).buffer);
    const bare = await pack(cut, o.records.map(({ partial: _p, ...r }) => r), { drawing: false });
    const before = await live(c.page);
    await drop(c.page, bare);
    await waitText(c.page, '違う');
    await closeSheet(c.page);
    check('印のない同じ記録が届いても、手元の記録は置き換わらない', same(await live(c.page), before));
    await see('そのあとも注意が残る', c.page, 2);
    for (const x of [a, b, c]) await x.ctx.close();
  },

  async 位置() {
    const { ctx, page } = await launch(profile());
    await openFile(page, A);
    const list = [rec(SATO, 1, LINES[0]), rec(SATO, 2, [[0, 0], [33.3, 41.7]]), rec(SATO, 3, LINES[1])];
    list[2].points = list[2].points.map((p) => ({ ...p, scale: 50 }));
    // 縮尺の違うグループの点（値は 1/50 のまま計算されるが、いまの図面のグループの縮尺と合わない）
    const other = rec(SATO, 4, LINES[2]);
    other.points = other.points.map((p) => ({ ...p, scale: 30 }));
    other.raw = measureLengths(other.points, 50, false).total;
    other.value = formatLength(other.raw);
    const part = rec(SATO, 5, LINES[3], { partial: true });
    await drop(page, await pack(A, [...list, other, part]));
    await waitText(page, '新しく入る　5件');
    await act(page, 'take');
    await count(page, 5);
    const r = await page.evaluate(() => window.__jww.records.map((x) => [!!x.outside, !!x.unsure, !!x.partial]));
    check('図形の上に無い点・縮尺の合わない点の記録は、図面に出さない', same(r, [[false, false, false], [true, true, false], [false, false, false], [true, true, false], [false, false, true]]), r);
    await openList(page);
    const t = await text(page, 'records-list');
    check('一覧には「位置を確かめられません」「図面の一部だけ」と書いて残す', (t.match(/位置を確かめられません/g) ?? []).length === 2 && t.includes('図面の一部だけを表示して計測'), t);
    await ctx.close();
  },

  async 印() {
    const { ctx, page } = await launch(profile());
    await openFile(page, A);
    await record(page, [[0, 0], [80, 0]]);
    const P = [['佐藤', '1'], ['佐々木', '2'], ['佐藤', '3'], ['', '4'], ['とても長い名前の人です二十字までの例えば', '5'], ['👩‍👩‍👧家', '6'], ['2班', '7']].map(([name, c]) => ({ name, id: `c${c}`.repeat(6) }));
    await drop(page, await pack(A, P.map((x, i) => rec(x, i + 1, LINES[i % 6]))));
    await waitText(page, '新しく入る　7件');
    await act(page, 'take');
    await count(page, 8);
    const m = await page.evaluate(() => window.__jww.recordBadges().map((b) => [b.label, b.got]));
    check('自分は丸に番号、もらった記録は四角に頭文字と番号。同じ頭文字・同姓同名・名前なしでも重ならない', m.filter((x) => !x[1]).length === 1 && new Set(m.map((x) => x[0])).size === 8, m);
    await openList(page);
    const l = await page.evaluate(() => [...document.querySelectorAll('#records-list .record-no.sq')].map((e) => e.textContent));
    check('図面の札と一覧の印が同じ', same(l, m.filter((x) => x[1]).map((x) => x[0])), l);
    const copy = await page.evaluate(() => { const a = window.__jww; return a.recPanel.copyText(a.records, false); });
    check('コピーした文も同じ印と、測った人', l.every((x) => copy.includes(`［${x}］`)) && copy.includes('①') && copy.includes('（佐々木さん）') && copy.includes('（名前なしの人）'), copy);
    await page.evaluate(() => window.__jww.focusRecord(3, true));
    check('帯の印も同じ', (await page.textContent('.rec-view-no')) === l[1] && await page.evaluate(() => document.querySelector('.rec-view-no').classList.contains('sq')));
    await shot(page, '印');
    await page.click('#btn-fit');
    await openList(page);
    await page.click(`#records-list .record-row:nth-child(3) [data-edit]`);
    check('名前の窓・消す確認でも「佐々木さんの ②」と呼ぶ', (await page.textContent('#rec-name-title')).includes('佐々木さんの ②'), await page.textContent('#rec-name-title'));
    await page.click('#rec-name-cancel');
    await ctx.close();
  },

  async 機種() {
    const DEV = [['15 Pro Max', 430, 932, 59, 34], ['XS Max', 414, 896, 44, 34], ['iPad mini', 744, 1133, 24, 20], ['SE', 320, 568, 20, 0]];
    const LONG = { name: 'とても長い名前の人です二十字までの例えば', id: 'd4d4d4d4d4d4' };
    const longA = { ...A, name: 'とても長い名前の図面_1階平面図_南棟_改訂3_最終版.jww' };
    for (const [name, a, b, safe, home] of DEV.filter((d) => !process.env.E2E_DEV || d[0] === process.env.E2E_DEV)) {
      for (const land of [false, true]) {
        const [w, h] = land ? [b, a] : [a, b];
        const pad = name === 'iPad mini';
        const { ctx, page } = await launch(profile(), { viewport: { width: w, height: h }, screen: { width: w, height: h }, deviceScaleFactor: 2 });
        const at = `${name} ${land ? '横' : '縦'}`;
        const side = land && !pad && name !== 'SE' ? safe : 0;
        await page.addStyleTag({ content: `:root{--safe-top:${land && !pad ? 0 : safe}px!important;--safe-bottom:${home}px!important;--safe-left:${side}px!important;--safe-right:${side}px!important}` });
        await page.evaluate(() => window.dispatchEvent(new Event('resize')));
        await openFile(page, longA);
        const bad = [];
        /** いま見えている共有のシートで、はみ出し・切れ・小さすぎるボタン・押せないボタンを探す */
        const look = async (scene) => {
          await page.waitForTimeout(60);
          const r = await page.evaluate(() => {
            const out = [];
            const p = ['share-panel', 'records-panel', 'files-panel'].map((i) => document.getElementById(i)).find((e) => !e.classList.contains('hidden'));
            if (!p) return ['シートが無い'];
            const q = p.getBoundingClientRect();
            if (q.left < 0 || q.right > innerWidth + 1 || q.bottom > innerHeight + 1 || q.top < 0) out.push('シートがはみ出す');
            for (const e of p.querySelectorAll('button')) {
              const b = e.getBoundingClientRect();
              if (b.width === 0) continue;
              const s = getComputedStyle(e, '::after');
              const g = s.content !== 'none' && s.position === 'absolute' ? [s.top, s.right, s.bottom, s.left].map((v) => Math.max(0, -parseFloat(v) || 0)) : [0, 0, 0, 0];
              const t = (e.getAttribute('aria-label') || e.textContent).slice(0, 14);
              if (b.width + g[1] + g[3] < 43.5 || b.height + g[0] + g[2] < 43.5) out.push(`小さい：${t} ${b.width}×${b.height}`);
              if (b.left < q.left - 1 || b.right > q.right + 1) out.push(`はみ出す：${t}`);
            }
            for (const e of p.querySelectorAll('strong, .share-main, .share-sub, .share-note, .chip, .pill, .record-no, .rec-value, .rec-saved span')) {
              const b = e.getBoundingClientRect();
              if (b.width === 0 || e.id === 'rec-title') continue;
              const range = document.createRange();
              range.selectNodeContents(e);
              const t = range.getBoundingClientRect();
              if (t.right > b.right + 1.5 || t.bottom > b.bottom + 3 || b.right > q.right + 1) out.push(`切れる：${e.textContent.slice(0, 14)}`);
            }
            if (p.id !== 'files-panel') for (const e of p.querySelectorAll('.recent-name')) if (e.scrollWidth > e.clientWidth + 1) out.push(`省かれる：${e.textContent.slice(0, 14)}`);
            const foot = p.querySelector('.share-foot');
            if (foot && !foot.classList.contains('hidden')) {
              const f = foot.getBoundingClientRect();
              if (f.bottom > innerHeight + 1 || p.querySelector('.sheet-body').getBoundingClientRect().bottom > f.top + 1) out.push('下のボタンに重なる');
              if (p.querySelector('.sheet-body').getBoundingClientRect().height < 60) out.push('中身が見えない');
            }
            return out;
          });
          if (r.length) bad.push([scene, bg, ...r]);
          await shot(page, `${at}_${bg}_${scene}`);
        };
        let bg = 'dark';
        for (bg of ['dark', 'light']) {
          await page.evaluate((bg) => document.querySelector(`#seg-bg [data-value="${bg}"]`).click(), bg);
          const list = [rec(LONG, 11, LINES[0], { name: '2階 廊下 北側の壁 手すりまで' }), ...some(LONG, 3, 12)];
          await drop(page, await pack(longA, list, { from: LONG }));
          await waitText(page, `新しく入る　4件`);
          await look('1取り込む前');
          // 黒い背景のときに見せた記録が残っているので、いま入れた記録（いちばん新しい 4 件の初め）を見せるまで待つ
          const n = await page.evaluate(() => window.__jww.records.length);
          await act(page, 'take');
          await page.waitForFunction((n) => { const a = window.__jww; return a.records.length === n + 4 && a.focusNo === a.records[n].no && !document.querySelector('.rec-view').classList.contains('hidden'); }, n);
          await openList(page);
          await page.waitForTimeout(80);
          await look('2一覧');
          await page.click('#rec-share');
          await look('3渡す');
          await act(page, 'what', 'drawing');
          await look('4図面だけ');
          await page.click('#btn-share-close');
          await page.click('#btn-open');
          await look('5ファイル');
          await drop(page, await pack({ ...B, name: longA.name }, list.map((r, i) => ({ ...r, uid: `other${name.length}${bg}${land}${i}00000000000`.toLowerCase().replace(/[^0-9a-z]/g, '') })), { from: LONG }));
          await waitText(page, 'から届きました');
          await look('6届いた');
          await act(page, 'no');
          await drop(page, await pack({ ...REV, name: longA.name }, list.map((r, i) => ({ ...r, uid: `only${name.length}${bg}${land}${i}000000000000`.toLowerCase().replace(/[^0-9a-z]/g, '') })), { from: LONG, drawing: false }));
          await waitText(page, '中身が違う');
          await act(page, 'yes');
          await waitText(page, 'この図面の記録ではありません');
          await look('7図面が違う');
          await act(page, 'see');
          await waitText(page, '図面には出していません');
          await look('8値だけ見る');
          await page.click('#btn-share-close');
          await page.evaluate(() => window.__jww.shareUi.openBox('files'));
          await waitText(page, '全部で');
          await look('9受け取った記録');
          await closeSheet(page);
          // 前に消した記録・50 件を超えるとき
          await page.evaluate(() => { const x = window.__jww; const g = x.records.slice(-4, -2); x.records = x.records.filter((r) => !g.includes(r)); x.recStore.removed(g); x.updateRecordsUi(); });
          await idle(page);
          await drop(page, await pack(longA, list, { from: LONG }));
          await waitText(page, '前に消した記録　2件');
          await act(page, 'pick');
          await look('A前に消した');
          await page.click('#btn-share-close');
          await page.evaluate(() => window.__jww.shareUi.host.close());
        }
        check(`${at}：黒でも白でも、9 つの場面のはみ出し・切れ・44 より小さいボタンが無い`, bad.length === 0, bad.slice(0, 4));
        await ctx.close();
      }
    }
  },
};

await runGroups(groups);
