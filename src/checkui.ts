/**
 * 確かめ用の画面（TestFlight の内部テスターだけに配る確かめ用の版だけ）。
 * 図面情報のいちばん下の「確かめ用」の欄と、そこから動かす比べる検査（吸着の索引・描き方・ふだんの開き方など）。
 * main.ts から、確かめ用の版のときだけ import() で読み込む。ふだんの版（CHECK_BUILD = false）の本番ビルドでは
 * 読み込む所ごと消えるので、配布用の束に入らない（D-142）
 */
import type { App } from './main.ts';
import type { Scene } from './render/geometry.ts';
import { segsOf } from './render/segs.ts';
import { BACKGROUND_RGB, buildPalette } from './render/theme.ts';
import { CPU_OFF, CPU_ON, cpuMode, modeCode, sameCpuMode, setStage5Dev, stage5, stage5DevRaw } from './stage5.ts';
import { actualSw, methodNames, msaaText, runMagCheck, magReportText, runSpeedCheck, speedReportText } from './mcheck.ts';
import { timeStats } from './render/kcull.ts';
import { drawTune } from './render/renderer.ts';
import { loadRecent } from './storage.ts';
import { fetchSample } from './sample.ts';
import { CHECK_SCREEN } from './checkbuild.ts';
import { isNative } from './native.ts';
import { kReportText, runKCheck } from './kcheck.ts';
import { K2Control, K2_MAX_FILE_BYTES, K2_STOP, STOP_TEXT, kDrawReportText, runKDrawCheck } from './kcheck2.ts';
import { runShaderCheck, shaderReportText } from './kshader.ts';
import { a3ReportText, runA3Check } from './acheck.ts';
import { drawPoints, drawReportText, drawTotals, runDrawCheck } from './dcheck.ts';
import { parseCopy, runSnapCheck, snapPoints, snapReportText } from './scheck.ts';
import { comparePrints, loadPoints, loadReportText, loadVerdict, takePrint, type LoadCheckReport, type LoadRun } from './lcheck.ts';
import { splitForCopy } from './copyparts.ts';
import { lastLaunchEndedInCheck, mb, setStageListener, stage, stageEntries, stageLogText } from './stagelog.ts';

const el = <T extends HTMLElement>(id: string): T => {
  const node = document.getElementById(id);
  if (!node) throw new Error(`要素が見つかりません: ${id}`);
  return node as T;
};

/** アプリの版とビルド番号（確かめ用のコピーに添える。iOS アプリで分かったときに入れる） */
let appVersion = 'web';
if (isNative) {
  void import('@capacitor/app').then(({ App: CapApp }) => CapApp.getInfo()).then((i) => { appVersion = `${i.version} (${i.build})`; }).catch(() => {});
}

/**
 * 分けてコピー（D-142 3）：9,000 字を超える結果は、押すたびに次の分（1/3 → 2/3 → 3/3 → 1/3 …）をコピーする。
 * ボタンの名前に次にコピーする分を出す。結果が変わったら 1 つめから
 */
const copyState = new Map<string, { text: string; parts: string[]; next: number }>();
function partsOf(id: string, text: string): { text: string; parts: string[]; next: number } {
  let s = copyState.get(id);
  if (!s || s.text !== text) {
    s = { text, parts: splitForCopy(text, appVersion), next: 0 };
    copyState.set(id, s);
  }
  return s;
}
function syncCopyLabel(id: string, text: string): void {
  const b = document.getElementById(id);
  if (!b) return;
  const base = b.dataset.base ?? (b.dataset.base = b.textContent ?? '');
  const s = text ? partsOf(id, text) : null;
  b.textContent = s && s.parts.length > 1 ? `${base}（${s.next + 1}/${s.parts.length}）` : base;
}
/** 押したその場でコピーする（iOS は押した直後でないとコピーできない） */
function copyPart(app: App, id: string, text: string, message: string): void {
  const s = partsOf(id, text);
  const k = s.next, n = s.parts.length;
  app.copyText(s.parts[k], n > 1 ? `${message}（${k + 1}/${n}）${k + 1 < n ? `。もう一度押すと ${k + 2}/${n} をコピーします` : '。これで全部です'}` : message);
  s.next = (k + 1) % n;
  syncCopyLabel(id, text);
}
/**
 * いまの形（D-143）：ふだんの形（既定）と、表示中の図面がどの形で開いたか。確かめ用の欄のいちばん上と、コピーの版の行に出す。
 * 本命が既定 ON で実際に動いているかを、検査を押さなくても見られるように
 */
let modeApp: App | null = null;
function modeText(app: App | null): string {
  const usual = modeCode(cpuMode(stage5()));
  const name = (c: number): string => (c === 1 ? '本命' : c === 0 ? '従来の形' : c === 2 ? '組み合わせを変えた形' : '分からない');
  const head = `ふだんの形：${name(usual)}${usual === 1 ? '（既定 ON）' : ''}`;
  const sc = app?.scene;
  if (!app || !sc) return `${head}・表示中の図面：なし`;
  const shown = modeCode(app.shownMode);
  const lazy = sc.curveKeep?.lazy ?? 0;
  const idx = app.snapIndex;
  return `${head}・表示中の図面：${name(shown)}で開いた（線分を持たない円 ${lazy.toLocaleString()} 個・線分 ${segsOf(sc).count.toLocaleString()} 本のうち持っている ${(sc.linePos.length / 4).toLocaleString()} 本`
    + `・吸着の索引 ${app.shownMode?.snapLevels ? '何段かの升目' : '従来の 1 段の升目'}${idx?.curveCount ? `・円を 1 件にした ${idx.curveCount.toLocaleString()} 個` : ''}）`
    + ` ／ ${kmText(app, sc)}`;
}

/**
 * D-165：K・M の様子（確認用ビルドで 100MB 級を確かめる所）。ふだんの K・M の入り切り、表示中の図面の描き方・GPU の線データ・
 * 一部未表示の原因・図形の数・開くのにかかった時間（選んでから描き終えるまで。端末の実メモリは WebKit では測れない）
 */
function kmText(app: App, sc: NonNullable<App['scene']>): string {
  const s5 = stage5();
  const lm = app.renderer.lineMethod;
  const how = lm.method === 'k' ? `K（GPU の線データ ${lm.stats?.allocBytes ? (lm.stats.allocBytes / 1e6).toFixed(1) : '-'}MB）`
    : lm.method === 'lines' ? `今の描き方（${lm.fallback ?? '-'}）` : '線を描いていない';
  const causes = sc.missing?.causes.join('・') ?? 'なし';
  const open = app.lastOpenMs > 0 ? `${(app.lastOpenMs / 1000).toFixed(1)} 秒` : '-';
  return `K・M：ふだんは K ${s5.kDraw ? '入' : '切'}・M ${s5.mDraw ? '入' : '切'}・表示中の図面は ${sc.kPlan ? 'K の予定で読んだ' : 'K の予定なしで読んだ'}・描き方 ${how}`
    + `・図形 ${sc.entities.count.toLocaleString()} 個・一部未表示の原因 ${causes}・開くのにかかった時間 ${open}`
    + ` ／ 段階B：ふだんは B-1 ${s5.kCull ? '入' : '切'}・B-2 ${s5.motionImage ? '入' : '切'}・${bText(app)}`
    + ` ／ D-182：拡大鏡 M-1 ${s5.magWide ? '入' : '切'}・M-2 ${s5.magFinish ? '入' : '切'}・M-3 ${s5.magShare ? '入' : '切'}`
    + `・円の細かい描き直し ${s5.fineCurve ? '入' : '切'}・止めた判定 S-1 ${s5.quickSettle ? '入' : '切'}・${msaaText(app.renderer)}`
    + ` ／ D-187：I-115 本数の比 ${s5.costBySegs ? '入' : '切'}・T-1 拡大鏡の絵の使い回し ${s5.magTile ? `入（範囲 ${drawTune.magTileK} 倍）` : '切'}${s5.magTile && app.renderer.msaaActual ? '（MSAA が入っているので働かない）' : ''}・W-2 まわりの小さな絵 ${s5.aroundImage ? '入' : '切'}`;
}

/** D-170：段階 B-1・B-2 の様子（使えているか・使えない理由・持っている量） */
function bText(app: App): string {
  const ci = app.renderer.cullInfo;
  const mi = app.renderer.motionInfo;
  const mb = (b: number): string => (b / 1e6).toFixed(1);
  const b1 = ci.off === null || ci.main
    ? `B-1 は表を使える（画面用 GPU ${mb(ci.main?.gpuBytes ?? 0)}MB・拡大鏡用 ${mb(ci.inset?.gpuBytes ?? 0)}MB）`
    : ci.off === 'off' ? 'B-1 は切' : `B-1 は使わない（${ci.off}）`;
  const b2 = mi.img ? `B-2 は絵を持っている（GPU ${mb(mi.img.gpuBytes)}MB）`
    : mi.off === 'off' ? 'B-2 は切' : mi.off ? `B-2 は使わない（${mi.off}）` : 'B-2 はまだ絵がない';
  // D-176：動かす間に絵を使うかは、正確な 1 こまの時間で決める
  const ec = app.renderer.exactCostInfo;
  const b3 = ec ? `正確な 1 こま 約 ${Math.round(ec.ms)}ms（動かす間は${ec.slow ? '絵' : '正確に描く'}）` : '';
  return `${b1}・${b2}${b3 ? '・' + b3 : ''}`;
}

