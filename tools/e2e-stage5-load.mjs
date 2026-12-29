// 確かめ用ビルドの「ふだんの開き方で比べる」（D-131）と、描き方の比べの追加（切り替えの目安・全体表示のまま動かす）の検査。
// - いまの図面をふだんの道筋で 4 回開き直し（ふだんの形の反対 → ふだんの形 の順に A → B → B → A）、時間・数えた量・画素・吸着・計測・累進・属性・レイヤを比べる
// - 比べる形はその開き直しの間だけ。終わり・中止・裏へ回る・途中で終わる、のどれでもふだんの形に戻り、端末には何も残さない
// - ふだんの形は既定 ON（D-142）なら本命、VITE_STAGE5_BASE=off で動かしたときは従来の形。どちらでも同じ検査が通ること
// - 続けて開く比べ（前の図面 → この図面）と、まとめて比べる（吸着・描き方・ふだんの開き方を続けて、コピーは 1 回）
// - 段階5-16 の審査：本命の形はその 1 回の読み込みだけ（端末から読み出し中・解析の前・解析中・索引の前後で、中止・裏へ回る・別の図面を開く）、
//   時間切れで読み込みが残らない、後片付けを確かめられなければ成功と出さない、画素を読めないときは「未検証」、150MB 以上（前の図面も）は開き直さない
import { chromium, devices } from 'playwright';
import path from 'node:path';
import { startServer } from './serve.mjs';
import { samplesDir } from './samples.mjs';

/** ふだんの形が本命か（VITE_STAGE5_BASE=off のときだけ従来の形） */
const USUAL_ON = process.env.VITE_STAGE5_BASE !== 'off';
/** ふだんの形でない方（検査が形を渡す回）の lc-step の b（既定 ON なら従来の形＝0、OFF なら本命＝1） */
const NB = USUAL_ON ? 0 : 1;

const srv = await startServer({ port: 5331, host: false, quiet: true });
const fileA = path.join(samplesDir, 'a-ruishin.jww');
const fileB = path.join(samplesDir, 'b-synth.jww');

const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const context = await browser.newContext({ ...devices['iPhone 14 Pro'], hasTouch: true });
const page = await context.newPage();
const errors = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));

const results = [];
const check = (name, ok, info) => results.push({ name, ok: !!ok, ...(info ?? {}) });
const opened = (name) => page.waitForFunction((n) => document.getElementById('title')?.textContent === n && !window.__jww.active,
  name, { timeout: 60000 });
const say = () => page.evaluate(() => document.querySelector('#check-result')?.textContent ?? '');
const doneSay = (btn) => page.waitForFunction((b) => {
  const t = document.querySelector('#check-result')?.textContent ?? '';
  const el = document.querySelector(`#${b}`);
  return el && !el.disabled && /比べ終わりました|止めました|調べられません/.test(t);
}, btn, { timeout: 900000 });
const copy = async (id) => {
  const n0 = await page.evaluate(() => window.__copied.length);
  await page.click(`#${id}`);
  await page.waitForFunction((m) => window.__copied.length > m, n0, { timeout: 10000 }).catch(() => {});
  return page.evaluate(() => window.__copied[window.__copied.length - 1] ?? '');
};
/**
 * 分けてコピー（D-142 3）：9,000 字を超える結果は押すたびに次の分。全部の分を集めて返す
 * （parts＝コピーした分そのまま、body＝分の頭と終わりの行を除いてつないだ本文、label＝はじめに押す前のボタンの名前）
 */
const copyAll = async (id) => {
  const label = await page.textContent(`#${id}`);
  const parts = [await copy(id)];
  const m = /^【1\/(\d+)】/.exec(parts[0]);
  const n = m ? Number(m[1]) : 1;
  for (let k = 1; k < n; k++) parts.push(await copy(id));
  const labelAfter = await page.textContent(`#${id}`);
  const body = n === 1 ? parts[0] : parts.map((p, i) => p.split('\n').slice(1, i + 1 < n ? -1 : undefined).join('\n')).join('\n');
  return { parts, n, body, label, labelAfter };
};
/** 表示中の図面と索引・切り替えがふだんの形（既定 ON なら本命、VITE_STAGE5_BASE=off なら従来の形）か、端末に何か残っていないか */
const nowState = () => page.evaluate((on) => {
  const a = window.__jww;
  const sc = a.scene;
  const m = a.shownMode;
  return {
    title: document.getElementById('title').textContent,
    // 本命の形：円の線分を持たない形で読んだ印（curveKeep）があり、持たない円があれば線分は少ない。円の無い図面は持たない円 0
    sceneNow: !!sc && !!m && m.lazyCurves === on
      && (on ? !!sc.curveKeep && (sc.curveKeep.lazy === 0 || sc.linePos.length / 4 < sc.segCount) : !sc.curveKeep && sc.linePos.length / 4 === sc.lineColor.length),
    indexNow: !!a.snapIndex && !!m && m.snapLevels === on && m.snapCurves === on
      && (on ? !!a.snapIndex.levelMode && (a.snapIndex.curveCount > 0 || sc?.curveKeep?.lazy === 0) : !a.snapIndex.levelMode && !a.snapIndex.curveCount),
    dev: localStorage.getItem('jww-viewer:dev-stage5'),
    keys: Object.keys(localStorage).filter((k) => /stage5|override|lcheck/i.test(k)),
    busy: !!a.lcCtl || !!a.k2Ctl || a.allRunning,
  };
}, USUAL_ON);
const openInfo = async () => {
  if (!(await page.isVisible('#btn-check-load').catch(() => false))) await page.click('#btn-info');
  await page.waitForSelector('#btn-check-load', { state: 'visible' });
};
const stageTail = (n = 80) => page.evaluate((k) => JSON.parse(localStorage.getItem('jww-viewer:stage-log') ?? '[]').slice(-k).map((e) => ({ s: e.s, a: e.a, b: e.b, l: e.l })), n);
/** 段階の記録の全部（時刻は除く） */
const stageAll = () => page.evaluate(() => JSON.parse(localStorage.getItem('jww-viewer:stage-log') ?? '[]').map((e) => ({ s: e.s, a: e.a, b: e.b, n: e.n, l: e.l })));
/** 記録は 160 件までで古いものから消えるので、位置ではなく、起動の番号と通し番号で「ここから後」を見る */
const markNow = async () => { const a = await stageAll(); const e = a[a.length - 1]; return e ? { l: e.l, n: e.n } : { l: -1, n: -1 }; };
const since = async (m) => (await stageAll()).filter((e) => e.l > m.l || (e.l === m.l && e.n > m.n));
/** 段階の記録で、いちばん新しい比べの始め（lc）からあと */
const lcPart = async () => { const a = await stageAll(); return a.slice(a.map((e) => e.s).lastIndexOf('lc')); };
const setHidden = (hidden) => page.evaluate((h) => {
  if (h) Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  else delete document.visibilityState;
  document.dispatchEvent(new Event('visibilitychange'));
}, hidden);
const clickStop = () => page.evaluate(() => document.getElementById('btn-check-k2-stop').click());
/** 本命の回（lc-step の b=1）の段階 s が、いちばん新しい比べで記録されるまで待つ */
// ふだんの形でない方（既定 ON なら従来の形、OFF なら本命）で開き直す最初の回の、その段階まで待つ（そこで止めると後片付けの開き直しが要る）
const waitOnStage = (s) => page.waitForFunction(([x, b]) => {
  const a = JSON.parse(localStorage.getItem('jww-viewer:stage-log') ?? '[]');
  const k = a.map((e) => e.s).lastIndexOf('lc');
  const on = a.findIndex((e, i) => i > k && e.s === 'lc-step' && e.b === b);
  return k >= 0 && on > k && a.slice(on).some((e) => e.s === x);
}, [s, USUAL_ON ? 0 : 1], { timeout: 120000 });
/** b-synth を従来の形で表示し、図面情報を開いておく */
const ensureB = async () => {
  await page.click('#btn-info-close').catch(() => {});
  if ((await page.evaluate(() => document.getElementById('title')?.textContent)) !== 'b-synth.jww') {
    await page.setInputFiles('#file', fileB);
    await opened('b-synth.jww');
  }
  await openInfo();
};

