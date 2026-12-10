// 確かめ用「ふだんの開き方で比べる」の判定（段階5-16 の審査 4）：画素を読めなかった・比べる項目が足りないときに、
// 「違い 0」「同じ」と判定しないことを、作った指紋で確かめる（アプリを動かさない）
import { comparePrints, loadVerdict, PRINT_VIEWS, type LoadCheckReport, type Print } from '../src/lcheck.ts';

const results: { name: string; ok: boolean; info?: unknown }[] = [];
const check = (name: string, ok: boolean, info?: unknown): void => { results.push({ name, ok, ...(info === undefined ? {} : { info }) }); };

function print(over: Partial<Print> = {}): Print {
  return {
    segments: 100, entities: 50, lazyCurves: 0, indexLevels: 0, indexCurves: 0, queries: 4,
    snap: Uint32Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]), snapMs: [0.1, 0.1, 0.1, 0.1],
    measure: Float64Array.from([10, 10, 1, 0]), chains: 1, ruishin: Uint32Array.from([7]),
    attrs: Uint32Array.from([9]), texts: 1, textHash: 1, layerHash: 2, scaleHash: 3,
    pixels: PRINT_VIEWS.map((label) => ({ label, w: 64, h: 64, tiles: Uint32Array.from([1, 2, 3, 4]) })),
    pixelsFailed: [], measurePairs: 1, printMs: 1, ...over,
  };
}
const report = (diffs: LoadCheckReport['diffs'], kind: LoadCheckReport['kind'] = 'one', over: Partial<LoadCheckReport> = {}): LoadCheckReport => ({
  run: 1, kind, runs: [], diffs,
  after: { override: true, flags: true, devSame: true, sceneNow: true, indexNow: true, reloaded: false, cleanupOk: true }, totalMs: 0, ...over,
});
const three = (d: ReturnType<typeof comparePrints>): LoadCheckReport['diffs'] => [1, 2, 3].map((k) => ({ label: `組 ${k}`, d }));

// 1. すべてそろって同じ → 同じ
{
  const d = comparePrints(print(), print());
  const v = loadVerdict(report(three(d)));
  check('1 すべて比べて違いなし → 「同じ」', d.unverified.length === 0 && v.v === 'same' && /判定：同じ/.test(v.text), { d: d.unverified, v });
}
// 2. 画素を読めなかった表示がある → 未検証（「同じ」にしない）
{
  const b = print({ pixels: print().pixels.filter((p) => p.label !== '16 倍'), pixelsFailed: ['16 倍（画素を読めなかった）'] });
  const d = comparePrints(print(), b);
  const v = loadVerdict(report(three(d)));
  check('2 画素を読めなかった表示があれば未検証、判定は「未検証あり」', v.v === 'unverified' && d.unverified.some((u) => /16 倍/.test(u)) && !/判定：同じ/.test(v.text), { u: d.unverified, v: v.text });
}
// 3. 両方とも画素が 1 つも取れない → 未検証（以前は「画素 違い 0」に見えた）
{
  const a = print({ pixels: [], pixelsFailed: PRINT_VIEWS.map((l) => `${l}（画素を読めなかった）`) });
  const d = comparePrints(a, a);
  const v = loadVerdict(report(three(d)));
  check('3 両方とも画素が取れない → 4 つの表示すべて未検証、「同じ」にしない', v.v === 'unverified' && PRINT_VIEWS.every((l) => d.unverified.some((u) => u.includes(l))), { u: d.unverified });
}
// 4. 描画面の大きさが違う → 違い数に入れず未検証
{
  const b = print({ pixels: print().pixels.map((p) => ({ ...p, w: 32 })) });
  const d = comparePrints(print(), b);
  check('4 描画面の大きさが違う表示は未検証（比べられない）', d.unverified.some((u) => /大きさが違う/.test(u)) && loadVerdict(report(three(d))).v === 'unverified', { u: d.unverified });
}
// 5. 吸着の答えが 0 件・計測の組なし・累進を作れない・属性なし → それぞれ未検証
{
  const d = comparePrints(print({ snap: new Uint32Array(0), measurePairs: 0, ruishinError: 'x', attrs: new Uint32Array(0) }), print({ snap: new Uint32Array(0), measurePairs: 0, ruishinError: 'x', attrs: new Uint32Array(0) }));
  const want = [/吸着/, /計測/, /累進/, /属性/];
  check('5 吸着 0 件・計測の組なし・累進を作れない・属性なし は、それぞれ未検証', want.every((w) => d.unverified.some((u) => w.test(u))) && loadVerdict(report(three(d))).v === 'unverified', { u: d.unverified });
}
// 6. 比べの組が足りない（1 枚は 3 組、続けて開くは 1 組）→ 未検証
{
  const d = comparePrints(print(), print());
  const v1 = loadVerdict(report([{ label: '組 1', d }]));
  const v0 = loadVerdict(report([], 'chain'));
  check('6 比べの組が足りなければ未検証（1 枚で 1／3 組、続けて開くで 0／1 組）', v1.v === 'unverified' && /1／3/.test(v1.unverified.join()) && v0.v === 'unverified', { v1: v1.unverified, v0: v0.unverified });
}
// 7. 違いがあれば「違いあり」、止めた・失敗は「検査失敗」
{
  const d = comparePrints(print(), print({ attrs: Uint32Array.from([8]) }));
  const v = loadVerdict(report(three(d)));
  const f = loadVerdict(report(three(comparePrints(print(), print())), 'one', { stopped: '中止を押した' }));
  const e = loadVerdict(report([], 'one', { error: '開けなかった' }));
  check('7 違いがあれば「違いあり」、止めた・失敗は「検査失敗」（合格としない）', v.v === 'diff' && f.v === 'failed' && e.v === 'failed' && /合格とはしない/.test(f.text), { v: v.text, f: f.text, e: e.text });
}

// 8. 比べた所がすべて同じでも、後片付けを確かめられなかった・終えられなかったら、検査全体は合格としない（段階5-16 修正版の審査 2）
{
  const d = comparePrints(print(), print());
  const base = report(three(d));
  const vNull = loadVerdict({ ...base, after: { ...base.after, cleanupOk: null } });
  const vFalse = loadVerdict({ ...base, after: { ...base.after, cleanupOk: false } });
  const vOk = loadVerdict(base);
  check('8 比べは同じでも後片付けが未確認・失敗なら「合格としない」、確かめたときだけ「同じ」',
    vNull.v === 'cleanup' && vFalse.v === 'cleanup' && /合格としない/.test(vNull.text) && /確かめられなかった/.test(vNull.text) && /終えられなかった/.test(vFalse.text)
    && !/判定：同じ/.test(vNull.text + vFalse.text) && vOk.v === 'same' && /後片付けも確かめた/.test(vOk.text), { vNull: vNull.text, vFalse: vFalse.text, vOk: vOk.text });
}

const failed = results.filter((r) => !r.ok);
console.log(JSON.stringify({ results, 失敗: failed.length }, null, 2));
process.exit(failed.length ? 1 : 0);