/** D-182：ふだんの操作の記録（この図面を開いてから。数と時間だけ） */
/** D-187：I-115・T-1・W-2 の様子と、GPU に足して持っている量（数えた量。端末の実メモリではない） */
function extraText(app: App): string {
  const R = app.renderer;
  const e = R.extraBytes;
  const mb = (b: number): string => (b / 1048576).toFixed(1);
  const t = R.magTStats;
  const a = R.motionInfo.img?.around;
  const c = R.costEst;
  return `I-115 本数の比で決めた：絵 ${c.slow}・正確 ${c.fast}・少ない本数で正確 ${c.light}`
    + ` ／ T-1（範囲 ${drawTune.magTileK} 倍）：写した ${t.reuse}・最初 ${t.first}・描き直し ${t.rebuild}・使わなかった ${t.skipped}${t.skipWhy ? `（${t.skipWhy}）` : ''}・失敗 ${t.fails}・丸め最大 ${t.maxRound.toFixed(2)} 画素`
    + ` ／ W-2：作った ${a?.builds ?? 0}・途中でやめた ${a?.aborted ?? 0}・使ったこま ${a?.frames ?? 0}${a?.waitFailed ? `・描き終わりを確かめられずやめた ${a.waitFailed}` : ''}${a?.failed ? `・作れない（${a.failed}）` : ''}`
    + `${a && a.stripMs.length ? `・1 回分（${drawTune.aroundStrips} 回に分けて作る）平均 ${timeStats(a.stripMs).avg}ms 最大 ${timeStats(a.stripMs).max}ms` : ''}`
    + `${a && a.buildMs.length ? `・作り終えるまで 平均 ${timeStats(a.buildMs).avg}ms 最大 ${timeStats(a.buildMs).max}ms` : ''}`
    + ` ／ GPU に足した量（数えた量）：表 ${mb(e.cull)}MB（最大 ${mb(e.cullPeak)}）・B-2 の絵 ${mb(e.motion)}・W-2 ${mb(e.around)}・T-1 ${mb(e.tile)}・予算の残り ${mb(e.budget)}MB・先に取る量 ${mb(e.reserved)}MB`;
}

function opLogText(app: App): string {
  const log = app.opLog;
  const st = (a: number[]): string => {
    if (!a.length) return 'なし';
    const t = timeStats(a);
    return `${a.length} こま 平均 ${t.avg}ms・95% ${t.p95}ms・最大 ${t.max}ms・33ms超 ${a.filter((x) => x > 33).length}・100ms超 ${a.filter((x) => x > 100).length}`;
  };
  const tm = (a: number[]): string => {
    if (!a.length) return 'なし';
    const t = timeStats(a);
    return `${a.length} 回 平均 ${t.avg}ms・95% ${t.p95}ms・最大 ${t.max}ms`;
  };
  const s5 = stage5();
  const ms = app.motionStats;
  const h = log.mag.how;
  return [
    '■ ふだんの操作の記録（D-182。この図面を開いてから。数と時間だけ）',
    `方式：${methodNames(app.renderer.lineMethod.method, actualSw())}・止めた判定 S-1 ${s5.quickSettle ? '入（120ms・揺れ 1.5 CSS ピクセルまで無視）' : '切（200ms）'}・${msaaText(app.renderer)}`,
    '□ 計測中の拡大鏡（こまの間隔＝前のこまから次のこままで。画面に出る速さの目安）',
    `  長押し ${log.mag.holds} 回・${st(log.mag.frames)}`,
    `  指を止めていた間（描く頼みが無かった間。こまの間隔に入れず、頼まれてから描くまでを数えた）：${log.mag.idle.length ? `${log.mag.idle.length} 回・最長 ${timeStats(log.mag.idle).max}ms` : 'なし'}`,
    `  拡大鏡の表ができる前（全部の線で描いた）：${st(log.mag.pre)}`,
    `  できた後：${st(log.mag.post)}`,
    `  描き方の内訳：自分の表 ${h.own}・画面用の表〈M-3〉${h.share}・そのこまで作り終えた〈M-2〉${h.finish}・全部の線 ${h.full}・取っておいた絵を写しただけ〈T-1〉${h.reuse}`
      + `（内訳の合計は、こまの間隔の数＋長押しの最初のこま ${log.mag.holds}。最初のこまは前のこまが無いので間隔に入らない）`,
    `  T-1 拡大鏡の絵：最初に描いた ${st(log.mag.tile.first)}／描き直した ${st(log.mag.tile.rebuild)}／写しただけ ${st(log.mag.tile.reuse)}`,
    `  ${extraText(app)}`,
    '□ 画面の縦横（大きさ）が変わった時',
    `  変わった ${log.rotate.changes} 回・正確に描き直した ${log.rotate.redraws} 回・変わってから描き直して次のこままで：${tm(log.rotate.ms)}`,
    '□ 指を離さず止めた時',
    `  動いたと見なした ${ms.moves}・小さな揺れとして止めた判定を進めた ${ms.jitters}（揺れ 最大 ${ms.maxJitterPx.toFixed(1)} CSS ピクセル）・止まって正確に描いた ${ms.settles}`,
    `  最後に動いてから正確に描き始めるまで：${tm(log.settle.waits)}`,
    `  正確な 1 こま（描き始めてから次のこままで）：${tm(log.settle.draws)}`,
  ].join('\n');
}

/** 要点（D-142 3）：結果のいちばん上に出す */
const pointsBlock = (lines: string[]): string => ['■ 要点（合否に要る所。くわしくは下）', ...lines].join('\n');

/**
 * 確かめ用の版だけ：図面情報のいちばん下に「確かめ用」の欄を出す。
 * 処理の段階の記録（強制終了の調べ）と、K の GPU 精度検査の結果を、1 回押すだけでコピーできるようにする
 */