// 解析の作業場の返事を止めておける形にする（自動検査だけ）。__holdNext を立てると、次に作る作業場の返事を __held にためる。
// 打ち切られた（閉じた）作業場の返事は、放しても届けない
await context.addInitScript(() => {
  const W = window.Worker;
  window.__held = [];
  window.__holdNext = false;
  window.Worker = class extends W {
    constructor(u, o) {
      super(u, o);
      this.__hold = window.__holdNext;
      window.__holdNext = false;
      this.__dead = false;
      if (this.__hold) window.__heldWorker = this;
    }
    terminate() { this.__dead = true; return super.terminate(); }
    set onmessage(f) {
      const me = this;
      super.onmessage = f && ((ev) => { if (me.__hold) window.__held.push(() => { if (!me.__dead) f.call(me, ev); }); else f.call(me, ev); });
    }
    get onmessage() { return super.onmessage; }
  };
  window.__release = () => { if (window.__heldWorker) window.__heldWorker.__hold = false; window.__heldWorker = null; window.__held.splice(0).forEach((g) => g()); };
  // 比べる検査の止め所：__pauseAt の __pauseHit 回目で止め、__resume() で進める
  window.__lcHook = (at) => {
    if (at !== window.__pauseAt) return null;
    if (++window.__hits !== window.__pauseHit) return null;
    window.__paused = true;
    return new Promise((r) => { window.__resume = () => { window.__paused = false; window.__pauseAt = null; r(); }; });
  };
});

await page.goto(`${srv.url}?check`, { waitUntil: 'networkidle' });
await page.evaluate(() => new Promise((r) => { const q = indexedDB.deleteDatabase('jww-viewer'); q.onsuccess = q.onerror = q.onblocked = () => r(); }));
await page.evaluate(() => localStorage.clear());
await page.goto(`${srv.url}?check`, { waitUntil: 'networkidle' });
await page.evaluate(() => { window.__copied = []; navigator.clipboard.writeText = async (t) => { window.__copied.push(t); }; });

// ---------- L1. ふだんの開き方で比べる：4 回開き直して、どれも同じ。終わったら従来の形 ----------
{
  await page.setInputFiles('#file', fileB);
  await opened('b-synth.jww');
  await page.waitForFunction(() => window.__jww.recent.length >= 1, null, { timeout: 10000 });
  await openInfo();
  await page.click('#btn-check-load');
  await page.waitForFunction(() => document.querySelector('#btn-check-load')?.disabled === true || /開き直して/.test(document.querySelector('#check-result')?.textContent ?? ''), null, { timeout: 10000 }).catch(() => {});
  await doneSay('btn-check-load');
  const s = await say();
  const text = await copy('btn-check-load-copy');
  const st = await nowState();
  const runs = text.split('\n').filter((l) => /^- \d 回目 /.test(l));
  const L = text.split('\n');
  const on = runs.filter((l) => /^- \d 回目 本命 /.test(l));
  const lazy = on.map((l) => Number((L[L.indexOf(l) + 1].match(/持たない円 (\d+)/) ?? [])[1] ?? -1));
  const diffs = text.split('\n').filter((l) => new RegExp(`^- \\d 回目（.+）と ${USUAL_ON ? 2 : 1} 回目（従来の形）`).test(l));
  check('L1 ふだんの開き方で比べる：従来の形→本命→本命→従来の形の 4 回、どれも開けて、必要な比べ 3 組をすべて行い違い 0、後片付けを確かめた',
    /比べ終わりました（従来の形と同じ：必要な比べをすべて行い、違った所 0）（後片付け ふだんの形に戻っています）/.test(s) && runs.length === 4 && diffs.length === 3
    && /判定：同じ（必要な比べ 3 組をすべて行い、違い 0。後片付けも確かめた）/.test(text) && !/未検証/.test(text) && /後片付け：ふだんの形に戻ったことを確かめた/.test(text), { s, runs: runs.length, diffs: diffs.length });
  check('L1 本命の回は円の線分を持たない（持たない円 > 0）・何段かの升目の索引、従来の形の回はどちらもなし',
    on.length === 2 && lazy.every((x) => x > 0) && /従来の形 [\d.]+ MB.*\n.*持たない円 0・索引 従来の 1 段の升目/.test(text) && /何段かの升目/.test(text), { lazy });
  check('L1 結果に段階ごとの時間（端末から読む・解析・吸着の索引・GPU・最初の描画）と数えた量・吸着の時間・まとめ・同じかの比べが入り、図面の名前は入らない',
    /端末から読む \d+・開き始め〜表示完了 \d+（前の図面を手放す \d+・仮保存 \d+・解析 \d+［読む \d+・作る \d+・全体の範囲 \d+］・画面側の全体の範囲 \d+・吸着の索引 \d+・GPU へ送る \d+・最初の描画まで \d+）・正式保存 \d+ ms・起動から \d+ 秒/.test(text)
    && /持っている量：図面のデータ [\d.]+・吸着の索引 [\d.]+/.test(text) && /まとめ（比べる図面の中央値 従来の形 → 本命）/.test(text) && /吸着 1 回（中央／95%／最大 ms）/.test(text)
    && /吸着の答え 違い 0／\d+/.test(text) && /計測 違い 0／\d+/.test(text) && /累進 違い 0/.test(text) && /属性 違い 0／\d+/.test(text) && /画素（32×32 画素のます目で違った数）：全体表示 0・4 倍 0・16 倍 0・64 倍 0/.test(text)
    && !/b-synth|\.jww/.test(text) && /版: /.test(text), { head: text.slice(0, 1600) });
  // D-138：解析の中の内訳（読む・作る・全体の範囲）と画面側の全体の範囲が、本当に測れている（0 でない）こと
  {
    const steps = [...text.matchAll(/解析 (\d+)［読む (\d+)・作る (\d+)・全体の範囲 (\d+)］・画面側の全体の範囲 (\d+)/g)].map((m) => m.slice(1).map(Number));
    check('L1a 解析の中の内訳と画面側の全体の範囲が 4 回とも入り、内訳の合計は解析の時間を超えない',
      steps.length === 4 && steps.every(([p, r, b, f, mf]) => r + b + f <= p + 2 && r + b + f > 0 && f >= 0 && mf >= 0)
      && /解析の中と画面側（中央値 従来の形 → 本命 ms）：読む [\d.]+ → [\d.]+・作る [\d.]+ → [\d.]+・全体の範囲 [\d.]+ → [\d.]+・画面側の全体の範囲 [\d.]+ → [\d.]+/.test(text), { steps });
  }
  check('L1 終わったあと：検査の形の読み込みは残らない・開発用の記録は空・表示中の図面と索引は従来の形・端末に切り替えを残さない',
    /終わったあと：検査の形で開いている途中の読み込み 残っていない・切り替え ふだんのまま・開発用の記録 前と同じ・表示中の図面 ふだんの形・吸着の索引 ふだんの形/.test(text)
    && st.sceneNow && st.indexNow && st.dev === null && st.keys.length === 0 && !st.busy && st.title === 'b-synth.jww', { st, tail: text.split('\n').slice(-3).join(' / ') });
  const seq = (await stageTail(120)).map((e) => e.s);
  const from = seq.lastIndexOf('lc');
  const part = seq.slice(from);
  check('L1 段階の記録：比べの始め・4 回の開き直し（それぞれ ふだんの「開く」〜「開き終わり」）・終わり・後片付けが入る',
    from >= 0 && part.filter((x) => x === 'lc-step').length === 4 && part.filter((x) => x === 'open').length === 4 && part.filter((x) => x === 'shown').length === 4
    && part.includes('lc-ok') && part[part.length - 1] === 'lc-free' || part.slice(-3).includes('lc-free'), { part: part.join(' ') });
}

