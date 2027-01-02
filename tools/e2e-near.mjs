// 近くのミテハカールへ直接送る画面（1.7.0 段階 D）：送る側・受け取る側の場面、6 桁、同意、進み具合、中断と続きから、
// 送りかけ・受け取りかけ、届いた品を段階 B の確かめに渡す所を、2 台分のブラウザで確かめる。
// 通信そのもの（iPhone 側の橋渡しと通信の部品）は、代わりの模型（tools/near-fake.js）に置き換えている。
// 通信の確かめは Mac の検査（ios/LinkKit の 58 本）とシミュレーター 2 台の検査で行う。決まりの検査は verify-near.ts。
// 引数：確かめる組だけ。E2E_BROWSER=webkit で WebKit。E2E_SHOTS=フォルダ で、場面ごとの画面を残す
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { chromium, devices, webkit } from 'playwright';
import { A, B, check, idle, isWebkit, live, nameIt, openFile, openList, profile, record, runGroups, same, serve, settled, shown, visit } from './rec-kit.mjs';

await serve(Number(process.env.REC_PORT ?? 5369));

const FAKE = path.join(import.meta.dirname, 'near-fake.js');
const SHOTS = process.env.E2E_SHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const shot = async (page, name) => { if (SHOTS) { await page.waitForTimeout(250); await page.screenshot({ path: path.join(SHOTS, `${name}.png`) }); } };