export function addCheckTools(app: App): void {
  if (!CHECK_SCREEN) return;
  const box = document.createElement('div');
  box.className = 'group-list check-tools';
  box.innerHTML = [
    '<div class="sub">確かめ用（試験版だけ）</div>',
    '<p class="sub check-mode" id="check-mode"></p>',
    '<div class="check-buttons">',
    '<button type="button" class="chip small" id="btn-check-k2-stop" hidden>比べるのを中止</button>',
    '<button type="button" class="chip small" id="btn-check-all">まとめて比べる（吸着・描き方・ふだんの開き方）</button>',
    '<button type="button" class="chip small" id="btn-check-all-copy" hidden>まとめて比べた結果をコピー</button>',
    '<button type="button" class="chip small" id="btn-check-load">ふだんの開き方で比べる（従来の形・本命）</button>',
    '<button type="button" class="chip small" id="btn-check-chain">続けて開いて比べる（前の図面→この図面）</button>',
    '<button type="button" class="chip small" id="btn-check-load-copy" hidden>開き方の比べの結果をコピー</button>',
    '<button type="button" class="chip small" id="btn-check-stage">強制終了の記録をコピー</button>',
    '<button type="button" class="chip small" id="btn-check-k">GPU の精度を調べてコピー</button>',
    '<button type="button" class="chip small" id="btn-check-k2">円の描き方を比べる</button>',
    '<button type="button" class="chip small" id="btn-check-k2-copy" hidden>比べた結果をコピー</button>',
    '<button type="button" class="chip small" id="btn-check-k2-far">遠い図面でも比べる（調べるだけ）</button>',
    '<button type="button" class="chip small" id="btn-check-shader">シェーダの作り置きを調べる</button>',
    '<button type="button" class="chip small" id="btn-check-a3">描き方を速くする試作（A3）を比べる</button>',
    '<button type="button" class="chip small" id="btn-check-a3-copy" hidden>A3 の結果をコピー</button>',
    '<button type="button" class="chip small" id="btn-check-shader-copy" hidden>シェーダの結果をコピー</button>',
    '<button type="button" class="chip small" id="btn-check-snap">吸着の索引を比べる（第2段階・3-1・3-2）</button>',
    '<button type="button" class="chip small" id="btn-check-snap-copy" hidden>吸着の比べの結果をコピー</button>',
    '<button type="button" class="chip small" id="btn-check-draw">描き方の使い分けと作り置きを比べる</button>',
    '<button type="button" class="chip small" id="btn-check-draw-copy" hidden>描き方の比べの結果をコピー</button>',
    '<button type="button" class="chip small" id="btn-check-speed">動かす速さを測る（いまの描き方のまま）</button>',
    '<button type="button" class="chip small" id="btn-check-speed-copy" hidden>速さの結果をコピー</button>',
    '<button type="button" class="chip small" id="btn-check-mag">計測中の拡大鏡の方式を比べる</button>',
    '<button type="button" class="chip small" id="btn-check-mag-copy" hidden>拡大鏡の比べの結果をコピー</button>',
    '<button type="button" class="chip small" id="btn-check-msaa"></button>',
    '<button type="button" class="chip small" id="btn-check-fine"></button>',
    '<button type="button" class="chip small" id="btn-check-settle"></button>',
    '<button type="button" class="chip small" id="btn-check-costsegs"></button>',
    '<button type="button" class="chip small" id="btn-check-magtile"></button>',
    '<button type="button" class="chip small" id="btn-check-magtilek"></button>',
    '<button type="button" class="chip small" id="btn-check-around"></button>',
    '<button type="button" class="chip small" id="btn-check-oplog">ふだんの操作の記録をコピー（拡大鏡・縦横・指を止めた時）</button>',
    '</div>',
    '<p class="sub check-result" id="check-result"></p>',
  ].join('');
  el('info-body').append(box);
  modeApp = app;
  box.querySelector<HTMLElement>('#check-mode')!.textContent = modeText(app);
  const result = box.querySelector<HTMLElement>('#check-result')!;
  box.querySelector('#btn-check-stage')!.addEventListener('click', () => {
    const n = stageEntries().length;
    const text = [`■ 処理の段階の記録（新しい起動 6 回分・全 ${n} 件のうち）`, checkHeader(), stageLogText(6)].join('\n');
    result.textContent = `記録 ${n} 件。新しい起動 6 回分をコピーしました`;
    copyPart(app, 'btn-check-stage', text, '強制終了の記録をコピーしました');
  });
  // D-182（F-3）：MSAA の入り・切りを替えて、アプリを読み込み直す（描画面を作るときにだけ決まるため）
  const msaaBtn = box.querySelector<HTMLButtonElement>('#btn-check-msaa')!;
  msaaBtn.textContent = stage5().noMsaa ? 'MSAA を入れて読み込み直す（いまは切）' : 'MSAA を切って読み込み直す（いまは入）';
  msaaBtn.addEventListener('click', () => {
    if (app.k2Ctl || app.lcCtl || app.allRunning) return;
    setStage5Dev('noMsaa', !stage5().noMsaa);
    stage('msaa', stage5().noMsaa ? 0 : 1);
    location.reload();
  });
  // D-182：円の細かい描き直し（I-114 案 A）と止めた判定（S-1）の入り・切りを、その端末だけで替えて比べる（読み込み直しは要らない）
  const fineBtn = box.querySelector<HTMLButtonElement>('#btn-check-fine')!;
  const settleBtn = box.querySelector<HTMLButtonElement>('#btn-check-settle')!;
  // D-187：I-115・T-1・W-2 の入り・切り（その端末だけ。T-1・W-2 は GPU の予算を取り直すため、表を作り直す）
  const d187 = [
    ['btn-check-costsegs', 'costBySegs', 'I-115 本数の比で見積もる'],
    ['btn-check-magtile', 'magTile', 'T-1 拡大鏡の絵の使い回し'],
    ['btn-check-around', 'aroundImage', 'W-2 まわりの小さな絵'],
  ] as const;
  // D-187（T-1）：拡大鏡の絵を取っておく範囲（拡大鏡の縦横の 2 倍・3 倍）を比べる。その場だけ（開き直すと 2 倍）
  const tileKBtn = box.querySelector<HTMLButtonElement>('#btn-check-magtilek')!;
  const toggleText = (): void => {
    const s5 = stage5();
    for (const [id, key, name] of d187) box.querySelector<HTMLButtonElement>(`#${id}`)!.textContent = s5[key] ? `${name}を切る（いまは入）` : `${name}を入れる（いまは切）`;
    tileKBtn.textContent = `T-1 の絵の範囲を ${drawTune.magTileK === 2 ? 3 : 2} 倍にする（いまは ${drawTune.magTileK} 倍。アプリを開き直すと 2 倍）`;
    fineBtn.textContent = s5.fineCurve ? '円の細かい描き直しを切る（いまは入）' : '円の細かい描き直しを入れる（いまは切）';
    settleBtn.textContent = s5.quickSettle ? '止めた判定 S-1 を切る（いまは入）' : '止めた判定 S-1 を入れる（いまは切）';
  };
  toggleText();
  fineBtn.addEventListener('click', () => {
    setStage5Dev('fineCurve', !stage5().fineCurve);
    stage('fineCurve', stage5().fineCurve ? 1 : 0);
    toggleText();
    box.querySelector<HTMLElement>('#check-mode')!.textContent = modeText(app);
    window.setTimeout(() => app.requestDraw(true), 600);
  });
  for (const [id, key] of d187) {
    box.querySelector<HTMLButtonElement>(`#${id}`)!.addEventListener('click', () => {
      setStage5Dev(key, !stage5()[key]);
      stage(key, stage5()[key] ? 1 : 0);
      toggleText();
      box.querySelector<HTMLElement>('#check-mode')!.textContent = modeText(app);
      // 切り替えの読み直し（0.5 秒ごと）を待ってから、表と取っておいた絵を作り直す（予算を取り直す）
      window.setTimeout(() => { app.renderer.resetExtras(); app.requestDraw(true); }, 600);
    });
  }
  tileKBtn.addEventListener('click', () => {
    drawTune.magTileK = drawTune.magTileK === 2 ? 3 : 2;
    stage('magTileK', drawTune.magTileK);
    toggleText();
    box.querySelector<HTMLElement>('#check-mode')!.textContent = modeText(app);
    // 先に取る量が変わるので、表と取っておいた絵を作り直す
    window.setTimeout(() => { app.renderer.resetExtras(); app.requestDraw(true); }, 100);
  });
  settleBtn.addEventListener('click', () => {
    setStage5Dev('quickSettle', !stage5().quickSettle);
    stage('quickSettle', stage5().quickSettle ? 1 : 0);
    toggleText();
    box.querySelector<HTMLElement>('#check-mode')!.textContent = modeText(app);
  });
  // D-182：ふだんの計測の拡大鏡・画面の縦横・指を離さず止めた時の記録（押したその場でコピー）
  box.querySelector('#btn-check-oplog')!.addEventListener('click', () => {
    copyPart(app, 'btn-check-oplog', [opLogText(app), checkHeader()].join('\n'), 'ふだんの操作の記録をコピーしました');
  });
  box.querySelector('#btn-check-k')!.addEventListener('click', () => {
    // 押したその場で調べてコピーする（iOS は押した直後でないとコピーできない）。図面の表示とは別の場で計算する
    const r = runKCheck();
    result.textContent = r.error
      ? `調べられませんでした：${r.error}`
      : `${r.ok ? 'すべて OK' : '要確認あり'}（${r.cases.map((c) => `${c.name} ${c.ok ? 'OK' : '要確認'}`).join('、')}）`;
    copyPart(app, 'btn-check-k', [kReportText(r), checkHeader()].join('\n'), 'GPU の精度検査の結果をコピーしました');
  });
  // 円の描き方の比べ：いま開いている図面で、普段とは別の描画面を作って比べ、終わったら閉じる。
  // 少しずつ区切って進めるので、そのあいだ「中止」を押せる。裏へ回る・別の図面を開くと止まる。コピーは別のボタンで（iOS は押した直後でないとコピーできない）
  const k2Buttons = (): void => {
    const running = !!app.k2Ctl || !!app.lcCtl || app.allRunning;
    for (const id of ['btn-check-all', 'btn-check-load', 'btn-check-chain']) {
      const b = document.getElementById(id) as HTMLButtonElement | null;
      if (b) b.disabled = running;
    }
    const allCopy = document.getElementById('btn-check-all-copy') as HTMLButtonElement | null;
    if (allCopy) allCopy.hidden = running || !app.allText;
    const lcCopy = document.getElementById('btn-check-load-copy') as HTMLButtonElement | null;
    if (lcCopy) lcCopy.hidden = running || !app.lcText;
    const start = document.getElementById('btn-check-k2') as HTMLButtonElement | null;
    const far = document.getElementById('btn-check-k2-far') as HTMLButtonElement | null;
    if (far) far.disabled = running;
    const a3 = document.getElementById('btn-check-a3') as HTMLButtonElement | null;
    if (a3) a3.disabled = running;
    const a3copy = document.getElementById('btn-check-a3-copy') as HTMLButtonElement | null;
    if (a3copy) a3copy.hidden = running || !a3Text;
    for (const id of ['btn-check-snap', 'btn-check-draw', 'btn-check-speed', 'btn-check-mag']) {
      const b = document.getElementById(id) as HTMLButtonElement | null;
      if (b) b.disabled = running;
    }
    const sc = document.getElementById('btn-check-snap-copy') as HTMLButtonElement | null;
    if (sc) sc.hidden = running || !snapText;
    const dc = document.getElementById('btn-check-draw-copy') as HTMLButtonElement | null;
    if (dc) dc.hidden = running || !drawText;
    const spc = document.getElementById('btn-check-speed-copy') as HTMLButtonElement | null;
    if (spc) spc.hidden = running || !speedText;
    const mgc = document.getElementById('btn-check-mag-copy') as HTMLButtonElement | null;
    if (mgc) mgc.hidden = running || !magText;
    const stop = document.getElementById('btn-check-k2-stop') as HTMLButtonElement | null;
    const copy = document.getElementById('btn-check-k2-copy') as HTMLButtonElement | null;
    if (start) start.disabled = running;
    if (stop) stop.hidden = !running;
    if (copy) copy.hidden = running || !app.k2Text;
    syncCopyLabel('btn-check-all-copy', app.allText);
    syncCopyLabel('btn-check-load-copy', app.lcText);
    syncCopyLabel('btn-check-k2-copy', app.k2Text);
    syncCopyLabel('btn-check-a3-copy', a3Text);
    syncCopyLabel('btn-check-snap-copy', snapText);
    syncCopyLabel('btn-check-draw-copy', drawText);
    syncCopyLabel('btn-check-speed-copy', speedText);
    syncCopyLabel('btn-check-mag-copy', magText);
  };
  let a3Text = '';
  let snapText = '';
  let drawText = '';
  let speedText = '';
  let magText = '';
  const k2Say = (text: string): void => {
    app.checkSayText = text;
    const r = document.getElementById('check-result');
    if (r) r.textContent = text;
  };
  // 図面情報を書き直しても（開き直す検査の途中など）、出していた知らせを残す
  result.textContent = app.checkSayText;
  k2Buttons();
  // ふだんの開き方で比べる：いまの図面を端末から読んで、ふだんの道筋で開き直して比べる（計測の記録があれば、消してよいか聞く）
  const loadStart = (kind: 'one' | 'chain'): void => {
    if (!app.scene) { k2Say('先に図面を開いてください'); return; }
    if (app.k2Ctl || app.lcCtl || app.allRunning) return;
    app.whenDiscardOk(() => {
      k2Say('開き直して比べています…（1〜数分。終わるまで画面に触らずにお待ちください）');
      const p = runLoadCheck(app, kind, (text) => k2Say(`開き直して比べています：${text}`));
      k2Buttons();
      void p.then((r) => {
        app.lcText = [pointsBlock(loadPoints(r)), loadReportText(r, lastLaunchEndedInCheck()), checkHeader()].join('\n');
        k2Say(loadSummary(r));
      }).finally(() => k2Buttons());
    });
  };
  box.querySelector('#btn-check-load')!.addEventListener('click', () => loadStart('one'));
  box.querySelector('#btn-check-chain')!.addEventListener('click', () => loadStart('chain'));
  box.querySelector('#btn-check-load-copy')!.addEventListener('click', () => copyPart(app, 'btn-check-load-copy', app.lcText, '開き方の比べの結果をコピーしました'));
  // まとめて比べる：吸着の索引の比べ → 描き方の比べ → ふだんの開き方で比べる を続けて行い、結果を 1 回でコピーできるようにする
  box.querySelector('#btn-check-all')!.addEventListener('click', () => {
    if (!app.scene) { k2Say('先に図面を開いてください'); return; }
    if (app.k2Ctl || app.lcCtl || app.allRunning) return;
    app.whenDiscardOk(() => {
      app.allRunning = true;
      k2Buttons();
      void runAllChecks(app, k2Say).finally(() => {
        app.allRunning = false;
        k2Buttons();
      });
    });
  });
  box.querySelector('#btn-check-all-copy')!.addEventListener('click', () => copyPart(app, 'btn-check-all-copy', app.allText, 'まとめて比べた結果をコピーしました'));
  const k2Start = (study: boolean): void => {
    const scene = app.scene;
    if (!scene) { k2Say('先に図面を開いてください'); return; }
    if (app.k2Ctl) return;
    const ctl = new K2Control();
    app.k2Ctl = ctl;
    k2Buttons();
    k2Say('比べています…（数秒〜数十秒。終わるまで画面に触らずにお待ちください）');
    void baseScene(app, ctl, k2Say).then((base) => {
    const scene = base.scene;
    const { style, dist } = app.renderer.styleFor(scene);
    return runKDrawCheck({
      scene, style, dist,
      palette: buildPalette(scene.colors, scene.colorGroup, app.hiddenGroups, app.display),
      layers: app.layers.mask(),
      background: BACKGROUND_RGB[app.display.background],
      width: Math.round(app.cssW * app.dpr), height: Math.round(app.cssH * app.dpr), dpr: app.dpr,
      fileBytes: app.info?.fileBytes ?? app.shownSize,
      study,
    }, ctl, (text) => k2Say(`比べています：${text}`)).then((r) => {
      app.k2Text = [...noteLine(base), kDrawReportText(r, lastLaunchEndedInCheck()), checkHeader()].join('\n');
      const worse = r.views.filter((v) => v.pullVsRef > v.nowVsRef).length;
      const tidy = r.released ? '後片付け 済み' : r.glMade === 0 ? '検査用のデータは作っていません' : '後片付け 要確認';
      k2Say(r.error ? `調べられませんでした：${r.error}（${tidy}）`
        : r.method === '今' && !r.study ? `今の描き方にしました：${r.fallback ?? ''}（${tidy}）。「比べた結果をコピー」を押してください`
        : r.stopped ? `止めました：${r.stopped}（${tidy}）`
          : `比べ終わりました（見本に今より遠い所 ${worse} か所・${tidy}）。「比べた結果をコピー」を押してください`);
    });
    }).catch((e: unknown) => k2Say(baseFail(e, ctl))).finally(() => {
      app.k2Ctl = null;
      k2Buttons();
    });
  };
  box.querySelector('#btn-check-k2')!.addEventListener('click', () => k2Start(false));
  // 調べるだけ：1km を超える図面でも順番の表と比べる（決まりは変えない。1km 以内の図面ではふつうの比べと同じ）
  box.querySelector('#btn-check-k2-far')!.addEventListener('click', () => k2Start(true));
  // シェーダの作り置き：図面は使わず、別の描画面でシェーダを作る時間を測る。アプリを開いた直後に押すと「冷えた」時間が測れる
  let shaderText = '';
  box.querySelector('#btn-check-shader')!.addEventListener('click', () => {
    const b = document.getElementById('btn-check-shader') as HTMLButtonElement;
    const copy = document.getElementById('btn-check-shader-copy') as HTMLButtonElement;
    b.disabled = true;
    k2Say('シェーダを作る時間を測っています…');
    void runShaderCheck().then((r) => {
      shaderText = [shaderReportText(r), checkHeader()].join('\n');
      syncCopyLabel('btn-check-shader-copy', shaderText);
      k2Say(r.error ? `調べられませんでした：${r.error}` : `測り終わりました（順番の表 初めて ${r.table.first} ms・もう一度 ${r.table.again} ms）。「シェーダの結果をコピー」を押してください`);
      copy.hidden = false;
    }).finally(() => { b.disabled = false; });
  });
  box.querySelector('#btn-check-shader-copy')!.addEventListener('click', () => copyPart(app, 'btn-check-shader-copy', shaderText, 'シェーダの検査の結果をコピーしました'));
  box.querySelector('#btn-check-k2-stop')!.addEventListener('click', () => {
    app.allStopped = app.allRunning;
    app.k2Ctl?.stop('user');
    app.stopLoadCheck('user');
  });
  // 描き方を速くする試作 A3 の比べ：いま開いている図面で、ふだんとは別の描画面を作って今の描き方と比べ、終わったら閉じる。
  // 円の描き方の比べと同じく「中止」で止められ、裏へ回る・別の図面を開くと止まる（同時には 1 つの検査だけ）
  box.querySelector('#btn-check-a3')!.addEventListener('click', () => {
    const scene = app.scene;
    if (!scene) { k2Say('先に図面を開いてください'); return; }
    if (app.k2Ctl) return;
    const ctl = new K2Control();
    app.k2Ctl = ctl;
    k2Buttons();
    k2Say('A3 を比べています…（数十秒〜数分。終わるまで画面に触らずにお待ちください）');
    void baseScene(app, ctl, k2Say).then((base) => {
    const scene = base.scene;
    const { style, dist } = app.renderer.styleFor(scene);
    return runA3Check({
      scene, style, dist,
      palette: buildPalette(scene.colors, scene.colorGroup, app.hiddenGroups, app.display),
      layers: app.layers.mask(),
      background: BACKGROUND_RGB[app.display.background],
      width: Math.round(app.cssW * app.dpr), height: Math.round(app.cssH * app.dpr), dpr: app.dpr,
      fileBytes: app.info?.fileBytes ?? app.shownSize,
    }, ctl, (text) => k2Say(`A3 を比べています：${text}`)).then((r) => {
      a3Text = [...noteLine(base), a3ReportText(r, lastLaunchEndedInCheck()), checkHeader()].join('\n');
      const diff = r.gestures.reduce((a, g) => a + g.diff, 0) + r.magnifier.diff;
      const tidy = r.released ? '後片付け 済み' : r.glMade === 0 ? '検査用のデータは作っていません' : '後片付け 要確認';
      k2Say(r.error ? `調べられませんでした：${r.error}（${tidy}）`
        : r.stopped ? `止めました：${r.stopped}（${tidy}）`
          : `比べ終わりました（今と違う画素 ${diff}・${tidy}）。「A3 の結果をコピー」を押してください`);
    });
    }).catch((e: unknown) => k2Say(baseFail(e, ctl))).finally(() => {
      app.k2Ctl = null;
      k2Buttons();
    });
  });
  box.querySelector('#btn-check-a3-copy')!.addEventListener('click', () => copyPart(app, 'btn-check-a3-copy', a3Text, 'A3 の比べの結果をコピーしました'));
  // 吸着の索引の比べ（第2段階・3-1・3-2）：検査の中だけで索引を 1 つずつ作って従来の索引と比べ、終わったら捨てる。
  // ふだんの吸着の索引と設定には触らない（切り替えは作る間だけ入れて戻し、どこにも書かない）
  box.querySelector('#btn-check-snap')!.addEventListener('click', () => {
    const scene = app.scene;
    if (!scene) { k2Say('先に図面を開いてください'); return; }
    if (app.k2Ctl) return;
    const ctl = new K2Control();
    app.k2Ctl = ctl;
    k2Buttons();
    k2Say('吸着の索引を比べています…（数十秒〜数分。終わるまで画面に触らずにお待ちください）');
    const key = app.shownKey, sample = app.shownSample;
    void baseScene(app, ctl, k2Say).then((base) => runSnapCheck({
      scene: base.scene, lazyScene: base.shown ?? undefined, fileBytes: app.info?.fileBytes ?? app.shownSize,
      readFile: async () => (sample ? fetchSample() : key ? loadRecent(key) : null),
    }, ctl, (text) => k2Say(`吸着の索引を比べています：${text}`)).then((r) => {
      snapText = [pointsBlock(snapPoints(r)), ...noteLine(base), snapReportText(r, lastLaunchEndedInCheck()), checkHeader()].join('\n');
      const diff = r.indexes.reduce((a, x) => a + x.diff, 0);
      k2Say(r.error ? `調べられませんでした：${r.error}`
        : r.stopped ? `止めました：${r.stopped}（検査の索引は捨てました）`
          : `比べ終わりました（従来の索引と違った答え ${diff}・円の作り直しで違った値 ${r.regen ? r.regen.unstable + r.regen.vsStored + r.regen.viaPoint : '調べず'}）。「吸着の比べの結果をコピー」を押してください`);
    })).catch((e: unknown) => k2Say(baseFail(e, ctl))).finally(() => {
      app.k2Ctl = null;
      k2Buttons();
    });
  });
  box.querySelector('#btn-check-snap-copy')!.addEventListener('click', () => copyPart(app, 'btn-check-snap-copy', snapText, '吸着の索引の比べの結果をコピーしました'));
  // 描き方の使い分け（A3・詰めた写し）と全体表示の作り置き：ふだんとは別の描画面で今の描き方と比べ、終わったら閉じる
  box.querySelector('#btn-check-draw')!.addEventListener('click', () => {
    const scene = app.scene;
    if (!scene) { k2Say('先に図面を開いてください'); return; }
    if (app.k2Ctl) return;
    const ctl = new K2Control();
    app.k2Ctl = ctl;
    k2Buttons();
    k2Say('描き方を比べています…（数十秒〜数分。終わるまで画面に触らずにお待ちください）');
    void baseScene(app, ctl, k2Say).then((base) => {
    const scene = base.scene;
    const { style, dist } = app.renderer.styleFor(scene);
    return runDrawCheck({
      scene, style, dist,
      palette: buildPalette(scene.colors, scene.colorGroup, app.hiddenGroups, app.display),
      layers: app.layers.mask(),
      background: BACKGROUND_RGB[app.display.background],
      width: Math.round(app.cssW * app.dpr), height: Math.round(app.cssH * app.dpr), dpr: app.dpr,
      fileBytes: app.info?.fileBytes ?? app.shownSize,
      // D-139 2：今の分けて作る形（A）と D 方式も比べる
      variants: ['A', 'D'],
    }, ctl, (text) => k2Say(`描き方を比べています：${text}`)).then((r) => {
      drawText = [pointsBlock(drawPoints(r)), ...noteLine(base), drawReportText(r, lastLaunchEndedInCheck()), checkHeader()].join('\n');
      const { diff, stale: reuse, tidy } = drawTotals(r);
      k2Say(r.error ? `調べられませんでした：${r.error}（${tidy}）`
        : r.stopped ? `止めました：${r.stopped}（${tidy}）`
          : `比べ終わりました（今と違う画素 ${diff}・古い絵を使ってしまった所 ${reuse}・${tidy}）。「描き方の比べの結果をコピー」を押してください`);
    });
    }).catch((e: unknown) => k2Say(baseFail(e, ctl))).finally(() => {
      app.k2Ctl = null;
      k2Buttons();
    });
  });
  box.querySelector('#btn-check-draw-copy')!.addEventListener('click', () => copyPart(app, 'btn-check-draw-copy', drawText, '描き方の比べの結果をコピーしました'));
  // D-165：K・M を入れた確認用ビルドで、100MB 級をいまの描き方（K）のまま動かしたときの速さ（比べない・余分なデータを作らない）
  box.querySelector('#btn-check-speed')!.addEventListener('click', () => {
    const scene = app.scene;
    if (!scene) { k2Say('先に図面を開いてください'); return; }
    if (app.k2Ctl) return;
    const ctl = new K2Control();
    app.k2Ctl = ctl;
    k2Buttons();
    k2Say('動かす速さを測っています…（数秒〜1 分。終わるまで画面に触らずにお待ちください）');
    void runSpeedCheck({
      scene, renderer: app.renderer, view: { ...app.view }, dpr: app.dpr, width: app.cssW, height: app.cssH,
      current: () => app.scene === scene,
      // 段階 B-0：ふだんの 1 こま全体・文字の描き直し・重ね描きも測る。拡大鏡はアプリと同じくらいの大きさ・倍率
      appFrame: (v, part) => app.checkFrame(v, part),
      magnifier: { size: Math.round(Math.max(64, Math.min(234, Math.min(app.cssW, app.cssH) * 0.572))), magnify: 3.5 },
    }, ctl, (text) => k2Say(`動かす速さを測っています：${text}`)).then((r) => {
      speedText = [modeText(app), speedReportText(r), checkHeader()].join('\n');
      k2Say(r.error ? `測れませんでした：${r.error}` : r.stopped ? `止めました：${r.stopped}` : '測り終わりました。「速さの結果をコピー」を押してください');
    }).catch((e: unknown) => k2Say(`測れませんでした：${e instanceof Error ? e.message : String(e)}`)).finally(() => {
      app.k2Ctl = null;
      app.requestDraw(true);
      k2Buttons();
    });
  });
  box.querySelector('#btn-check-speed-copy')!.addEventListener('click', () => copyPart(app, 'btn-check-speed-copy', speedText, '速さの結果をコピーしました'));
  // D-177：計測中（拡大鏡）の速さを、拡大鏡の方式（M-1〜M-3）ごとに比べる
  box.querySelector('#btn-check-mag')!.addEventListener('click', () => {
    const scene = app.scene;
    if (!scene) { k2Say('先に図面を開いてください'); return; }
    if (app.k2Ctl) return;
    const ctl = new K2Control();
    app.k2Ctl = ctl;
    k2Buttons();
    k2Say('拡大鏡の方式を比べています…（数分。終わるまで画面に触らずにお待ちください）');
    void runMagCheck({
      scene, renderer: app.renderer, view: { ...app.view }, dpr: app.dpr, width: app.cssW, height: app.cssH,
      current: () => app.scene === scene,
      magnifier: { size: Math.round(Math.max(64, Math.min(234, Math.min(app.cssW, app.cssH) * 0.572))), magnify: 3.5 },
    }, ctl, (text) => k2Say(`拡大鏡の方式を比べています：${text}`)).then((r) => {
      magText = [modeText(app), magReportText(r), checkHeader()].join('\n');
      k2Say(r.error ? `測れませんでした：${r.error}` : r.stopped ? `止めました：${r.stopped}` : '比べ終わりました。「拡大鏡の比べの結果をコピー」を押してください');
    }).catch((e: unknown) => k2Say(`測れませんでした：${e instanceof Error ? e.message : String(e)}`)).finally(() => {
      app.k2Ctl = null;
      app.requestDraw(true);
      k2Buttons();
    });
  });
  box.querySelector('#btn-check-mag-copy')!.addEventListener('click', () => copyPart(app, 'btn-check-mag-copy', magText, '拡大鏡の比べの結果をコピーしました'));
  box.querySelector('#btn-check-k2-copy')!.addEventListener('click', () => copyPart(app, 'btn-check-k2-copy', app.k2Text, '円の描き方の比べの結果をコピーしました'));
}