// ---------- L2. 本命で開き終えて調べている途中で中止：止まり、後片付けで従来の形に 1 回だけ開き直す ----------
{
  await ensureB();
  await page.click('#btn-check-load');
  await waitOnStage('shown');
  const mark = await markNow();
  await clickStop();
  await doneSay('btn-check-load');
  const s = await say();
  const st = await nowState();
  const text = await copy('btn-check-load-copy');
  const after = (await since(mark)).map((e) => e.s);
  check('L2 本命で開き終えたあと中止：止まり、後片付けで従来の形に開き直し、表示と索引は従来の形',
    /止めました：中止を押した（後片付け ふだんの形に戻っています）/.test(s) && /後片付けでふだんの形に開き直した/.test(text) && /判定：検査失敗/.test(text)
    && st.sceneNow && st.indexNow && st.dev === null && !st.busy, { s, st, tail: text.split('\n').slice(-3).join(' / ') });
  check('L2 止めたあとは比べの開き直し（lc-step）を始めず、開くのは後片付けの 1 回（lc-clean）だけ、後片付けの記録は a=1',
    !after.includes('lc-step') && after.filter((x) => x === 'lc-clean').length === 1 && after.filter((x) => x === 'open').length === 1
    && (await stageTail(10)).filter((e) => e.s === 'lc-free').pop()?.a === 1, { after: after.join(' ') });
}

// ---------- L3. 本命で開き終えたあと裏へ回る：止まり、裏にいるあいだは開き直さず、前に戻ってから従来の形に戻す ----------
{
  await ensureB();
  await page.click('#btn-check-load');
  await waitOnStage('shown');
  const mark = await markNow();
  await setHidden(true);
  await page.waitForTimeout(1500);
  const hiddenOpens = (await since(mark)).filter((e) => e.s === 'open' || e.s === 'lc-step' || e.s === 'lc-clean').length;
  await setHidden(false);
  await doneSay('btn-check-load');
  const s = await say();
  const st = await nowState();
  const after = (await since(mark)).map((e) => e.s);
  check('L3 裏へ回ったら止まり、裏にいるあいだは何も開かず、前に戻ってから従来の形に 1 回だけ開き直す',
    /止めました：アプリが裏へ回った（後片付け ふだんの形に戻っています）/.test(s) && hiddenOpens === 0 && !after.includes('lc-step')
    && after.filter((x) => x === 'open').length === 1 && st.sceneNow && st.indexNow && st.dev === null, { s, st, hiddenOpens, after: after.join(' ') });
}

// ---------- L4. 続けて開く比べ（前の図面 → この図面 を 本命・従来の形で）----------
{
  await page.click('#btn-info-close').catch(() => {});
  await page.setInputFiles('#file', fileA);
  await opened('a-ruishin.jww');
  await page.setInputFiles('#file', fileB);
  await opened('b-synth.jww');
  await openInfo();
  await page.click('#btn-check-chain');
  await doneSay('btn-check-chain');
  const s = await say();
  const text = await copy('btn-check-load-copy');
  const st = await nowState();
  const runs = text.split('\n').filter((l) => /^- \d 回目 /.test(l));
  check('L4 続けて開く比べ：前の図面（本命）→この図面（本命）→前の図面（従来の形）→この図面（従来の形）、この図面どうしは同じ、最後はこの図面を従来の形で表示',
    /比べ終わりました（従来の形と同じ：必要な比べをすべて行い、違った所 0）/.test(s) && runs.length === 4 && /続けて開いて比べる/.test(text) && /判定：同じ（必要な比べ 1 組/.test(text)
    && (USUAL_ON
      ? /^- 1 回目 従来の形（前に開く図面）/.test(runs[0]) && /^- 2 回目 従来の形 /.test(runs[1]) && /^- 3 回目 本命（前に開く図面）/.test(runs[2]) && /^- 4 回目 本命 /.test(runs[3])
      : /^- 1 回目 本命（前に開く図面）/.test(runs[0]) && /^- 2 回目 本命 /.test(runs[1]) && /^- 3 回目 従来の形（前に開く図面）/.test(runs[2]) && /^- 4 回目 従来の形 /.test(runs[3]))
    && (USUAL_ON ? /^- 4 回目（本命）と 2 回目（従来の形）/m : /^- 2 回目（本命）と 4 回目（従来の形）/m).test(text) && st.title === 'b-synth.jww' && st.sceneNow && st.indexNow && st.dev === null,
    { s, runs, st });
  check('L4 続けて開いたときは、前の図面を手放したか・持ったままかが分かる', /前の図面 (手放した [\d.]+ MB|持ったまま [\d.]+ MB)/.test(runs.join('\n') + text), {});
}