// ---------- 2 台をつなぐ線 ----------
const other = new Map();
let cutNow = false;
let queue = Promise.resolve();
const relay = (ctx, json) => {
  const to = other.get(ctx);
  if (!to || cutNow) return;
  queue = queue.then(() => to().evaluate((j) => window.__wireIn?.(j), json).catch(() => {}));
};
const start = async (dir, { fake = true, device = 'iPhone 14 Pro' } = {}) => {
  const ctx = await (isWebkit ? webkit : chromium).launchPersistentContext(dir, {
    ...devices[device], hasTouch: true,
    ...(isWebkit ? {} : { args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--remote-debugging-port=0'] }),
  });
  ctx.setDefaultTimeout(8000);
  if (fake) {
    await ctx.exposeFunction('__wireOut', (json) => relay(ctx, json));
    await ctx.addInitScript({ path: FAKE });
  }
  const page = ctx.pages()[0] ?? await ctx.newPage();
  await visit(page);
  return { ctx, page };
};
const setMe = (page, name) => page.evaluate((name) => { const k = 'jww-viewer:share-me'; const v = JSON.parse(localStorage.getItem(k) ?? '{}'); localStorage.setItem(k, JSON.stringify({ ...v, name, asked: true })); }, name);
/** 送る人（佐藤）と受け取る人（田中）の 2 台 */
const two = async () => {
  cutNow = false;
  const a = await start(profile());
  const b = await start(profile());
  other.set(a.ctx, () => a.other);
  other.set(b.ctx, () => b.other);
  a.other = b.page;
  b.other = a.page;
  await setMe(a.page, '佐藤');
  await setMe(b.page, '田中');
  return { a, b, p: a.page, q: b.page, close: async () => { await a.ctx.close(); await b.ctx.close(); } };
};
/** アプリを終わらせて開き直す */
const relaunch = async (x) => { await x.page.reload({ waitUntil: 'load' }); await x.page.waitForFunction(() => window.__jww?.recStore); };

const ctl = (page, o) => page.evaluate((o) => Object.assign(window.__nearCtl, o), o);
const fake = (page) => page.evaluate(() => window.__nearCtl.state());
const calls = (page, name) => page.evaluate((name) => window.__nearCtl.calls.filter((c) => c[0] === name).map((c) => c[1] ?? null), name);
const events = (page, side, type) => page.evaluate(([side, type]) => window.__nearCtl.log.filter((e) => e.side === side && e.type === type), [side, type]);
const rest = (page) => page.evaluate(() => window.__nearCtl.rest());
const back = (page) => page.evaluate(() => window.__nearCtl.back());
const cut = async (p, q) => { cutNow = true; await p.evaluate(() => window.__nearCtl.cut()); await q.evaluate(() => window.__nearCtl.cut()); };
const mend = async (p, q) => { cutNow = false; await q.evaluate(() => window.__nearCtl.mend()); await p.evaluate(() => window.__nearCtl.mend()); };

const act = (page, name, arg) => page.click(`#share-panel [data-act="${name}"]${arg === undefined ? '' : `[data-arg="${arg}"]`}`);
const text = (page, id = 'share-panel') => page.evaluate((id) => document.getElementById(id).textContent, id);
const title = (page) => text(page, 'share-title');
const waitText = (page, t, ms = 8000) => page.waitForFunction((t) => !document.getElementById('share-panel').classList.contains('hidden') && document.getElementById('share-panel').textContent.includes(t), t, { timeout: ms });
const waitHint = (page, t) => page.waitForFunction((t) => document.getElementById('hint').textContent.includes(t), t);
const count = (page, n) => page.waitForFunction((n) => window.__jww.records.length === n, n);
const has = (page, sel) => page.evaluate((sel) => !!document.querySelector(sel), sel);
const digits = (page) => page.evaluate(() => document.querySelector('#share-panel .near-digits')?.textContent ?? '');
const go = (page) => page.evaluate(() => ({
  amount: document.getElementById('near-amount')?.textContent ?? '', left: document.getElementById('near-left')?.textContent ?? '', state: document.getElementById('near-state')?.textContent ?? '',
  path: document.getElementById('near-path')?.textContent ?? '', advice: document.getElementById('near-advice')?.textContent ?? '', bar: parseFloat(document.getElementById('near-bar')?.style.width ?? '0'),
  held: document.getElementById('near-state')?.classList.contains('held') ?? false,
}));
const waitState = (page, t, ms = 8000) => page.waitForFunction((t) => (document.getElementById('near-state')?.textContent ?? '').includes(t), t, { timeout: ms });
const sheetOpen = (page) => shown(page, 'share-panel');
const closeSheet = (page) => page.evaluate(() => window.__jww.openSheet(null));
const box = (page) => page.evaluate(async () => (await window.__jww.shareUi.box.all()).map((d) => [d.name, d.records.length]));
const strip = (l) => l.map(({ no, ...r }) => r);
/** 画面が消えないようにする抑止は iPhone 側の仕事なので、ここでは見ない */

/** 送る人：図面を開いて 3 件測る */
const measured = async (p, f = A) => {
  await openFile(p, f);
  await record(p, [[0, 0], [80, 0]]);
  await nameIt(p, 1, '廊下 南側');
  await record(p, [[80, 0], [200, 0]]);
  await record(p, [[0, 0], [80, 0], [80, 120], [0, 120]], 'area');
  await idle(p);
  return live(p);
};
/** 受け取る人：「ファイル」→「近くから受け取る」 */
const openRecv = async (q) => {
  await q.evaluate(() => window.__jww.openFiles());
  await q.click('#btn-near-recv');
  await waitText(q, '待っています');
};
/** 送る人：「計測の記録」→「共有」→（渡すもの）→「近くのミテハカールへ」 */
const openShare = async (p, what) => {
  await openList(p);
  await p.click('#rec-share');
  if (what) await act(p, 'what', what);
};
const sendNear = async (p, what) => {
  await openShare(p, what);
  await act(p, 'go', 'near');
};
/** 6 桁を両方が「同じ」と答える所まで */
const agree = async (p, q) => {
  await waitText(p, '相手の画面にも、同じ数字が出ていますか');
  await waitText(q, '送る人の画面にも、同じ数字が出ていますか');
  await act(p, 'yes');
  await act(q, 'yes');
};
/** 受け取る人が「受け取る」を押す所まで */
const handshake = async (p, q, what) => {
  await openRecv(q);
  await sendNear(p, what);
  await agree(p, q);
  await waitText(q, '受け取る');
  await q.waitForSelector('#share-panel [data-act="yes"]');
  await waitText(p, '相手が「受け取る」を押すのを待っています');
};

const groups = {
  async 往復() {
    const { p, q, close } = await two();
    const mine = await measured(p);
    // 場面 3：受け取る人
    await openRecv(q);
    check('受け取る人：「ファイル」→「近くから受け取る」で待つ。相手の画面に出る名前と、押すまで入らないことを出す', (await title(q)) === '近くから受け取る' && (await text(q)).includes('田中') && (await text(q)).includes('「受け取る」を押すまで入りません'));
    await shot(q, '場面3_近くから受け取る');
    // 場面 1：送る人
    await openShare(p);
    check('送る人：渡し方のいちばん上に「近くのミテハカールへ」が出る', await p.evaluate(() => document.querySelector('#share-panel .share-way .share-main').textContent) === '近くのミテハカールへ');
    await shot(p, '場面1_渡し方');
    await ctl(p, { stopAt: 2 });
    await act(p, 'go', 'near');
    // 場面 2：相手が 1 台だけなら、自動でつなぐ
    await waitText(p, '田中さん（iPhone）が見つかりました。つなぎます');
    check('相手が 1 台だけのときは選ばせずにつなぐ（「ほかの相手を選ぶ」は出す）', await has(p, '#share-panel [data-act="other"]') && (await text(p)).includes('1階平面図.jww') && (await text(p)).includes('記録 3件'));
    await shot(p, '場面2_相手が見つかった');
    await waitText(p, '相手の画面にも、同じ数字が出ていますか');
    await waitText(q, '送る人の画面にも、同じ数字が出ていますか');
    const d = await digits(p);
    check('6 桁：2 台に同じ数字が出る。誰とつながったかを題に出す', /^\d{3} \d{3}$/.test(d) && d === await digits(q) && (await title(p)) === '田中さんへ送ります' && (await title(q)) === '佐藤さんから届きます', [d, await digits(q)]);
    await shot(p, '場面2_6桁_送る人');
    await shot(q, '場面4_6桁_受け取る人');
    await act(p, 'yes');
    await waitText(p, '相手が確かめています');
    check('送る人だけが「同じ」と答えても、進まない（頼む文は「そのままお待ちください」に変わる）', (await text(p)).includes('そのままお待ちください') && !await has(p, '#share-panel [data-act="yes"]') && (await text(q)).includes('同じ数字が出ていますか') && (await fake(q)).kept.length === 0);
    await act(q, 'yes');
    // 場面 4：何が届くかを見せて、同意をもらう
    await waitText(q, '計測の記録 3件');
    await q.waitForSelector('#share-panel [data-act="yes"]');
    check('受け取る人：6 桁のあと、届くものを見せる。押すまで何も入らない', (await text(q)).includes('1階平面図.jww') && (await text(q)).includes('距離 2・面積 1') && await q.evaluate(() => window.__jww.scene === null && window.__jww.records.length === 0) && (await fake(q)).kept[0].consented === false && (await events(q, 'recv', 'receiving')).length === 0);
    await shot(q, '場面4_届くもの');
    await waitText(p, '相手が「受け取る」を押すのを待っています');
    check('送る人：6 桁が済んでも、相手が同意するまで送らない', (await events(p, 'send', 'progress')).length === 0);
    await act(q, 'yes');
    // 場面 5・6：進み具合
    await waitState(p, '送っています');
    await waitState(q, '受け取っています');
    await p.waitForFunction(() => parseFloat(document.getElementById('near-bar').style.width) > 0);
    const gp = await go(p);
    const gq = await go(q);
    check('送っている間：量・帯・いまの道を出す。自動で進むことにボタンは出さない', / ／ /.test(gp.amount) && gp.bar > 0 && gp.bar < 100 && gp.path === '直接つながっています' && gq.path === '直接つながっています' && !gp.held && (await title(p)) === '田中さんへ送っています' && (await title(q)) === '佐藤さんから受け取っています', { gp, gq });
    check('受け取っている途中のものは、図面にも記録にも入っていない', await q.evaluate(() => window.__jww.scene === null && window.__jww.records.length === 0) && same(await box(q), []));
    await shot(p, '場面5_送っています');
    await shot(q, '場面6_受け取っています');
    await ctl(p, { stopAt: null });
    // 場面 7：届いた。同意は 1 回
    await settled(q);
    await count(q, 3);
    const got = await live(q);
    check('届いたら、もう一度は聞かずに図面が開き、3 件が入る（名前・値・丸める前の値・点が、送った側と同じ）', same(strip(got), strip(mine)), { got, mine });
    await waitText(p, '田中さんの端末に届きました');
    await shot(q, '場面7_届いたあと');
    await openList(q);
    check('一覧に、佐藤さんの四角の印が出る（段階 B と同じ）', await q.evaluate(() => [...document.querySelectorAll('#records-list .record-no.sq')].map((e) => e.textContent).join() === '佐1,佐2,佐3'));
    await waitText(p, '田中さんの端末に届きました');
    check('送る人：「送れました」', (await title(p)) === '送れました' && !(await text(p)).includes('もう届いていました'));
    await shot(p, '場面7_送れました');
    await q.waitForFunction(() => window.__nearCtl.calls.some((c) => c[0] === 'recvConsumed'));
    const fp = await fake(p);
    const fq = await fake(q);
    check('終わったら、送りかけ・受け取りかけ・届いた置き場に何も残らない。窓口も閉じている', fp.pending.length === 0 && fq.kept.length === 0 && fq.arrived.length === 0 && fq.deskOpen === false, { fp, fq });
    check('図面と記録は、2 つの品（元の図面そのままと、図面なしの記録の包み）で運ぶ', (await calls(p, 'sendPrepare'))[0].items.map((i) => i.kind).join() === 'drawing,records');
    check('送った側の記録は変わらない', same(await live(p), mine));
    check('「受け取った記録」には何も残らない', same(await box(q), []));
    await close();
  },

  async 同じ図面を持っている相手() {
    const { p, q, close } = await two();
    const mine = await measured(p);
    await openFile(q, A);
    await record(q, [[0, 120], [80, 120]]);
    await idle(q);
    const own = await live(q);
    await handshake(p, q);
    check('同じ図面が端末にあれば、図面は送ってもらわない（名前ではなく中身の指紋で見る）', (await text(q)).includes('同じ図面がこの端末にあるので、送ってもらいません'));
    await shot(q, '場面4_同じ図面がある');
    await act(q, 'yes');
    await count(q, 4);
    check('記録だけが届いて、開いている図面に入る。自分の記録は変わらない', same((await calls(q, 'recvOffer'))[0], { accept: true, skip: [0] }) && same(strip(await live(q)).slice(0, 1), strip(own)) && same(strip(await live(q)).slice(1), strip(mine)));
    await waitText(p, '田中さんの端末に届きました');
    // もう一度送っても、増えない
    await act(p, 'ok');
    await openRecv(q);
    await sendNear(p);
    await agree(p, q);
    await waitText(q, '受け取る');
    await q.waitForSelector('#share-panel [data-act="yes"]');
    await act(q, 'yes');
    await waitText(q, 'もう入っている　3件');
    check('同じ記録がもう一度届いても、二重には入らない（段階 B の確かめの画面が出る）', (await live(q)).length === 4 && (await text(q)).includes('新しく入る記録はありません'));
    await close();
  },

  async 図面だけと記録だけ() {
    const { p, q, close } = await two();
    const mine = await measured(p);
    // 図面だけ
    await openRecv(q);
    await sendNear(p, 'drawing');
    await agree(p, q);
    await waitText(q, '1階平面図.jww');
    await q.waitForSelector('#share-panel [data-act="yes"]');
    check('図面だけ：届くものに記録は出ない', !(await text(q)).includes('計測の記録'));
    await act(q, 'yes');
    await settled(q);
    check('図面だけ：図面が開き、記録は入らない。運ぶ品は元の図面 1 つ', await q.evaluate(() => window.__jww.info?.name === '1階平面図.jww' && window.__jww.records.length === 0) && (await calls(p, 'sendPrepare'))[0].items.map((i) => `${i.kind}:${i.name}`).join() === 'drawing:1階平面図.jww');
    await waitText(p, '田中さんの端末に届きました');
    await act(p, 'ok');
    // 記録だけ（相手は同じ図面を開いている）
    await openRecv(q);
    await sendNear(p, 'records');
    await agree(p, q);
    await waitText(q, '計測の記録 3件');
    await q.waitForSelector('#share-panel [data-act="yes"]');
    check('記録だけ：どの図面の記録かと、その図面が端末にあることを出す', (await text(q)).includes('図面：1階平面図.jww') && (await text(q)).includes('この図面は端末にあります'));
    await act(q, 'yes');
    await count(q, 3);
    check('記録だけ：開いている図面に 3 件が入る', same(strip(await live(q)), strip(mine)));
    await waitText(p, '田中さんの端末に届きました');
    await close();

    // 記録だけ（相手はその図面を持っていない）
    const t = await two();
    await measured(t.p);
    await openFile(t.q, B);
    await openRecv(t.q);
    await sendNear(t.p, 'records');
    await agree(t.p, t.q);
    await waitText(t.q, 'この記録の図面は、この端末にありません');
    await t.q.waitForSelector('#share-panel [data-act="yes"]');
    await act(t.q, 'yes');
    await waitText(t.q, 'この図面の記録ではありません');
    check('図面を持っていない相手：記録は図面に出さず、「受け取った記録」に置く（段階 B と同じ）', same(await box(t.q), [['1階平面図.jww', 3]]) && await t.q.evaluate(() => window.__jww.records.length === 0 && window.__jww.info?.name === '2階平面図.jww'));
    await t.close();
  },

  async '数字が違う・受け取らない'() {
    const { p, q, close } = await two();
    await measured(p);
    await openRecv(q);
    await sendNear(p);
    await waitText(q, '送る人の画面にも、同じ数字が出ていますか');
    await waitText(p, '相手の画面にも、同じ数字が出ていますか');
    await act(p, 'yes');
    await act(q, 'no');
    await waitText(p, '数字が違ったので、やめました');
    await waitText(q, '待っています');
    check('受け取る人が「違う」：送る人に理由を出す。続きの鍵も届きかけも残らない', (await title(p)) === '送れませんでした' && (await fake(q)).kept.length === 0 && (await fake(p)).pending.length === 0 && await has(p, '#share-panel [data-act="file"]') && await has(p, '#share-panel [data-act="retry"]'));
    await shot(p, '場面11_送れませんでした');
    // 「もう一度」で、最初から（用意し直して、相手を探す）
    await act(p, 'retry');
    await waitText(p, '相手の画面にも、同じ数字が出ていますか');
    await waitText(q, '送る人の画面にも、同じ数字が出ていますか');
    await act(q, 'yes');
    await act(p, 'no');
    await waitText(q, '待っています');
    await waitText(p, '渡し方');
    check('送る人が「違う・やめる」：渡し方を選ぶ画面へ戻る。受け取る人は待つ画面へ戻る', (await title(p)) === '共有' && (await fake(q)).kept.length === 0 && (await events(q, 'recv', 'offer')).length === 0);
    // 受け取らない
    await act(p, 'go', 'near');
    await agree(p, q);
    await waitText(q, '計測の記録 3件');
    await q.waitForSelector('#share-panel [data-act="no"]');
    await act(q, 'no');
    await waitText(p, '相手が受け取りませんでした');
    await waitText(q, '待っています');
    check('受け取る人が「やめる」：何も入らない。送る人に「受け取りませんでした」', await q.evaluate(() => window.__jww.scene === null && window.__jww.records.length === 0) && same(await box(q), []) && (await fake(q)).kept.length === 0 && (await events(p, 'send', 'progress')).length === 0);
    // 空きが足りない
    await act(p, 'retry');
    await ctl(q, { free: 1 << 20 });
    await agree(p, q);
    await waitText(q, '空きが足りません');
    check('空きが足りないとき：「受け取る」を出さない', !await has(q, '#share-panel [data-act="yes"]') && await has(q, '#share-panel [data-act="no"]'));
    await shot(q, '場面4_空きが足りない');
    // 受け取る人が画面を閉じる（同意の前）
    await closeSheet(q);
    await waitText(p, '相手が受け取りませんでした');
    check('同意の前に受け取る人が画面を閉じたら、受け取らなかったことになる', (await fake(q)).kept.length === 0 && (await fake(q)).deskOpen === false);
    await close();
  },

  async '相手を選ぶ・見つからない・許可がない'() {
    const { p, q, close } = await two();
    await measured(p);
    // 見つからない
    await sendNear(p);
    await waitText(p, '近くのミテハカールを探しています');
    check('相手がいないとき：頼む文は 1 つ（相手に開いてもらう）', (await text(p)).includes('相手に、「ファイル」→「近くから受け取る」を開いてもらってください') && !await has(p, '#share-panel .pill'));
    await shot(p, '場面2_探しています');
    // 2 台見つかった
    await openRecv(q);
    await p.evaluate(() => window.__nearCtl.addPeer({ id: 'zz', name: '鈴木', kind: 'pad' }));
    await waitText(p, '送る相手を選んでください');
    check('2 台見つかったら、選んでもらう（自動ではつながない）', (await text(p)).includes('田中') && (await text(p)).includes('鈴木') && (await text(p)).includes('iPad') && (await calls(p, 'sendStart')).length === 0);
    await shot(p, '場面2_相手を選ぶ');
    await p.waitForTimeout(1800);
    check('選ぶまで、つながない', (await calls(p, 'sendStart')).length === 0);
    const id = await q.evaluate(() => window.__nearCtl.id);
    await act(p, 'peer', id);
    await waitText(p, '相手の画面にも、同じ数字が出ていますか');
    check('選んだ相手とつながる', (await title(p)) === '田中さんへ送ります');
    await act(p, 'no');
    await waitText(p, '渡し方');
    // 許可がない
    await ctl(p, { denied: true });
    await act(p, 'go', 'near');
    await waitText(p, '近くの端末を探すことが、この端末の設定で許可されていません');
    check('送る人に許可がないとき：設定の場所を案内し、「ファイルにして渡す」を出す', (await text(p)).includes('ローカルネットワーク') && await has(p, '#share-panel [data-act="file"]'));
    await shot(p, '場面12_許可がない');
    await act(p, 'file');
    await waitText(p, '渡し方');
    check('「ファイルにして渡す」で、渡し方を選ぶ画面へ戻る。送りかけは残らない', (await title(p)) === '共有' && (await fake(p)).pending.length === 0);
    await closeSheet(q);
    await ctl(q, { denied: true });
    await q.evaluate(() => window.__jww.openFiles());
    await q.click('#btn-near-recv');
    await waitText(q, '近くの端末を探すことが、この端末の設定で許可されていません');
    check('受け取る人に許可がないとき：同じ案内を出す', (await text(q)).includes('ローカルネットワーク'));
    await close();
  },

  async 中断と続きから() {
    const { p, q, close } = await two();
    const mine = await measured(p);
    await ctl(p, { stopAt: 2, slices: 12 });
    await handshake(p, q);
    await act(q, 'yes');
    await waitState(p, '送っています');
    await p.waitForFunction(() => window.__nearCtl.state().tx?.stage === 'sending' && parseFloat(document.getElementById('near-bar').style.width) > 0);
    let stop = 2;
    const more = async () => { stop += 2; await ctl(p, { stopAt: stop }); };
    // 受け取る人の画面が閉じる（ほかのアプリへ・画面が消える）
    await rest(q);
    await waitState(p, '相手の画面が閉じています。相手が戻ると、自動で続きから送ります');
    const h = await go(p);
    check('相手が「休みます」と知らせて閉じたとき：そう出す。止まっている間は色を変え、残り時間と道は出さない。ボタンは増えない', h.held && h.left === '' && h.path === '' && !await has(p, '#share-panel [data-act="retry"]'), h);
    await shot(p, '場面8_相手の画面が閉じています');
    await more();
    await back(q);
    await waitState(p, '続きから送っています');
    await waitState(q, '続きから受け取っています');
    check('相手が戻ると、押さなくても続きから送る', !(await go(p)).held && (await go(p)).path === '直接つながっています');
    // 送る人の画面が閉じる
    await p.waitForFunction((n) => window.__nearCtl.state().tx?.stage === 'sending' && window.__nearCtl.log.filter((e) => e.type === 'progress').length > n, 3);
    await rest(p);
    await waitState(q, '送る人の画面が閉じています。戻ると、自動で続きから受け取ります');
    check('送る人が閉じたとき：受け取る人にそう出す（止まっている色）', (await go(q)).held);
    await shot(q, '場面8_送る人の画面が閉じています');
    await more();
    await back(p);
    await waitState(q, '続きから受け取っています');
    await waitState(p, '続きから送っています');
    // 知らせなしに切れる
    await cut(p, q);
    await waitState(p, 'つなぎ直しています（届いた所までは残っています）');
    await waitState(q, 'つなぎ直しています（届いた所までは残っています）');
    check('知らせなしに切れたとき：「相手の画面が閉じています」とは言わず、つなぎ直していることだけを出す', !(await go(p)).state.includes('閉じています') && !(await go(q)).state.includes('閉じています') && (await go(p)).held && (await go(q)).held);
    await shot(p, '場面9_つなぎ直しています');
    await more();
    await mend(p, q);
    await waitState(p, '続きから送っています');
    // くり返し：両方が代わる代わる 3 回ずつ
    for (let i = 0; i < 3; i++) {
      await rest(q);
      await waitState(p, '相手の画面が閉じています');
      await more();
      await back(q);
      await waitState(p, '続きから送っています');
      await rest(p);
      await waitState(q, '送る人の画面が閉じています');
      await more();
      await back(p);
      await waitState(q, '続きから受け取っています');
    }
    check('くり返し止まっても、その間は図面にも記録にも何も入らない', await q.evaluate(() => window.__jww.scene === null && window.__jww.records.length === 0) && same(await box(q), []));
    const k = (await fake(q)).kept[0];
    check('続きは、届いた所から（最初からにはならない）', k.have > 0 && (await events(q, 'recv', 'receiving')).slice(1).every((e) => e.got > 0), k);
    await ctl(p, { stopAt: null });
    await settled(q);
    await count(q, 3);
    check('くり返しの中断のあと：届いたものは送った側と同じ。二重にも入らない', same(strip(await live(q)), strip(mine)) && same(await box(q), []));
    await waitText(p, '田中さんの端末に届きました');
    check('同意を聞いたのは 1 回だけ', (await events(q, 'recv', 'offer')).length === 1 && (await calls(q, 'recvOffer')).length === 1);
    await close();
  },

  async 道と助言() {
    const { p, q, close } = await two();
    await measured(p);
    await ctl(p, { stopAt: 2, direct: false });
    await ctl(q, { direct: false });
    await handshake(p, q);
    await act(q, 'yes');
    await waitState(p, '送っています');
    await p.waitForFunction(() => document.getElementById('near-path').textContent !== '');
    check('ルーター経由のときは、そう出す（橋渡しが知らせた実際の道）', (await go(p)).path === 'Wi-Fi ルーター経由です' && (await go(q)).path === 'Wi-Fi ルーター経由です');
    await p.evaluate(() => window.__nearCtl.advise('comeCloser'));
    await p.waitForFunction(() => document.getElementById('near-advice').textContent !== '');
    check('遅いとき：近づけると速くなることがある、と 1 行だけ出す', (await go(p)).advice.includes('2 台を近づけると'));
    await shot(p, '場面5_ルーター経由');
    await p.evaluate(() => window.__nearCtl.advise('offerFile'));
    await p.waitForFunction(() => document.getElementById('near-advice').textContent.includes('ファイルにして渡す'));
    check('ずっと遅いとき：やめてファイルで渡せることを出す（勝手には切り替えない）', (await fake(p)).tx.stage === 'sending');
    // 送る人がやめる
    await p.click('#btn-share-close');
    await p.waitForSelector('#confirm-dialog:not(.hidden)');
    check('送っている途中の「やめる」は、確かめてから', (await fake(p)).tx !== null);
    await p.waitForTimeout(600);
    await p.click('#btn-confirm-ok');
    await waitHint(q, '受け取れませんでした（送った人がやめました）');
    await waitText(q, '待っています');
    check('送る人がやめたら、届いた分は消える。受け取る人に理由を出す', (await fake(q)).kept.length === 0 && (await fake(p)).pending.length === 0 && await q.evaluate(() => window.__jww.scene === null));
    await close();
  },

  async 画面を閉じても続く() {
    const { p, q, close } = await two();
    const mine = await measured(p);
    await ctl(p, { stopAt: 2 });
    await handshake(p, q);
    await act(q, 'yes');
    await waitState(p, '送っています');
    // 送る人が「閉じる（送り続けます）」
    await act(p, 'hide');
    await waitHint(p, '送り続けています');
    check('送る人はシートを閉じても送り続ける', !await sheetOpen(p) && (await fake(p)).tx?.stage === 'sending');
    await openShare(p);
    await waitText(p, '近くのミテハカールへ送っている途中です');
    await shot(p, '場面10_送っている途中');
    await act(p, 'watch');
    await waitState(p, '送っています');
    check('「共有」を開くと、送っている途中の行から進み具合に戻れる', (await title(p)) === '田中さんへ送っています');
    await act(p, 'hide');
    await ctl(p, { stopAt: null });
    await settled(q);
    await count(q, 3);
    await waitHint(p, '田中さんに送れました');
    check('閉じている間に終わったら、ひとこと知らせる', same(strip(await live(q)), strip(mine)) && (await fake(p)).pending.length === 0);
    await close();

    // 受け取る人がシートを閉じる
    const t = await two();
    const mine2 = await measured(t.p);
    await ctl(t.p, { stopAt: 2 });
    await handshake(t.p, t.q);
    await act(t.q, 'yes');
    await waitState(t.q, '受け取っています');
    await t.q.waitForFunction(() => window.__nearCtl.state().kept[0]?.have > 0);
    await closeSheet(t.q);
    await waitHint(t.q, '受け取りを止めました');
    await waitState(t.p, '相手の画面が閉じています');
    check('受け取る人がシートを閉じたら、受け取りは止まる（続きは残る）。送る人には「相手の画面が閉じています」', (await fake(t.q)).kept[0].have > 0 && (await fake(t.q)).deskOpen === false && await t.q.evaluate(() => window.__jww.scene === null));
    await ctl(t.p, { stopAt: null });
    await t.q.evaluate(() => window.__jww.openFiles());
    await t.q.click('#btn-near-recv');
    await settled(t.q);
    await count(t.q, 3);
    check('もう一度「近くから受け取る」を開くと、押さなくても続きから届く（同じ回のうちは、同意は済んでいる）', same(strip(await live(t.q)), strip(mine2)) && (await calls(t.q, 'recvOffer')).length === 1);
    await waitText(t.p, '田中さんの端末に届きました');
    await t.close();
  },

  async アプリを開き直したあとの続き() {
    const t = await two();
    const { p, q } = t;
    const mine = await measured(p);
    await ctl(p, { stopAt: 3 });
    await handshake(p, q);
    await act(q, 'yes');
    await q.waitForFunction(() => window.__nearCtl.state().kept[0]?.have > 0);
    await p.waitForFunction(() => window.__nearCtl.state().tx?.cursor === undefined && window.__nearCtl.log.filter((e) => e.type === 'progress').length >= 3);
    // 2 台ともアプリが終わる
    cutNow = true;
    await relaunch(t.a);
    await relaunch(t.b);
    cutNow = false;
    await settled(p);
    check('開き直しても、受け取りかけは図面にも記録にも入っていない', await q.evaluate(() => window.__jww.scene === null && window.__jww.records.length === 0) && (await fake(q)).kept[0].have > 0);
    // 場面 10：送りかけ
    await openShare(p);
    await waitText(p, '田中さんへの送りかけがあります');
    check('送る人：「共有」に送りかけが出る（期限までの残りも）', (await text(p)).includes('あと約 24 時間は続きから送れます') && await has(p, '#share-panel [data-act="resume"]') && await has(p, '#share-panel [data-act="forget"]'));
    await shot(p, '場面10_送りかけ');
    const tid = (await fake(p)).pending[0].tid;
    await act(p, 'resume', tid);
    await waitState(p, '相手を探しています');
    check('「続きから送る」：相手に「近くから受け取る」を開いてもらうよう、1 つだけ頼む', (await go(p)).state.includes('相手に「ファイル」→「近くから受け取る」を開いてもらってください') && (await go(p)).held);
    // 受け取る人：受け取りかけ
    await q.evaluate(() => window.__jww.openFiles());
    await q.click('#btn-near-recv');
    await waitText(q, '佐藤さんから受け取りかけ');
    await waitText(q, '送る人が、続きを送ろうとしています');
    check('受け取る人：受け取りかけの行に、中身・届いた量・期限を出す。押すまで続きは受け取らない', (await text(q)).includes('1階平面図.jww') && (await text(q)).includes('記録 3件') && (await text(q)).includes('続きから受け取れます') && (await events(q, 'recv', 'receiving')).length === 0);
    await shot(q, '場面10_受け取りかけ');
    await waitState(p, '相手が「続きを受け取る」を押すのを待っています');
    await ctl(p, { stopAt: null });
    await act(q, 'allow', tid);
    // 開き直したあとは、届いたものをもう一度見せてから入れる
    await waitText(q, '佐藤さんから届きました');
    check('アプリを開き直したあとに届いたものは、段階 B の確かめの画面をもう一度出す（押すまで入らない）', (await text(q)).includes('計測の記録 3件') && await q.evaluate(() => window.__jww.scene === null && window.__jww.records.length === 0));
    check('続きは、届いた所から', (await events(q, 'recv', 'receiving'))[0].got > 0);
    await act(q, 'yes');
    await settled(q);
    await count(q, 3);
    check('受け取ると、送った側と同じものが入る', same(strip(await live(q)), strip(mine)));
    await waitText(p, '田中さんの端末に届きました');
    await t.close();
  },

  async '同意の前に切れたら、もう一度聞く'() {
    const t = await two();
    const { p, q } = t;
    await measured(p);
    await handshake(p, q);
    // 6 桁は済んだ。同意の前に、受け取る人のアプリが終わる
    cutNow = true;
    await relaunch(t.b);
    await p.evaluate(() => window.__nearCtl.cut());
    cutNow = false;
    check('6 桁のあと・同意の前に切れた：受け取る側には、同意した控えが無い', (await fake(q)).kept.every((k) => !k.consented));
    await q.evaluate(() => window.__jww.openFiles());
    await q.click('#btn-near-recv');
    // 送る人のアプリが自動でつなぎ直す
    await waitText(q, '計測の記録 3件');
    await q.waitForSelector('#share-panel [data-act="yes"]');
    check('つなぎ直しても、同意は省かれない：もう一度「受け取る」を聞く。それまで 1 バイトも受け取らない', (await events(q, 'recv', 'receiving')).length === 0 && (await events(p, 'send', 'progress')).length === 0 && await q.evaluate(() => window.__jww.records.length === 0));
    await act(q, 'yes');
    await settled(q);
    await count(q, 3);
    await waitText(p, '田中さんの端末に届きました');
    await t.close();
  },

  async 相手が消していたら最初から() {
    const t = await two();
    const { p, q } = t;
    const mine = await measured(p);
    await ctl(p, { stopAt: 3 });
    await handshake(p, q);
    await act(q, 'yes');
    await q.waitForFunction(() => window.__nearCtl.state().kept[0]?.have > 0);
    cutNow = true;
    await relaunch(t.a);
    await relaunch(t.b);
    cutNow = false;
    await settled(p);
    // 受け取る人が、受け取りかけを消す
    await q.evaluate(() => window.__jww.openFiles());
    await q.click('#btn-near-recv');
    await waitText(q, '佐藤さんから受け取りかけ');
    const tid = (await fake(q)).kept[0].tid;
    await act(q, 'forget', tid);
    await q.waitForSelector('#confirm-dialog:not(.hidden)');
    await q.waitForTimeout(600);
    await q.click('#btn-confirm-ok');
    await q.waitForFunction(() => window.__nearCtl.state().kept.length === 0);
    check('受け取りかけを「消す」：確かめてから、届いた分と続きの鍵を消す', !(await text(q)).includes('受け取りかけ'));
    // 送る人：続きから送る → 相手に続きが無い
    await openShare(p);
    await waitText(p, '送りかけがあります');
    await act(p, 'resume', tid);
    await waitText(p, '相手の端末に、続きが残っていません');
    check('相手に続きが無いとき：勝手に最初から送らず、聞く', (await title(p)) === '続きから送れません' && (await events(p, 'send', 'progress')).length === 0);
    await shot(p, '場面11_続きから送れません');
    await act(p, 'yes');
    await agree(p, q);
    check('最初から送るときは、6 桁をもう一度確かめる', (await calls(p, 'sendDigits')).length === 1 && (await calls(q, 'recvDigits')).length === 1);
    await waitText(q, '計測の記録 3件');
    await q.waitForSelector('#share-panel [data-act="yes"]');
    await act(q, 'yes');
    await settled(q);
    await count(q, 3);
    check('最初から送り直して届く', same(strip(await live(q)), strip(mine)));
    await waitText(p, '田中さんの端末に届きました');
    // 送りかけを消す
    await act(p, 'ok');
    await t.close();
  },

  async 終わりの知らせが届かなかったとき() {
    const t = await two();
    const { p, q } = t;
    const mine = await measured(p);
    await ctl(q, { dropFin: true });
    await handshake(p, q);
    await act(q, 'yes');
    await settled(q);
    await count(q, 3);
    await waitState(p, '届いたことを確かめています');
    check('受け取る側は届いている。送る側には終わりの知らせが来ていない', same(strip(await live(q)), strip(mine)) && (await fake(p)).pending.length === 1);
    await cut(p, q);
    // 受け取る人が、もう一度「近くから受け取る」を開くと、送る側がつなぎ直して「もう届いています」を受け取る
    await q.evaluate(() => window.__jww.openFiles());
    await q.click('#btn-near-recv');
    await mend(p, q);
    await waitText(p, '田中さんの端末に届きました');
    check('つなぎ直すと「もう届いていました」で終わる。送り直さず、受け取る側も二重に入らない', (await text(p)).includes('前の回で、もう届いていました') && (await live(q)).length === 3 && (await events(q, 'recv', 'receiving')).length === 1 && (await fake(p)).pending.length === 0);
    await t.close();
  },

  async 取り込む前にアプリが終わったとき() {
    const t = await two();
    const { p, q } = t;
    const mine = await measured(p);
    await ctl(q, { dieAtEnd: true });
    await handshake(p, q);
    await act(q, 'yes');
    await waitText(p, '田中さんの端末に届きました');
    check('受け取り終えた直後にアプリが終わった：まだ図面にも記録にも入っていない。置き場に残っている', await q.evaluate(() => window.__jww.scene === null && window.__jww.records.length === 0) && (await fake(q)).arrived.length === 1);
    await relaunch(t.b);
    await waitHint(q, '近くから受け取ったものが、まだ開かれずに残っています');
    await q.evaluate(() => window.__jww.openFiles());
    await q.click('#btn-near-recv');
    await waitText(q, '受け取り済み');
    await shot(q, '場面3_受け取り済みが残っている');
    const tid = (await fake(q)).arrived[0];
    await act(q, 'open', tid);
    await waitText(q, '佐藤さんから届きました');
    check('開き直したあと：「開く」で、段階 B の確かめの画面を出す（消えていない）', (await text(q)).includes('計測の記録 3件'));
    await act(q, 'yes');
    await settled(q);
    await count(q, 3);
    await q.waitForFunction(() => window.__nearCtl.state().arrived.length === 0);
    check('受け取ると入り、置き場は空になる（次に開いても、二重には出ない）', same(strip(await live(q)), strip(mine)));
    await relaunch(t.b);
    await settled(q);
    check('もう一度開き直しても、記録は 3 件のまま。残りの知らせも出ない', (await live(q)).length === 3 && !(await text(q, 'hint')).includes('残っています'));
    await t.close();
  },

  async 中身が違うものは開かない() {
    const t = await two();
    const { p, q } = t;
    await measured(p);
    // 覚え書きの指紋は元の図面のまま、図面の中身だけを 1 バイト変えて送る
    await ctl(p, { corrupt: true });
    await handshake(p, q);
    await act(q, 'yes');
    await q.waitForFunction(() => window.__nearCtl.calls.some((c) => c[0] === 'recvConsumed'));
    await q.waitForTimeout(600);
    check('図面の中身が、見せた指紋と違う：図面を開かない。記録も入れない', await q.evaluate(() => window.__jww.scene === null && window.__jww.records.length === 0));
    check('開けなかったことを知らせる。届いたものは置き場から消す', /届いたものがこわれているか、安全に開けない形のため、開けません/.test(await q.evaluate(() => document.body.innerText)) && (await fake(q)).arrived.length === 0, await q.evaluate(() => document.getElementById('error')?.textContent ?? document.getElementById('hint').textContent));
    await shot(q, '場面11_中身が違う');
    await t.close();
  },

  async '切り替えが切・Web版'() {
    // 橋渡しが無い（Web 版、または切り替えを「切」にした版）：入口が出ず、段階 A・B はそのまま
    const a = await start(profile(), { fake: false });
    const p = a.page;
    await measured(p);
    await openShare(p);
    check('橋渡しが無いとき：渡し方に「近くのミテハカールへ」が出ない', !/近く/.test(await text(p)) && await has(p, '#share-panel [data-act="go"][data-arg="save"]'));
    await closeSheet(p);
    await p.evaluate(() => window.__jww.openFiles());
    check('橋渡しが無いとき：「近くから受け取る」が出ない', await p.evaluate(() => document.getElementById('btn-near-recv').classList.contains('hidden')));
    await a.ctx.close();
  },

  async iPadの見た目() {
    cutNow = false;
    const a = await start(profile(), { device: 'iPad Mini' });
    const b = await start(profile(), { device: 'iPad Mini landscape' });
    other.set(a.ctx, () => b.page);
    other.set(b.ctx, () => a.page);
    await setMe(a.page, '佐藤');
    await setMe(b.page, '田中');
    await ctl(b.page, { kind: 'pad' });
    const mine = await measured(a.page);
    await ctl(a.page, { stopAt: 2 });
    await openRecv(b.page);
    await sendNear(a.page);
    await waitText(a.page, '田中さん（iPad）が見つかりました');
    await agree(a.page, b.page);
    await waitText(b.page, '計測の記録 3件');
    await b.page.waitForSelector('#share-panel [data-act="yes"]');
    const fits = (page) => page.evaluate(() => { const r = document.getElementById('share-panel').getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1 && [...document.querySelectorAll('#share-panel .pill')].every((e) => { const c = e.getBoundingClientRect(); return c.right <= innerWidth && c.bottom <= innerHeight; }); });
    check('iPad（縦・横）：シートとボタンが画面に収まる', await fits(a.page) && await fits(b.page));
    await shot(b.page, 'iPad横_届くもの');
    await act(b.page, 'yes');
    await waitState(a.page, '送っています');
    await shot(a.page, 'iPad縦_送っています');
    await ctl(a.page, { stopAt: null });
    await settled(b.page);
    await count(b.page, 3);
    check('iPad どうしでも届く', same(strip(await live(b.page)), strip(mine)));
    await a.ctx.close();
    await b.ctx.close();
  },
};

// 切り替えを「切」にして作った版（VITE_NEARBY=off）：橋渡しがあっても入口を出さず、橋渡しを 1 度も呼ばない
const off = {
  async 切り替えが切() {
    const a = await start(profile());
    const p = a.page;
    await measured(p);
    await openShare(p);
    check('切り替えが「切」：橋渡しがあっても、渡し方に「近くのミテハカールへ」が出ない', !/近く/.test(await text(p)) && await has(p, '#share-panel [data-act="go"][data-arg="save"]'));
    await closeSheet(p);
    await p.evaluate(() => window.__jww.openFiles());
    check('切り替えが「切」：「近くから受け取る」が出ない', await p.evaluate(() => document.getElementById('btn-near-recv').classList.contains('hidden')));
    check('切り替えが「切」：橋渡しを 1 度も呼ばない', await p.evaluate(() => window.__nearCtl.calls.length === 0 && window.__nearCtl.log.length === 0));
    await a.ctx.close();
  },
};

await runGroups(process.env.VITE_NEARBY === 'off' ? off : groups);