/**
 * 確かめ用：「ふだんの開き方で比べる」（D-131、段階5-16 の審査で直した形）。端末に取ってある図面を、ふだんと同じ道筋で開き直して、
 * 従来の形（3 つとも切る）と本命（第2段階＋3-1＋3-2）を比べる。どちらの形も、検査が始めたその 1 回の読み込みだけに渡す。
 * - kind 'one'：いまの図面を A → B → B → A の順に 4 回開き直す（順番の偏りを打ち消すため。A はふだんの形、B はその反対）
 *   ふだんの形が従来の形なら 従来 → 本命 → 本命 → 従来、本命（既定 ON）なら 本命 → 従来 → 従来 → 本命
 * - kind 'chain'：最近の一覧の 1 つ前の図面 → いまの図面 を、ふだんの形でない方・ふだんの形の順に続けて開く（続けて開いたときの量）
 * - どれも同じ図面を端末から読むので、保存の状態（仮保存を書くか）がそろう
 * - 本命の形は、検査が始めたその 1 回の読み込みに引数で渡すだけ（どこにも置かない）。ほかの読み込み（別の図面を開く・
 *   前の図面の出し直し・起動時の復元）はいつもふだんの形
 * - 開き直す図面は、読み出したあと実際のバイト数で確かめる。150MB（150×1024×1024 バイト）以上なら開かない（前の図面も）
 * - 中止・裏へ回る・時間切れでは、検査が始めた読み込みをその場で取りやめる。止めたあとは新しい開き直しを始めない。
 *   表示中の図面が本命の形のまま残ったときだけ、画面が前に出ているときに、ふだんの形で 1 回開き直す（後片付け）
 * - 後片付けが済んだと確かめられなければ、成功とは出さない
 */