// ---------- L5. まとめて比べる：吸着の索引 → 描き方 → ふだんの開き方、コピーは 1 回 ----------
{
  await openInfo();
  await page.click('#btn-check-all');
  await page.waitForFunction(() => {
    const t = document.querySelector('#check-result')?.textContent ?? '';
    const b = document.querySelector('#btn-check-all');
    return b && !b.disabled && /まとめて比べ終わりました|止めました|調べられません/.test(t);
  }, null, { timeout: 1800000 });
  const s = await say();
  const all = await copyAll('btn-check-all-copy');
  const text = all.body;
  const st = await nowState();
  const full = await page.evaluate(() => window.__jww.allText);
  check('L5 まとめて比べる：3 つを続けて行い、コピーに 3 つの結果（吸着の索引・描き方・ふだんの開き方）と版が入る。違い 0、ふだんの形に戻る',
    /まとめて比べ終わりました。比べ終わりました（従来の形と同じ：必要な比べをすべて行い、違った所 0）/.test(s) && /■ まとめて比べる/.test(text) && /■ 吸着の索引の比べ/.test(text)
    && /■ 描き方の使い分けと全体表示の作り置き/.test(text) && /■ ふだんの開き方で比べる/.test(text) && /版: /.test(text) && !/b-synth|\.jww/.test(text)
    && st.sceneNow && st.indexNow && st.dev === null && !st.busy, { s, head: text.slice(0, 300) });
  // D-142 3：要点を先頭に、開き方 → 吸着 → 描き方 の順。9,000 字を超えたら分け、各分に通し番号・同じ結果番号・版。つなぐと元の結果と同じ
  const heads = all.parts.map((p) => /^【(\d+)\/(\d+)】.*・結果番号 ([0-9A-Z]+)・版 (.+)$/m.exec(p.split('\n')[0]));
  const iPts = text.indexOf('■ 要点'), iLoad = text.indexOf('■ ふだんの開き方で比べる'), iSnap = text.indexOf('■ 吸着の索引の比べ'), iDraw = text.indexOf('■ 描き方の使い分けと全体表示の作り置き');
  check('L5b まとめての結果：要点が先頭（判定・違い・後片付けを含む）、そのあと 開き方 → 吸着 → 描き方。9,000 字を超えたら分けてコピーし、各分に【k/n】・同じ結果番号・版が付き、つなぐと元の結果と同じ',
    iPts > 0 && iPts < iLoad && iLoad < iSnap && iSnap < iDraw
    && /- 開き方：判定：同じ/.test(text) && /- 吸着：比べ終わった・従来の索引と違った答え 0/.test(text) && /- 描き方：比べ終わった・今の描き方と違う画素 0・古い絵や作りかけを使ってしまった所 0・後片付け 済み/.test(text)
    && /  後片付け：ふだんの形に戻ったことを確かめた/.test(text)
    && (full.length <= 9000 ? all.n === 1 && all.parts[0] === full
      : all.n >= 2 && all.parts.every((p) => p.length <= 9000) && heads.every((h, i) => h && Number(h[1]) === i + 1 && Number(h[2]) === all.n && h[3] === heads[0][3] && h[4] === heads[0][4])
        && all.body === full && all.label.endsWith(`（1/${all.n}）`) && all.labelAfter === all.label),
    { n: all.n, lens: all.parts.map((p) => p.length), fullLen: full.length, same: all.body === full, label: all.label, after: all.labelAfter, heads: all.parts.map((p) => p.split('\n')[0]),
      order: [iPts, iLoad, iSnap, iDraw], points: text.slice(iPts, iPts + 900) });
  check('D3 描き方の比べに、切り替えの目安（0.5% は暫定）と、全体表示の作り置きの「同じ表示に戻ったとき」「全体表示のまま動かしたとき」が分けて入る',
    /ひと続きが写す本数の 0\.5% を超えたら直接詰める（暫定の目安。正式な決まりではない）/.test(text) && /切り替えの目安の比べ/.test(text)
    && /全体表示の作り置き（同じ表示に戻ったとき）/.test(text) && /全体表示の作り置き（全体表示のまま動かしたとき）：作り置きを使えた 0／8 こま/.test(text)
    && /作り直しの間の最大 [\d.]+ MB/.test(text) && /直接 \d+/.test(text), { lines: text.split('\n').filter((l) => /切り替え|作り置き|作り直しの間/.test(l)).join(' / ') });
}

// ---------- L8. 本命の形はその 1 回の読み込みだけ：読み出し中・解析の前・解析中・索引の前後で、中止・裏へ回る・別の図面を開く ----------
for (const at of ['read', 'before-parse', 'parse', 'before-index', 'after-index']) {
  for (const act of ['stop', 'hidden', 'other']) {
    await ensureB();
    await page.evaluate((x) => { window.__pauseAt = x === 'parse' ? 'before-parse' : x; window.__pauseHit = x === 'read' ? 2 : 1; window.__hits = 0; window.__paused = false; }, at);
    await page.click('#btn-check-load');
    await page.waitForFunction(() => window.__paused === true, null, { timeout: 120000 });
    if (at === 'parse') {
      // 解析を始めさせ、作業場の返事を止めておく（解析中）
      await page.evaluate(() => { window.__holdNext = true; window.__resume(); });
      await page.waitForFunction(() => !!window.__heldWorker, null, { timeout: 30000 });
      await waitOnStage('parse');
    }
    const mark = await markNow();
    if (act === 'stop') await clickStop();
    if (act === 'hidden') { await setHidden(true); await page.waitForTimeout(300); }
    if (act === 'other') { await page.setInputFiles('#file', fileA); await opened('a-ruishin.jww'); }
    // 止めていた所から進める（読み出しが終わった・解析の返事が届いた、に当たる）
    if (at === 'parse') await page.evaluate(() => window.__release());
    else await page.evaluate(() => window.__resume?.());
    if (act === 'hidden') { await page.waitForTimeout(300); await setHidden(false); }
    await doneSay('btn-check-load');
    await page.evaluate(() => { window.__pauseAt = null; });
    // 別の図面の「開き終わり」は、文字を描くのを待つ 400 ms のあとに記録される
    if (act === 'other') await page.waitForTimeout(1200);
    const s = await say();
    const st = await nowState();
    const all = await stageAll();
    const after = (await since(mark)).map((e) => e.s);
    const part = all.slice(all.map((e) => e.s).lastIndexOf('lc'));
    const onAt = part.findIndex((e) => e.s === 'lc-step' && e.b === NB);
    const onShown = part.slice(onAt).filter((e) => e.s === 'shown').length;
    const why = { stop: '中止を押した', hidden: 'アプリが裏へ回った', other: '別の図面を開いた' }[act];
    const title = act === 'other' ? 'a-ruishin.jww' : 'b-synth.jww';
    const free = all.filter((e) => e.s === 'lc-free').pop();
    // 止めたあと：比べの開き直しを始めない。開くのは「別の図面を開く」の 1 回だけ（中止・裏へ回るでは 0）。検査の形（ふだんの形でない方）の図面は一度も表示されない
    const opens = after.filter((x) => x === 'open').length;
    const ok = new RegExp(`止めました：${why}（後片付け ふだんの形に戻っています）`).test(s) && st.title === title && st.sceneNow && st.indexNow && st.dev === null && !st.busy
      && !after.includes('lc-step') && !after.includes('lc-clean') && opens === (act === 'other' ? 1 : 0) && onShown === (act === 'other' ? 1 : 0)
      && free?.a === 1 && (at === 'read' || act === 'other' || after.includes('lc-cancel'));
    check(`L8 ${{ read: '端末から読み出し中', 'before-parse': '解析の前', parse: '解析中', 'before-index': '吸着の索引を作る前', 'after-index': '吸着の索引を作った後' }[at]}に${{ stop: '中止', hidden: '裏へ回る', other: '別の図面を開く' }[act]}：止まり、新しい読み込みを始めず、検査の形（ふだんの形でない方）は表示されず、${act === 'other' ? '別の図面はふだんの形で開く' : '表示はふだんの形のまま'}`,
      ok, ok ? undefined : { s, st, after: after.join(' '), onShown, free });
  }
}