async function runLoadCheck(app: App, kind: 'one' | 'chain', progress: (text: string) => void): Promise<LoadCheckReport> {
  const t00 = performance.now();
  const run = ++app.lcRuns;
  const rep: LoadCheckReport = {
    run, kind, runs: [], diffs: [],
    after: { override: true, flags: true, devSame: true, sceneNow: true, indexNow: true, reloaded: false, cleanupOk: null }, totalMs: 0,
  };
  const devBefore = stage5DevRaw();
  // ふだんの形（既定と開発用の記録で決まる）。比べる 2 つの形（従来の形・本命）はどちらも、検査が始めたその 1 回の読み込みだけに渡す
  const usual = cpuMode(stage5());
  const usualOn = sameCpuMode(usual, CPU_ON);
  rep.usualOn = usualOn;
  const targetKey = app.shownKey;
  const targetSample = app.shownSample;
  const targetName = app.info?.name ?? '';
  const ctl = new K2Control();
  app.lcCtl = ctl;
  let step = 0;
  class Stopped extends Error {}
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  const tick = async (text: string): Promise<void> => {
    progress(text);
    await sleep(0);
    if (document.visibilityState === 'hidden') app.stopLoadCheck('hidden');
    if (ctl.reason) throw new Stopped();
  };
  const arrBytes = (sc: Scene | null): number => {
    if (!sc) return 0;
    let n = 0;
    for (const v of Object.values(sc)) if (ArrayBuffer.isView(v)) n += v.byteLength;
    for (const v of Object.values(sc.entities ?? {})) if (ArrayBuffer.isView(v)) n += v.byteLength;
    return n;
  };
  // 表示中の図面と吸着の索引が、ふだんの形で開いたものか（どの形で開いたかの記録と、従来の形なら中身でも確かめる）
  const isNow = (): { scene: boolean; index: boolean } => {
    const sc = app.scene;
    const m = app.shownMode;
    const scene = !sc || (!!m && m.lazyCurves === usual.lazyCurves && (usual.lazyCurves || sc.linePos.length / 4 === segsOf(sc).count) && app.shownKUsual);
    const ix = app.snapIndex as unknown as { levelMode?: boolean; curveCount?: number } | null;
    const index = !ix || (!!m && m.snapLevels === usual.snapLevels && m.snapCurves === usual.snapCurves
      && (usual.snapLevels || (!ix.levelMode && !ix.curveCount)));
    return { scene, index };
  };
  // 進めている読み込み（取りやめた読み込みの手じまい・前の図面の出し直し・別に開いた図面）が終わるまで待つ。終われば true
  const idle = async (ms: number): Promise<boolean> => {
    const t = performance.now();
    while (app.active !== null) {
      if (performance.now() - t > ms) return false;
      await sleep(100);
    }
    return true;
  };
  // 自動検査だけが使う止め所（ふだんは何もしない）
  const hook = async (at: string, no: number): Promise<void> => {
    const h = (window as unknown as { __lcHook?: (at: string, no: number) => unknown }).__lcHook;
    if (h) await h(at, no);
  };
  // 後片付けの開き直しを始める前に、別の図面が開かれた（'other'）か、また裏へ回った（'hidden'）ので取りやめた
  class CleanupSkip extends Error { constructor(readonly why: 'other' | 'hidden') { super(why); } }
  // 後片付けの開き直しを決めたときの読み込みの回数（これが変わっていたら、利用者が別の図面を開いた）
  let cleanSeq = -1;
  // 検査が始めた読み込み（終わったあと、その形の読み込みが残っていないかを見る）
  const toks: object[] = [];
  // 1 回開き直す（ふだんの道筋）。開き終わり（文字まで描き終えた）か、開けなかったまで待つ。
  // cleanup は後片付けの開き直し（いつもふだんの形。中止のあとでも行う）
  const openOnce = async (key: string | null, sample: boolean, name: string, on: boolean, target: boolean, cleanup = false): Promise<LoadRun> => {
    const r: LoadRun = {
      no: ++step, on, target, fileMB: 0, ok: false, readMs: 0, totalMs: 0, releaseMs: 0, releasedMB: 0, pendingMs: 0, parseMs: 0,
      indexMs: 0, gpuMs: 0, firstDrawMs: 0, commitMs: 0, stepReadMs: 0, stepBuildMs: 0, stepFitMs: 0, mainFitMs: 0, sinceLaunchS: 0, sceneMB: 0, indexMB: 0, indexTempMB: 0, gpuMB: 0, prevKeptMB: 0, print: null,
    };
    // 止められていたら、それより先（読み出し・開き直し）へは進まない
    // 後片付けの開き直しは、別の図面が開かれていたら（利用者の操作を優先）、また裏へ回っていたら、始めない
    const guard = (): void => {
      if (!cleanup && ctl.reason) throw new Stopped();
      if (cleanup && app.loadSeq !== cleanSeq) throw new CleanupSkip('other');
      if (cleanup && document.visibilityState !== 'visible') throw new CleanupSkip('hidden');
    };
    // 前の読み込みの片付け（文字を待つ 400 ms の「開き終わり」）が済むまで少し待ってから始める
    await sleep(700);
    guard();
    // 後片付けの開き直しは別の名前で記録する（止めたあとに比べの開き直しを始めていないことが、記録から分かるように）
    stage(cleanup ? 'lc-clean' : 'lc-step', r.no, on ? 1 : 0);
    const tr = performance.now();
    const buffer = sample ? await fetchSample() : key ? await loadRecent(key) : null;
    r.readMs = Math.round(performance.now() - tr);
    await hook(cleanup ? 'clean-read' : 'read', r.no);
    // 読み出しているあいだに止められていたら、読んだ図面は開かない
    guard();
    if (!buffer) { r.error = '端末に取ってある図面が見つかりません'; return r; }
    r.fileMB = Math.round(mb(buffer.byteLength) * 10) / 10;
    // 実際のバイト数で確かめる（一覧の記録の大きさだけに頼らない）。150MB 以上は検査では開かない
    if (!cleanup && buffer.byteLength >= K2_MAX_FILE_BYTES) {
      r.error = `大きい図面（${Math.round(mb(buffer.byteLength))} MB）なので開き直しませんでした（150MB 以上の図面では行いません）`;
      return r;
    }
    const prevBytes = arrBytes(app.scene) + (app.snapIndex?.bytes ?? 0);
    const ev: { s: string; t: number; a?: number }[] = [];
    let done: (ok: boolean, why?: string) => void = () => {};
    const finished = new Promise<{ ok: boolean; why?: string }>((res) => { done = (ok, why) => res({ ok, why }); });
    // この回の読み込みの段階だけを見る：別の読み込みに替わった・止められたら失敗。
    // 前の読み込みの「開き終わり」（文字を待つ 400 ms のあと）が遅れて届いても取り違えないよう、この回の解析が終わってからの「開き終わり」だけを見る
    let parsed = false;
    let mySeq = -1;
    setStageListener((s, a) => {
      ev.push({ s, t: performance.now(), a });
      if (!cleanup && ctl.reason) { done(false, 'stopped'); return; }
      if (app.loadSeq !== mySeq) { done(false, 'other'); return; }
      if (s === 'parse-ok') parsed = true;
      if (s === 'shown' && parsed) done(true);
      if (s === 'parse-fail' || s === 'show-fail' || s === 'parse-stop' || s === 'lc-cancel') done(false, s);
    });
    let settled: Promise<void>;
    let tok: object | null = null;
    app.lcLoading = true;
    try {
      // load はまず読み込みの回数を 1 つ進める（それがこの回の番号）
      mySeq = app.loadSeq + 1;
      // 形を渡すのは、ふだんの形と違う回だけ（ふだんの形の回は、ふだんの読み込みそのまま。改善前と同じ扱い）
      const want = on ? CPU_ON : CPU_OFF;
      // M（D-163）：比べる回は K の予定なし（線分 500 万本相当まで）でそろえる（本命も従来の形も同じ量の線を今の描き方で比べるため）。
      // 後片付けの開き直しはふだんの読み込み（K の予定もふだんどおり）
      settled = app.load(buffer, name, !sample, undefined, cleanup || sameCpuMode(usual, want) ? undefined : { ...want }, !cleanup);
      tok = app.lastMe;
    } finally {
      app.lcLoading = false;
    }
    if (!tok) {
      setStageListener(null);
      r.error = '開けなかった（中身を確かめて断られた）';
      return r;
    }
    toks.push(tok);
    if (!cleanup) app.lcTok = tok;
    let timer = 0;
    const limit = new Promise<{ ok: boolean; why?: string }>((res) => { timer = window.setTimeout(() => res({ ok: false, why: '時間切れ' }), app.lcTimeoutMs); });
    const end = await Promise.race([finished, limit]);
    clearTimeout(timer);
    if (end.why === '時間切れ') stage('lc-time', r.no);
    // 時間切れ・止めた・失敗：まだ進めていれば、この回の読み込みを取りやめる（あとから本命の形で表示されないように）
    if (!end.ok) app.cancelLoad(tok);
    if (app.lcTok === tok) app.lcTok = null;
    // 正式保存（一覧の記録）か、取りやめの手じまいが終わるまで待つ（次の開き直しと重ねない）
    await Promise.race([settled, sleep(5000)]);
    setStageListener(null);
    const at = (s: string): number | undefined => (s === 'shown' ? [...ev].reverse() : ev).find((e) => e.s === s)?.t;
    const span = (a: string, b: string | string[]): number => {
      const ta = at(a);
      const tb = (Array.isArray(b) ? b : [b]).map(at).find((x) => x !== undefined);
      return ta !== undefined && tb !== undefined ? Math.round(tb - ta) : 0;
    };
    if (!end.ok) {
      r.error = end.why === '時間切れ' ? '時間切れ（開き直しを取りやめた）' : end.why === 'stopped' ? '止めた（開き直しを取りやめた）'
        : end.why === 'other' ? '別の図面を開いた' : end.why === 'parse-stop' || end.why === 'lc-cancel' ? '打ち切られた' : '開けなかった';
      guard();
      return r;
    }
    r.ok = true;
    const open = at('open') ?? 0;
    r.totalMs = Math.max(0, Math.round((at('shown') ?? open) - open - 400));
    r.releaseMs = span('release', 'release-ok');
    r.releasedMB = Math.round((ev.find((e) => e.s === 'release-ok')?.a ?? 0) * 10) / 10;
    r.prevKeptMB = r.releasedMB > 0 ? 0 : Math.round(mb(prevBytes) * 10) / 10;
    r.pendingMs = span('pending', ['pending-ok', 'pending-fail']);
    r.parseMs = span('parse', 'parse-ok');
    r.indexMs = Math.round(app.lastIndexMs);
    // D-138：解析の中の内訳と、画面側で全体の範囲を求め直した時間、起動からの時間（順番や続けての実行の影響を分けて見るため）
    const st = app.info?.steps;
    r.stepReadMs = Math.round(st?.readMs ?? 0);
    r.stepBuildMs = Math.round(st?.buildMs ?? 0);
    r.stepFitMs = Math.round(st?.fitMs ?? 0);
    r.mainFitMs = Math.round(app.lastFitMs);
    r.sinceLaunchS = Math.round(open / 1000);
    r.gpuMs = span('gpu', 'gpu-ok');
    r.gpuMB = Math.round((ev.find((e) => e.s === 'gpu')?.a ?? 0) * 10) / 10;
    r.firstDrawMs = at('draw1') !== undefined ? Math.round(at('draw1')! - open) : 0;
    r.commitMs = span('commit', ['commit-ok', 'commit-fail']);
    r.sceneMB = Math.round(mb(arrBytes(app.scene)) * 10) / 10;
    r.indexMB = Math.round(mb(app.snapIndex?.bytes ?? 0) * 10) / 10;
    r.indexTempMB = Math.round(mb(app.snapIndex?.buildTempBytes ?? 0) * 10) / 10;
    return r;
  };
  // 開き直した図面の指紋を取る（比べる図面のときだけ）
  let pixels: Uint8Array | null = null;
  const print = async (r: LoadRun): Promise<void> => {
    const scene = app.scene, index = app.snapIndex;
    if (!r.ok || !r.target || !scene || !index) return;
    r.print = await takePrint({
      scene, index,
      entityVisible: (i) => app.entityVisible(i),
      textVisible: (ti) => {
        const t = scene.texts[ti];
        return !!t && app.colorVisible[t.color] === 1 && app.layerMask[t.layer] === 1;
      },
      // 読めなかったとき（描画を取り上げられた・読み出しで GL の誤りが出た）は null（比べずに「未検証」にする）
      drawAndRead: (v) => {
        const gl = (app.renderer as unknown as { gl: WebGL2RenderingContext }).gl;
        if (!gl || gl.isContextLost()) return null;
        for (let i = 0; i < 8 && gl.getError() !== gl.NO_ERROR; i++) { /* 前の誤りを読み捨てる（回数に上限） */ }
        app.renderer.draw(v, app.dpr);
        const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
        if (!pixels || pixels.length !== w * h * 4) pixels = new Uint8Array(w * h * 4);
        gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        const bad = gl.getError() !== gl.NO_ERROR || gl.isContextLost();
        app.renderer.draw(app.view, app.dpr);
        const forced = (window as unknown as { __lcPixelFail?: string }).__lcPixelFail;
        if (bad || (forced && forced === 'all')) return null;
        return { w, h, data: pixels };
      },
      cssW: app.cssW, cssH: app.cssH,
      tick: (text) => tick(`${r.no} 回目（${r.on ? '本命' : '従来の形'}）：${text}`),
    });
    app.requestDraw(true);
  };
  const fileBytes = app.info?.fileBytes ?? app.shownSize;
  stage('lc', run, mb(fileBytes));
  try {
    if (fileBytes >= K2_MAX_FILE_BYTES) {
      rep.stopped = `大きい図面（${Math.round(mb(fileBytes))} MB）なので調べませんでした（150MB 以上の図面では行いません）`;
      return rep;
    }
    if (!targetKey && !targetSample) throw new Error('この図面は端末に取ってないので、開き直せません');
    type Step = { key: string | null; sample: boolean; name: string; on: boolean; target: boolean };
    const T = (on: boolean): Step => ({ key: targetKey, sample: targetSample, name: targetName, on, target: true });
    let plan: Step[];
    // 順番の偏りを打ち消すため A → B → B → A。最後はふだんの形にして、後片付けの開き直しを要らなくする
    if (kind === 'one') {
      plan = usualOn ? [T(true), T(false), T(false), T(true)] : [T(false), T(true), T(true), T(false)];
    } else {
      await app.refreshRecent();
      const prev = app.recent.find((x) => x.key !== targetKey);
      if (!prev) throw new Error('続けて開く比べには、先に別の図面を開いてから、比べたい図面を開いてください（最近の一覧に別の図面がありません）');
      // 前の図面も 150MB 未満のときだけ（一覧の記録で先に断り、開く前にも実際のバイト数で確かめる）
      if (prev.size >= K2_MAX_FILE_BYTES) {
        rep.stopped = `前に開く図面が大きい（${Math.round(mb(prev.size))} MB）ので調べませんでした（150MB 以上の図面では行いません）`;
        return rep;
      }
      const P = (on: boolean): Step => ({ key: prev.key, sample: false, name: prev.name, on, target: false });
      plan = [P(!usualOn), T(!usualOn), P(usualOn), T(usualOn)];
    }
    // K（円を GPU で描く、段階 A-2）が入っていても、比べる間は本命も従来の形も今の描き方にそろえる（本体の形どうしを画素で比べるため）
    if (stage5().kDraw) { app.renderer.kPaused = true; rep.kPaused = true; }
    if (app.kPlanWanted()) rep.noKPlan = true;
    for (const st of plan) {
      await tick(`${step + 1}/${plan.length} 回目を${st.on ? '本命' : '従来の形'}で開き直しています`);
      const r = await openOnce(st.key, st.sample, st.name, st.on, st.target);
      rep.runs.push(r);
      if (!r.ok) throw new Error(`${r.no} 回目を開けませんでした（${r.error}）`);
      await print(r);
    }
    // 従来の形の 1 回目を基準に、ほかの比べる図面の回と比べる
    const tg = rep.runs.filter((x) => x.target && x.print);
    const base = tg.find((x) => !x.on);
    if (base) {
      for (const x of tg) {
        if (x === base) continue;
        rep.diffs.push({ label: `${x.no} 回目（${x.on ? '本命' : '従来の形'}）と ${base.no} 回目（従来の形）`, d: comparePrints(base.print!, x.print!) });
      }
    }
    stage('lc-ok', run);
  } catch (e) {
    if (e instanceof Stopped) {
      rep.stopped = { user: '中止を押した', hidden: 'アプリが裏へ回った', other: '別の図面を開いた', lost: 'GPU の描画を取り上げられた', error: '途中で失敗した' }[ctl.reason ?? 'user'];
    } else {
      rep.error = String((e as Error)?.message ?? e).slice(0, 200);
      ctl.stop('error');
    }
    stage('lc-stop', K2_STOP[ctl.reason ?? 'error'], step);
  } finally {
    // K をそろえていたら元に戻し、表示中の図面をふだんの描き方で送り直す
    if (app.renderer.kPaused) {
      app.renderer.kPaused = false;
      if (app.scene && app.renderer.lineMethod.fallback === 'paused') {
        app.renderer.setScene(app.scene);
        app.requestDraw(true);
      }
    }
    // 後片付け：検査が始めた読み込みが残っていれば取りやめ、進めている読み込みが終わるのを待つ。
    // 表示中の図面がふだんの形でなければ、画面が前に出ているときにふだんの形で 1 回だけ開き直す
    setStageListener(null);
    pixels = null;
    app.cancelLoad(app.lcTok);
    app.lcTok = null;
    const notes: string[] = [];
    let confirmed = await idle(app.lcIdleMs);
    if (!confirmed) notes.push('読み込みが終わるのを待ちきれなかった');
    let now = isNow();
    if (confirmed && (!now.scene || !now.index)) {
      // 利用者の操作を優先する：ここから後に別の図面が開かれたら、後片付けで前の図面を開き直さない。
      // 裏へ回っているあいだは開き直さない（前に戻ってから）。開き直しの前にまた裏へ回ったら、そこでは始めずに、前に戻ってからやり直す（3 回まで）
      const seqAtStop = app.loadSeq;
      let userOpened = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        while (document.visibilityState !== 'visible') await sleep(200);
        if (app.loadSeq !== seqAtStop) userOpened = true;
        confirmed = await idle(app.lcIdleMs);
        if (!confirmed) { notes.push('読み込みが終わるのを待ちきれなかった'); break; }
        if (app.loadSeq !== seqAtStop) userOpened = true;
        now = isNow();
        if (userOpened || (now.scene && now.index)) break;
        const key = app.shownKey, sample = app.shownSample, name = app.info?.name ?? targetName;
        if (!key && !sample) {
          notes.push('表示中の図面が端末に取ってないので、ふだんの形で開き直せなかった');
          break;
        }
        progress('後片付け：ふだんの形で開き直しています');
        cleanSeq = app.loadSeq;
        let again = false;
        try {
          const rr = await openOnce(key, sample, name, false, false, true);
          rep.after.reloaded = rr.ok;
          if (!rr.ok && rr.error === '別の図面を開いた') userOpened = true;
          else if (!rr.ok) notes.push(`ふだんの形で開き直せなかった（${rr.error ?? ''}）`);
        } catch (e) {
          if (e instanceof CleanupSkip && e.why === 'other') userOpened = true;
          else if (e instanceof CleanupSkip) { notes.push('開き直す前にまた裏へ回ったので、そこでは開き直さなかった'); again = true; }
          else notes.push(`ふだんの形で開き直せなかった（${String((e as Error)?.message ?? e).slice(0, 80)}）`);
        }
        setStageListener(null);
        if (again) continue;
        confirmed = await idle(app.lcIdleMs);
        if (!confirmed) notes.push('開き直しが終わるのを待ちきれなかった');
        break;
      }
      if (userOpened) notes.push('後片付けの途中で別の図面が開かれたので、前の図面は開き直さなかった（利用者の操作を優先）');
    }
    const after = isNow();
    const s5 = stage5();
    const override = !toks.includes(app.active as object);
    const flags = sameCpuMode(cpuMode(s5), usual);
    const devSame = stage5DevRaw() === devBefore;
    const ok = override && flags && devSame && after.scene && after.index;
    rep.after = {
      ...rep.after,
      override, flags, devSame,
      sceneNow: after.scene,
      indexNow: after.index,
      cleanupOk: confirmed ? ok : null,
      note: notes.length ? notes.join('・') : undefined,
    };
    stage('lc-free', rep.after.cleanupOk === true ? 1 : rep.after.cleanupOk === false ? 0 : 2);
    app.lcCtl = null;
  }
  rep.totalMs = Math.round(performance.now() - t00);
  return rep;
}

/** 図面に持たない円があるか（本命の形で開いた図面で、円・円弧があるとき） */
const hasLazy = (sc: Scene): boolean => sc.linePos.length / 4 !== segsOf(sc).count;

/** 比べる検査の土台。scene＝従来の形（円の線分を持つ形）の図面、shown＝表示中の図面が持たない円のある形ならそれ（吸着の比べで使う） */
interface BaseScene { scene: Scene; shown: Scene | null; note: string }

/**
 * 比べる検査（円の描き方・A3・描き方・吸着の索引）の土台にする、従来の形の図面。
 * これらの検査は従来の形（円の線分をすべて持つ形）の図面と比べる作りなので、
 * - 表示中の図面に持たない円がなければ、表示中の図面をそのまま使う（従来の形で開いた図面・円の無い図面）
 * - あれば（本命の形で開いた図面）、端末に取ってある同じ図面を、検査の中だけで従来の形でもう一度読む。
 *   ふだんの図面には触らない。検査が終われば捨てる。150MB 以上の図面では行わない
 */
async function baseScene(app: App, ctl: K2Control, say: (t: string) => void): Promise<BaseScene> {
  const sc = app.scene;
  if (!sc) throw new Error('図面が開かれていません');
  if (!hasLazy(sc)) return { scene: sc, shown: null, note: '' };
  const fileBytes = app.info?.fileBytes ?? app.shownSize;
  if (fileBytes >= K2_MAX_FILE_BYTES) throw new Error(`大きい図面（${Math.round(mb(fileBytes))} MB）なので調べませんでした（150MB 以上の図面では行いません）`);
  const key = app.shownKey, sample = app.shownSample;
  say('比べるために、従来の形（円の線分を持つ形）の写しを検査の中だけで読んでいます');
  const buf = sample ? await fetchSample() : key ? await loadRecent(key) : null;
  if (!buf) throw new Error('表示中の図面は本命の形で、端末に取ってないので、比べる土台（従来の形の写し）を読めませんでした');
  if (ctl.reason) throw new Error('止めました');
  const t = performance.now();
  const copy = await parseCopy(buf, false, ctl);
  if (segsOf(copy).count !== segsOf(sc).count || hasLazy(copy)) throw new Error('従来の形の写しの線分の数が、表示中の図面と合いません');
  stage('base-copy', Math.round(performance.now() - t));
  return {
    scene: copy, shown: sc,
    note: `比べる土台：表示中の図面は本命の形（持たない円あり）なので、従来の形の写しを検査の中だけで読んで使った（${Math.round(performance.now() - t)} ms。検査のあと捨てる）`,
  };
}