// ---------- L9. 時間切れ：本命の開き直しを取りやめ、あとから本命の形が表示されない ----------
{
  await ensureB();
  await page.evaluate(() => { window.__jww.lcTimeoutMs = 2500; window.__pauseAt = 'before-parse'; window.__pauseHit = 1; window.__hits = 0; window.__paused = false; });
  await page.click('#btn-check-load');
  await page.waitForFunction(() => window.__paused === true, null, { timeout: 120000 });
  await page.evaluate(() => { window.__holdNext = true; window.__resume(); });
  await doneSay('btn-check-load');
  const s = await say();
  const text = await copy('btn-check-load-copy');
  const mark = await markNow();
  // 止めていた解析の返事を放す（作業場は閉じているので届かない）。しばらく待っても本命の形が出てこないこと
  await page.evaluate(() => window.__release());
  await page.waitForTimeout(3000);
  const later = (await since(mark)).map((e) => e.s);
  const st = await nowState();
  const part = (await lcPart()).map((e) => e.s);
  check('L9 時間切れ：時間切れを記録し、その開き直しを取りやめ（作業場を閉じる）、結果は「時間切れ」で合格にしない',
    /調べられませんでした：2 回目を開けませんでした（時間切れ（開き直しを取りやめた））（後片付け ふだんの形に戻っています）/.test(s) && part.includes('lc-time') && part.includes('lc-cancel')
    && /判定：検査失敗/.test(text), { s, part: part.join(' ') });
  check('L9 時間切れのあと：読み込みは残らず（解析の返事を放しても何も開かない）、本命の形は出てこない、表示と索引は従来の形',
    !later.includes('open') && !later.includes('shown') && !later.includes('parse-ok') && st.sceneNow && st.indexNow && !st.busy
    && await page.evaluate(() => window.__jww.active === null), { later: later.join(' '), st });
  await page.evaluate(() => { window.__jww.lcTimeoutMs = 180000; window.__pauseAt = null; });
}

// ---------- L10. 後片付けを確かめられないとき（別に開いた図面の読み込みが終わらない）は、成功と出さない ----------
{
  await ensureB();
  await page.evaluate(() => { window.__jww.lcIdleMs = 1500; window.__pauseAt = 'read'; window.__pauseHit = 2; window.__hits = 0; window.__paused = false; });
  await page.click('#btn-check-load');
  await page.waitForFunction(() => window.__paused === true, null, { timeout: 120000 });
  // 別の図面を開くが、その解析の返事を止めておく（読み込みが終わらない）
  await page.evaluate(() => { window.__holdNext = true; });
  await page.setInputFiles('#file', fileA);
  await page.waitForFunction(() => !!window.__heldWorker, null, { timeout: 30000 });
  await page.evaluate(() => window.__resume());
  await doneSay('btn-check-load');
  const s = await say();
  const text = await copy('btn-check-load-copy');
  const free = (await stageAll()).filter((e) => e.s === 'lc-free').pop();
  check('L10 後片付けを確かめられない（別の図面の読み込みが終わらない）：「確かめられませんでした（要確認）」と出し、「戻っています」とは出さない',
    /止めました：別の図面を開いた（後片付け 確かめられませんでした（要確認））/.test(s) && !/ふだんの形に戻っています/.test(s)
    && /後片付け：確かめられなかった（要確認）（読み込みが終わるのを待ちきれなかった）/.test(text) && free?.a === 2, { s, free, line: text.split('\n').find((l) => /^後片付け/.test(l)) });
  await page.evaluate(() => window.__release());
  await opened('a-ruishin.jww');
  const st = await nowState();
  check('L10 止めていた別の図面は、そのあとふだんの形で開ける', st.sceneNow && st.indexNow && !st.busy, { st });
  await page.evaluate(() => { window.__jww.lcIdleMs = 180000; window.__pauseAt = null; });
}

// ---------- L11. 画素を読めなかったときは「未検証」：「違った所 0」「同じ」と出さない ----------
{
  await ensureB();
  await page.evaluate(() => { window.__lcPixelFail = 'all'; });
  await page.click('#btn-check-load');
  await doneSay('btn-check-load');
  await page.evaluate(() => { delete window.__lcPixelFail; });
  const s = await say();
  const text = await copy('btn-check-load-copy');
  check('L11 画素を読めなかった：結果は「未検証あり（合格ではありません）」、判定は「未検証あり」、4 つの表示が未検証に並ぶ',
    /比べ終わりました（未検証あり \d+ 項目：合格ではありません）/.test(s) && !/違った所 0/.test(s) && /判定：未検証あり/.test(text) && !/判定：同じ/.test(text)
    && ['全体表示', '4 倍', '16 倍', '64 倍'].every((l) => new RegExp(`画素 ${l}（画素を読めなかった）`).test(text)), { s, v: text.split('\n').filter((l) => /判定|未検証/.test(l)).slice(0, 4).join(' / ') });
}