const noteLine = (b: BaseScene): string[] => (b.note ? [b.note] : []);

/** 土台を用意できなかったときの知らせ */
function baseFail(e: unknown, ctl: K2Control): string {
  // 写しを用意している間に止めた：描画面などはまだ作っていない（写しは捨てた）ので、後片付けは済んでいる
  if (ctl.reason) return `止めました：${STOP_TEXT[ctl.reason]}（後片付け 済み）`;
  return `調べられませんでした：${String((e as Error)?.message ?? e).slice(0, 200)}`;
}

/** ふだんの開き方の比べの結果を、確かめ用の欄に出す短い文にする（未検証・後片付けを確かめられないときは「同じ」と出さない） */
function loadSummary(r: LoadCheckReport): string {
  const vd = loadVerdict(r);
  const c = r.after.cleanupOk;
  const tail = `（後片付け ${c === true ? 'ふだんの形に戻っています' : c === false ? 'ふだんの形に戻っていません（要確認）' : '確かめられませんでした（要確認）'}）`;
  if (r.error) return `調べられませんでした：${r.error}${tail}`;
  if (r.stopped) return `止めました：${r.stopped}${tail}`;
  const head = vd.v === 'same' ? `比べ終わりました（従来の形と同じ：必要な比べをすべて行い、違った所 0）`
    : vd.v === 'diff' ? `比べ終わりました（従来の形と違った所 ${vd.diff}）`
      : vd.v === 'cleanup' ? `比べ終わりました（比べた所は同じですが、後片付けを${c === false ? '終えられなかった' : '確かめられなかった'}ので合格ではありません）`
        : `比べ終わりました（未検証あり ${vd.unverified.length} 項目：合格ではありません）`;
  return `${head}${tail}。「開き方の比べの結果をコピー」を押してください`;
}

/**
 * 確かめ用：「まとめて比べる」。吸着の索引の比べ → 描き方の比べ → ふだんの開き方で比べる を続けて行う。
 * どれかで止めたら（中止・裏へ回る・失敗）、そこまでの結果を残して先へは進まない
 */
async function runAllChecks(app: App, say: (text: string) => void): Promise<void> {
  const t0 = performance.now();
  app.allStopped = false;
  // 結果は 要点 → 開き方 → 吸着 → 描き方 の順に出す（行う順は 吸着 → 描き方 → 開き方。D-142 3）
  const part: { snap?: string; draw?: string; load?: string } = {};
  const pts: { snap?: string[]; draw?: string[]; load?: string[] } = {};
  const finish = (note: string): void => {
    const points = [
      ...(pts.load ?? ['- 開き方：行っていない（前の比べで止まった。未検証）']),
      ...(pts.snap ?? ['- 吸着：行っていない（未検証）']),
      ...(pts.draw ?? ['- 描き方：行っていない（前の比べで止まった。未検証）']),
    ];
    app.allText = [
      `■ まとめて比べる（行った順：吸着の索引 → 描き方 → ふだんの開き方。下の結果は 開き方 → 吸着 → 描き方 の順）${note}・全体 ${Math.round((performance.now() - t0) / 1000)} 秒`,
      pointsBlock(points),
      ...[part.load, part.snap, part.draw].filter((x): x is string => !!x),
      checkHeader(),
    ].join('\n\n');
  };
  // 1. 吸着の索引の比べ
  let scene = app.scene;
  if (!scene) { say('先に図面を開いてください'); return; }
  {
    const ctl = new K2Control();
    app.k2Ctl = ctl;
    say('まとめて比べています（1/3 吸着の索引）…（数分。終わるまで画面に触らずにお待ちください）');
    const key = app.shownKey, sample = app.shownSample;
    try {
      let base: BaseScene;
      try {
        base = await baseScene(app, ctl, (text) => say(`まとめて比べています（1/3 吸着の索引）：${text}`));
      } catch (e) {
        part.snap = `■ 吸着の索引の比べ：${baseFail(e, ctl)}`;
        pts.snap = [`- 吸着：${baseFail(e, ctl)}（未検証）`];
        finish('（1/3 で止まりました）');
        say(`止めました：${baseFail(e, ctl)}（「まとめて比べた結果をコピー」でここまでの結果をコピーできます）`);
        return;
      }
      const r = await runSnapCheck({
        scene: base.scene, lazyScene: base.shown ?? undefined, fileBytes: app.info?.fileBytes ?? app.shownSize,
        readFile: async () => (sample ? fetchSample() : key ? loadRecent(key) : null),
      }, ctl, (text) => say(`まとめて比べています（1/3 吸着の索引）：${text}`));
      part.snap = [...noteLine(base), snapReportText(r, lastLaunchEndedInCheck())].join('\n');
      pts.snap = snapPoints(r);
      if (r.stopped || r.error) { finish('（1/3 で止まりました）'); say(`止めました：${r.stopped ?? r.error}（「まとめて比べた結果をコピー」でここまでの結果をコピーできます）`); return; }
    } finally {
      app.k2Ctl = null;
    }
  }
  // 2. 描き方の比べ
  scene = app.scene;
  if (!scene || app.allStopped) { finish('（1/3 で止まりました）'); say('止めました（「まとめて比べた結果をコピー」でここまでの結果をコピーできます）'); return; }
  {
    const ctl = new K2Control();
    app.k2Ctl = ctl;
    try {
      let base: BaseScene;
      try {
        base = await baseScene(app, ctl, (text) => say(`まとめて比べています（2/3 描き方）：${text}`));
      } catch (e) {
        part.draw = `■ 描き方の比べ：${baseFail(e, ctl)}`;
        pts.draw = [`- 描き方：${baseFail(e, ctl)}（未検証）`];
        finish('（2/3 で止まりました）');
        say(`止めました：${baseFail(e, ctl)}（「まとめて比べた結果をコピー」でここまでの結果をコピーできます）`);
        return;
      }
      scene = base.scene;
      const { style, dist } = app.renderer.styleFor(scene);
      const r = await runDrawCheck({
        scene, style, dist,
        palette: buildPalette(scene.colors, scene.colorGroup, app.hiddenGroups, app.display),
        layers: app.layers.mask(),
        background: BACKGROUND_RGB[app.display.background],
        width: Math.round(app.cssW * app.dpr), height: Math.round(app.cssH * app.dpr), dpr: app.dpr,
        fileBytes: app.info?.fileBytes ?? app.shownSize,
        variants: ['A', 'D'],
      }, ctl, (text) => say(`まとめて比べています（2/3 描き方）：${text}`));
      part.draw = [...noteLine(base), drawReportText(r, lastLaunchEndedInCheck())].join('\n');
      pts.draw = drawPoints(r);
      if (r.stopped || r.error) { finish('（2/3 で止まりました）'); say(`止めました：${r.stopped ?? r.error}（「まとめて比べた結果をコピー」でここまでの結果をコピーできます）`); return; }
    } finally {
      app.k2Ctl = null;
    }
  }
  if (app.allStopped) { finish('（2/3 で止まりました）'); say('止めました（「まとめて比べた結果をコピー」でここまでの結果をコピーできます）'); return; }
  // 3. ふだんの開き方で比べる
  const lr = await runLoadCheck(app, 'one', (text) => say(`まとめて比べています（3/3 ふだんの開き方）：${text}`));
  part.load = loadReportText(lr, lastLaunchEndedInCheck());
  pts.load = loadPoints(lr);
  app.lcText = [pointsBlock(pts.load), part.load, checkHeader()].join('\n');
  finish(lr.stopped || lr.error ? '（3/3 で止まりました）' : '');
  const sum = loadSummary(lr).replace('「開き方の比べの結果をコピー」', '「まとめて比べた結果をコピー」');
  say(`まとめて比べ終わりました。${sum}`);
}

/** 確かめ用のコピーに添える、版と端末の情報（図面の名前は入れない） */
function checkHeader(): string {
  return `版: ${appVersion} ／ ${modeText(modeApp)} ／ 端末: ${navigator.userAgent}`;
}