// ---------- L12. 150MB 以上は開き直さない：続けて開く比べの前の図面（一覧の記録の大きさ・読み出した実際の大きさ）----------
{
  await ensureB();
  // 一覧で b-synth の 1 つ前（a-ruishin）の記録を探す
  const prevKey = await page.evaluate(async () => {
    await window.__jww.refreshRecent();
    const r = window.__jww.recent;
    return r.find((x) => x.key !== window.__jww.shownKey)?.key ?? null;
  });
  const idb = (fn, arg) => page.evaluate(([f, a]) => new Promise((res, rej) => {
    const q = indexedDB.open('jww-viewer');
    q.onsuccess = () => {
      const db = q.result;
      // eslint-disable-next-line no-new-func
      Promise.resolve(new Function('db', 'a', f)(db, a)).then((v) => { db.close(); res(v); }, (e) => { db.close(); rej(e); });
    };
    q.onerror = () => rej(q.error);
  }), [fn, arg]);
  const putMeta = `return new Promise((res, rej) => { const tx = db.transaction('recent-meta', 'readwrite'); const st = tx.objectStore('recent-meta');
    const g = st.get(a.key); g.onsuccess = () => { const m = g.result; const old = m.size; m.size = a.size ?? m.size; st.put(m, a.key); tx.oncomplete = () => res(old); }; tx.onerror = () => rej(tx.error); });`;
  // (1) 一覧の記録で 160MB → 始める前に断る
  const oldSize = await idb(putMeta, { key: prevKey, size: 160 * 1024 * 1024 });
  const mark1 = await markNow();
  await page.click('#btn-check-chain');
  await doneSay('btn-check-chain');
  const s1 = await say();
  const a1 = (await since(mark1)).map((e) => e.s);
  await idb(putMeta, { key: prevKey, size: oldSize });
  check('L12 続けて開く比べ：前の図面が一覧の記録で 150MB 以上なら、何も開かずに断る',
    prevKey && /止めました：前に開く図面が大きい（160 MB）ので調べませんでした（150MB 以上の図面では行いません）/.test(s1) && !a1.includes('open') && !a1.includes('lc-step'), { s1, a1: a1.join(' ') });
  // (2) 一覧の記録は小さいが、読み出した中身が 150MB 以上 → 開かない（実際のバイト数で確かめる）
  // 端末の保存へ 150MB を書くのは自動検査のブラウザでは通らないので、読み出しの答えだけを 150MB＋1 バイトの中身に差し替える
  await page.evaluate((k) => {
    window.__bigBuf = new ArrayBuffer(150 * 1024 * 1024 + 1);
    window.__origGet = IDBObjectStore.prototype.get;
    IDBObjectStore.prototype.get = function (key) {
      const req = window.__origGet.call(this, key);
      if (this.name === 'recent-data' && key === k) Object.defineProperty(req, 'result', { get: () => window.__bigBuf });
      return req;
    };
  }, prevKey);
  const mark2 = await markNow();
  await page.click('#btn-check-chain');
  await doneSay('btn-check-chain');
  const s2 = await say();
  const a2 = (await since(mark2)).map((e) => e.s);
  await page.evaluate(() => { IDBObjectStore.prototype.get = window.__origGet; window.__bigBuf = null; });
  const st = await nowState();
  check('L12 前の図面の中身が実際に 150MB 以上なら、読み出したあと開かずに止める（表示は従来の形のまま）',
    /調べられませんでした：1 回目を開けませんでした（大きい図面（150 MB）なので開き直しませんでした（150MB 以上の図面では行いません））（後片付け ふだんの形に戻っています）/.test(s2)
    && a2.includes('lc-step') && !a2.includes('open') && st.title === 'b-synth.jww' && st.sceneNow && st.indexNow, { s2, a2: a2.join(' '), st });
}

// ---------- L13. 後片付けの開き直しより、利用者の操作を優先する（段階5-16 修正版の審査 1）----------
// (a) 後片付けの読み出し中に別の図面を開いた → 前の図面を開き直さない
{
  await ensureB();
  await page.evaluate(() => { window.__pauseAt = 'clean-read'; window.__pauseHit = 1; window.__hits = 0; window.__paused = false; });
  await page.click('#btn-check-load');
  await waitOnStage('shown');
  const mark = await markNow();
  await clickStop();
  await page.waitForFunction(() => window.__paused === true, null, { timeout: 120000 });
  await page.setInputFiles('#file', fileA);
  await opened('a-ruishin.jww');
  await page.evaluate(() => window.__resume());
  await doneSay('btn-check-load');
  await page.waitForTimeout(1500);
  await page.evaluate(() => { window.__pauseAt = null; });
  const s = await say();
  const text = await copy('btn-check-load-copy');
  const st = await nowState();
  const after = (await since(mark)).map((e) => e.s);
  check('L13a 後片付けの読み出し中に別の図面を開いた：前の図面を開き直さず、開いた図面はふだんの形のまま',
    st.title === 'a-ruishin.jww' && st.sceneNow && st.indexNow && after.filter((x) => x === 'open').length === 1 && after.filter((x) => x === 'lc-clean').length === 1
    && /利用者の操作を優先/.test(text) && /止めました：中止を押した（後片付け ふだんの形に戻っています）/.test(s), { s, st, after: after.join(' '), line: text.split('\n').find((l) => /^後片付け/.test(l)) });
}
// (b) 後片付けを待っている間（裏にいる間）に別の図面を開いた → 前に戻っても前の図面を開き直さない
{
  await ensureB();
  await page.click('#btn-check-load');
  await waitOnStage('shown');
  const mark = await markNow();
  await setHidden(true);
  await page.waitForTimeout(800);
  await page.setInputFiles('#file', fileA);
  await opened('a-ruishin.jww');
  await setHidden(false);
  await doneSay('btn-check-load');
  await page.waitForTimeout(1500);
  const s = await say();
  const text = await copy('btn-check-load-copy');
  const st = await nowState();
  const after = (await since(mark)).map((e) => e.s);
  check('L13b 後片付けを待っている間に別の図面を開いた：前に戻っても前の図面を開き直さない',
    st.title === 'a-ruishin.jww' && st.sceneNow && st.indexNow && after.filter((x) => x === 'open').length === 1 && !after.includes('lc-clean')
    && /利用者の操作を優先/.test(text) && /止めました：アプリが裏へ回った（後片付け ふだんの形に戻っています）/.test(s), { s, st, after: after.join(' ') });
}
// (c) 後片付けの開き直しの前にまた裏へ回った → 裏にいる間は始めず、前に戻ってから 1 回だけ開き直す
{
  await ensureB();
  await page.evaluate(() => { window.__pauseAt = 'clean-read'; window.__pauseHit = 1; window.__hits = 0; window.__paused = false; });
  await page.click('#btn-check-load');
  await waitOnStage('shown');
  const mark = await markNow();
  await clickStop();
  await page.waitForFunction(() => window.__paused === true, null, { timeout: 120000 });
  await setHidden(true);
  await page.evaluate(() => window.__resume());
  await page.waitForTimeout(1500);
  const hiddenOpens = (await since(mark)).filter((e) => e.s === 'open').length;
  await setHidden(false);
  await doneSay('btn-check-load');
  await page.evaluate(() => { window.__pauseAt = null; });
  const s = await say();
  const text = await copy('btn-check-load-copy');
  const st = await nowState();
  const after = (await since(mark)).map((e) => e.s);
  check('L13c 後片付けの開き直しの前にまた裏へ回った：裏にいる間は何も開かず、前に戻ってから 1 回だけ従来の形で開き直す',
    hiddenOpens === 0 && after.filter((x) => x === 'open').length === 1 && st.title === 'b-synth.jww' && st.sceneNow && st.indexNow
    && /また裏へ回った/.test(text) && /止めました：中止を押した（後片付け ふだんの形に戻っています）/.test(s), { s, st, hiddenOpens, after: after.join(' ') });
}

// ---------- L14. 比べは同じでも、後片付けを終えられなかったら検査全体を合格と見せない（段階5-16 修正版の審査 2）----------
{
  await ensureB();
  await page.click('#btn-check-load');
  await page.waitForFunction(() => {
    const a = JSON.parse(localStorage.getItem('jww-viewer:stage-log') ?? '[]');
    const k = a.map((e) => e.s).lastIndexOf('lc');
    return k >= 0 && a.slice(k).some((e) => e.s === 'lc-step');
  }, null, { timeout: 120000 });
  // 開発用の記録を検査の途中で書き換える（切り替えは何も変えない空の記録）→ 終わったあと「前と同じ」でなくなる＝後片付けを終えられなかった扱い
  await page.evaluate(() => localStorage.setItem('jww-viewer:dev-stage5', '{}'));
  await doneSay('btn-check-load');
  await page.evaluate(() => localStorage.removeItem('jww-viewer:dev-stage5'));
  const s = await say();
  const text = await copy('btn-check-load-copy');
  check('L14 比べた所はすべて同じでも、後片付けを終えられなかったら「合格ではありません」「判定：合格としない」と出し、「同じ」「戻っています」とは出さない',
    /比べ終わりました（比べた所は同じですが、後片付けを終えられなかったので合格ではありません）（後片付け ふだんの形に戻っていません（要確認））/.test(s)
    && /判定：合格としない（比べた 3 組は同じ・違い 0。ただし後片付けを終えられなかった/.test(text) && !/判定：同じ/.test(text) && !/従来の形と同じ/.test(s),
    { s, v: text.split('\n').filter((l) => /判定|後片付け/.test(l)).join(' / ') });
}

// ---------- L6. 計測の記録があるときは、消してよいか聞く（いいえなら比べない）----------
{
  await page.click('#btn-info-close').catch(() => {});
  // 記録は端末に残るので、ふだんは消えない（e2e-recstore.mjs）。ここでは残す先がないときの、これまでの確かめ方を見る
  const has = await page.evaluate(() => {
    const a = window.__jww;
    a.recStore?.leave();
    const p = (x) => ({ x, y: 0, glayer: 0, kind: 'end', scale: 1 });
    a.records.push({ no: 99, mode: 'length', value: '1', detail: '', points: [p(0), p(1)], scale: 1, fixedScale: false, scaleText: '1/1', color: 'blue', height: 2500, time: Date.now() });
    return a.records.length;
  });
  await openInfo();
  await page.click('#btn-check-load');
  await page.waitForTimeout(500);
  const asked = await page.evaluate(() => ({ shown: !document.getElementById('confirm-dialog').classList.contains('hidden'), title: document.getElementById('confirm-title').textContent }));
  const started = await page.evaluate(() => !!window.__jww.lcCtl);
  check('L6 計測の記録があるときは、開き直す前に消してよいか聞き、答えるまで始めない', has > 0 && asked.shown && /計測の記録（1 件）が消えます/.test(asked.title) && !started, { asked, started });
  await page.click('#btn-confirm-cancel');
  await page.waitForTimeout(300);
  check('L6 「やめる」なら比べず、記録も残る', await page.evaluate(() => !window.__jww.lcCtl && window.__jww.records.length === 1), {});
  await page.evaluate(() => { window.__jww.records.length = 0; });
}

// ---------- L15. I-028：前の図面の出し直しは、アプリが前に戻ってから。読み出しに失敗したら 1 回だけやり直す（D-135）----------
// 実機では、裏にいる間に始めた出し直しの読み出しが、前に戻った直後に失敗した（見立て：裏にいる間は保存場所の読み出しが止められる。未確定）。
// PC では同じことが起きないので、「裏にいる間の recent-data の読み出しは失敗する」「次の n 回の読み出しは失敗する」を作って確かめる
{
  // 前の図面を必ず手放す形にする（開発用の記録。終わったら消す）と、読み出しの失敗を作る仕掛け
  const arm = () => page.evaluate(() => {
    localStorage.setItem('jww-viewer:dev-stage5', JSON.stringify({ releaseMinBytes: 0 }));
    if (!window.__origGet) window.__origGet = IDBObjectStore.prototype.get;
    window.__failGet = 0;
    window.__failHidden = true;
    window.__dataGets = 0;
    IDBObjectStore.prototype.get = function (...a) {
      if (this.name === 'recent-data') {
        // 数えるのは、手放した前の図面（出し直しで読む図面）の読み出しだけ
        if (window.__jww.released && a[0] === window.__jww.released.key) window.__dataGets++;
        if (window.__failHidden && document.visibilityState === 'hidden') throw new DOMException('裏にいる間の読み出し（試し）', 'UnknownError');
        if (window.__failGet > 0) { window.__failGet--; throw new DOMException('読み出しの失敗（試し）', 'UnknownError'); }
      }
      return window.__origGet.apply(this, a);
    };
  });
  const disarm = () => page.evaluate(() => {
    localStorage.removeItem('jww-viewer:dev-stage5');
    if (window.__origGet) IDBObjectStore.prototype.get = window.__origGet;
    window.__failGet = 0;
    window.__failHidden = false;
  });
  /** 比べの 1 回目（従来の形）の解析中に裏へ回す。返すのは裏へ回した所の印 */
  const hideInParse = async () => {
    await ensureB();
    await arm();
    await page.evaluate(() => { window.__pauseAt = 'before-parse'; window.__pauseHit = 1; window.__hits = 0; window.__paused = false; });
    await page.click('#btn-check-load');
    await page.waitForFunction(() => window.__paused === true, null, { timeout: 120000 });
    await page.evaluate(() => { window.__holdNext = true; window.__resume(); });
    await page.waitForFunction(() => !!window.__heldWorker, null, { timeout: 30000 });
    await waitOnStage('parse');
    const mark = await markNow();
    await setHidden(true);
    await page.waitForTimeout(300);
    await page.evaluate(() => window.__release());
    return mark;
  };
  const released = (after) => after.includes('release-ok');

  // (a) 裏にいる間は読み出さず、前に戻ってから 1 回で出し直す
  {
    const mark = await hideInParse();
    await page.waitForTimeout(2000);
    const hiddenPart = (await since(mark)).map((e) => e.s);
    const getsHidden = await page.evaluate(() => window.__dataGets);
    await setHidden(false);
    await doneSay('btn-check-load');
    await page.waitForFunction(() => !window.__jww.active, null, { timeout: 60000 });
    await page.waitForTimeout(500);
    const s = await say();
    const st = await nowState();
    const all = await stageAll();
    const after = (await since(mark)).map((e) => e.s);
    await disarm();
    const ok = hiddenPart.includes('restore') && hiddenPart.includes('restore-wait') && !hiddenPart.includes('restore-read') && !hiddenPart.includes('restore-fail') && getsHidden === 0
      && after.filter((x) => x === 'restore-read').length === 1 && after.includes('restore-ok') && !after.includes('restore-retry') && !after.includes('restore-fail')
      && st.title === 'b-synth.jww' && st.sceneNow && st.indexNow && !st.busy && /止めました：アプリが裏へ回った（後片付け ふだんの形に戻っています）/.test(s)
      && all.filter((e) => e.s === 'lc-free').pop()?.a === 1;
    check('L15a 比べの解析中に裏へ回った：裏にいる間は前の図面を読み出さず（読み出し 0 回）、前に戻ってから 1 回で出し直し、表示は従来の形', ok,
      ok ? undefined : { s, st, hiddenPart: hiddenPart.join(' '), after: after.join(' '), getsHidden });
  }
  // (b) 前に戻ってからの読み出しが 1 回失敗 → 前にいることを確かめて 1 回だけやり直し、出し直せる
  {
    const mark = await hideInParse();
    await page.waitForTimeout(800);
    await page.evaluate(() => { window.__failGet = 1; });
    await setHidden(false);
    await doneSay('btn-check-load');
    await page.waitForFunction(() => !window.__jww.active, null, { timeout: 60000 });
    await page.waitForTimeout(500);
    const s = await say();
    const st = await nowState();
    const after = (await since(mark)).map((e) => e.s);
    await disarm();
    const ok = after.filter((x) => x === 'restore-retry').length === 1 && after.filter((x) => x === 'restore-read').length === 1 && after.includes('restore-ok') && !after.includes('restore-fail')
      && st.title === 'b-synth.jww' && st.sceneNow && st.indexNow && /止めました：アプリが裏へ回った（後片付け ふだんの形に戻っています）/.test(s);
    check('L15b 前に戻ってからの読み出しが 1 回失敗：1 回だけやり直して前の図面に戻る', ok, ok ? undefined : { s, st, after: after.join(' ') });
  }
  // (c) やり直しも失敗 → それ以上は読まず、最初の画面で知らせる。保存した図面は残り、手で開き直せる
  {
    const mark = await hideInParse();
    await page.waitForTimeout(800);
    await page.evaluate(() => { window.__failGet = 2; });
    await setHidden(false);
    await doneSay('btn-check-load');
    await page.waitForFunction(() => !window.__jww.active, null, { timeout: 60000 });
    await page.waitForTimeout(500);
    const after = (await since(mark)).map((e) => e.s);
    const gets = await page.evaluate(() => window.__dataGets);
    const welcome = await page.evaluate(() => ({ shown: !document.getElementById('welcome')?.classList.contains('hidden'), text: document.getElementById('welcome')?.textContent ?? '' }));
    const kept = await page.evaluate(() => window.__jww.recent.some((r) => r.name === 'b-synth.jww'));
    await disarm();
    // 手で開き直す（最近の一覧から＝保存した中身を読む）
    await page.evaluate(() => window.__jww.openRecent(window.__jww.recent.find((r) => r.name === 'b-synth.jww').key));
    await opened('b-synth.jww');
    const st = await nowState();
    const ok = after.filter((x) => x === 'restore-retry').length === 1 && after.includes('restore-fail') && !after.includes('restore-read') && gets === 2
      && welcome.shown && /前の図面（b-synth\.jww）も出し直せませんでした/.test(welcome.text) && kept && st.title === 'b-synth.jww' && st.sceneNow && st.indexNow;
    check('L15c やり直しも失敗：読み出しは 2 回で終わり、最初の画面で知らせる。保存した図面は一覧に残り、手で開き直せる', ok,
      ok ? undefined : { after: after.join(' '), gets, welcome, kept, st });
  }
  // (d) 前に戻るのを待っている間に別の図面を開いた → 利用者を優先し、古い図面は出し直さない（あとからも開かない）
  {
    const mark = await hideInParse();
    await page.waitForTimeout(800);
    // 裏にいる間に「ファイル」から別の図面が渡された（共有から開いた、に当たる）
    await page.setInputFiles('#file', fileA);
    await page.waitForTimeout(300);
    await setHidden(false);
    await opened('a-ruishin.jww');
    await doneSay('btn-check-load');
    await page.waitForTimeout(2500);
    const after = (await since(mark)).map((e) => e.s);
    const st = await nowState();
    const gets = await page.evaluate(() => window.__dataGets);
    await disarm();
    const ok = st.title === 'a-ruishin.jww' && st.sceneNow && st.indexNow && !after.includes('restore-read') && !after.includes('restore-ok') && !after.includes('restore-fail') && gets === 0;
    check('L15d 前に戻るのを待っている間に別の図面を開いた：その図面を開き、古い図面は出し直さない（読み出し 0 回）', ok,
      ok ? undefined : { after: after.join(' '), st, gets });
  }
  // (e) 裏と前を何度か行き来しても、出し直しの読み出しは 1 回だけ（重なった読み込みをしない）
  {
    const mark = await hideInParse();
    for (let i = 0; i < 3; i++) { await page.waitForTimeout(300); await setHidden(false); await page.waitForTimeout(30); await setHidden(true); }
    await page.waitForTimeout(500);
    await setHidden(false);
    await doneSay('btn-check-load');
    await page.waitForFunction(() => !window.__jww.active, null, { timeout: 60000 });
    await page.waitForTimeout(500);
    const after = (await since(mark)).map((e) => e.s);
    const st = await nowState();
    await disarm();
    const reads = after.filter((x) => x === 'restore-read').length;
    const ok = reads === 1 && after.filter((x) => x === 'restore').length === 1 && after.includes('restore-ok') && st.title === 'b-synth.jww' && st.sceneNow && st.indexNow;
    check('L15e 裏と前を行き来しても、出し直しは 1 回だけで前の図面に戻る', ok, ok ? undefined : { after: after.join(' '), st });
  }
  check('L15 前の図面を手放す形で試した（release-ok が記録された）', released((await stageAll()).map((e) => e.s)), {});
}

// ---------- L7. 開き直している途中で終わった（強制終了の代わりに読み込み直す）：次の起動で「検査中に終わった」と分かり、切り替えは残らない ----------
{
  await page.goto(`${srv.url}?check`, { waitUntil: 'networkidle' });
  await page.evaluate(() => { window.__copied = []; navigator.clipboard.writeText = async (t) => { window.__copied.push(t); }; });
  await page.waitForFunction(() => !!window.__jww.scene, null, { timeout: 30000 }).catch(() => {});
  if (!(await page.evaluate(() => !!window.__jww.scene))) { await page.setInputFiles('#file', fileB); await opened('b-synth.jww'); }
  await openInfo();
  await page.click('#btn-check-load');
  await page.waitForFunction((nb) => {
    const a = JSON.parse(localStorage.getItem('jww-viewer:stage-log') ?? '[]');
    const k = a.map((x) => x.s).lastIndexOf('lc');
    return k >= 0 && a.slice(k).some((e) => e.s === 'lc-step' && e.b === nb);
  }, NB, { timeout: 120000 });
  // 強制終了の代わり：裏へ回った知らせを届けずに読み込み直す（落ちたときは知らせが来ない。知らせが来れば検査は止まって後片付けまで記録する）
  await page.evaluate(() => window.addEventListener('visibilitychange', (e) => e.stopImmediatePropagation(), true));
  await page.goto(`${srv.url}?check`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(2000);
  const crash = await page.evaluate(() => {
    const list = JSON.parse(localStorage.getItem('jww-viewer:stage-log') ?? '[]');
    const lastLaunch = list.filter((e) => e.s === 'launch').pop();
    return { k2: list.some((e) => e.s === 'launch-k2' && e.l === lastLaunch.l), dev: localStorage.getItem('jww-viewer:dev-stage5') };
  });
  const st = await nowState();
  check('L7 開き直しの途中で終わると、次の起動で「検査中に終わった」と記録し、次の起動は従来の形（切り替えは端末に残っていない）',
    crash.k2 && crash.dev === null && (!st.title || st.sceneNow) && st.indexNow, { crash, st });
}

const failed = results.filter((r) => !r.ok);
console.log(JSON.stringify({ results, errors: errors.filter((e) => !/読み込めませんでした|Failed to load resource/.test(e)), 失敗: failed.length }, null, 2));
await browser.close();
await srv.close();
process.exit(failed.length ? 1 : 0);
