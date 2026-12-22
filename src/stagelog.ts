/**
 * 図面を開く処理の段階の記録（大きい図面 段階 5：アプリが強制終了したとき、どの段階で終わったかを後から見るため）。
 *
 * - 記録するのは「いつ・どの段階か」と、大きさ（MB）・図形の数（千）などの数だけ。図面の名前・中身は記録しない
 * - 段階の境目でだけ書く（解析の途中などでは書かない）。端末の小さな記録（localStorage）に、新しい順に STAGE_LOG_MAX 件まで
 * - iOS アプリでは、同じものをアプリ側のファイルにも写す（WebView の中だけが落ちて localStorage が書き残されなかったときのため）。
 *   写しは前の書き込みが終わってから、最新のものだけを書く（数が多くても溜まらない）
 * - 読むのは「確かめる」画面（図面情報）から。設定や図面の表示には使わない
 */
import { Capacitor } from '@capacitor/core';

const KEY = 'jww-viewer:stage-log';
const FILE = 'jww-stage-log.json';
/** 残す件数（1 回の読み込みで 15 件ほど） */
export const STAGE_LOG_MAX = 160;
/** 続けて来たら上書きする段階（確かめ用の比べの途中） */
const REPLACE_STEPS = new Set(['sc-step', 'dc-step']);

/** 1 件。n は通し番号、l は起動の番号、t は時刻（ミリ秒）、s は段階、a・b は段階ごとの数 */
export interface StageEntry {
  n: number;
  l: number;
  t: number;
  s: string;
  a?: number;
  b?: number;
  /** 1 なら、アプリ側のファイルの写しにだけ残っていたもの */
  f?: number;
}

/** 段階の名前（コピーするときの日本語）。a・b の意味も添える */
export const STAGE_NAMES: Record<string, string> = {
  launch: '起動（a=1：前回は図面を開いている途中で終わっていた）',
  hidden: 'アプリが裏へ',
  visible: 'アプリが前へ',
  pagehide: '画面を閉じる',
  'gl-lost': 'GPU の描画を取り上げられた',
  'gl-restored': 'GPU の描画が戻った',
  'gl-rebuild': 'GPU へ送り直し 始め',
  'gl-rebuild-ok': 'GPU へ送り直し 終わり',
  receive: '渡された図面を受け取り中',
  open: '開く 始め（a=ファイル MB、b=形式 1:JWW 2:DXF 3:SXF 4:ZIP 0:不明）',
  'pick-wait': '図面を読み出している途中に次の図面が選ばれたので、預けた（I-105：最後の選択を優先）',
  'pick-next': '読み出しが終わったので、読み出したものは開かず、預けた図面を開き始めた',
  'restore-later': '前の図面の出し直しは、利用者が選んだ図面の読み出し中なので預けた（開けなかったときだけ出し直す、I-105）',
  'release-skip': '前の図面を手放さない（a=前の MB）',
  'release-ask-ok': '保存していない前の図面を閉じてよいか：開く',
  'release-ask-no': '保存していない前の図面を閉じてよいか：やめる',
  'restore-lost': '前の図面は保存していないので戻せない（最初の画面へ）',
  release: '前の図面を手放す 始め（a=前の MB）',
  'release-ok': '前の図面を手放した（a=解放した配列 MB）',
  pending: '仮保存 始め',
  'pending-ok': '仮保存 終わり',
  'pending-fail': '仮保存 できず（容量不足・時間切れなど）',
  parse: '解析 始め（a=MB）',
  'parse-ok': '解析 終わり（a=図形 千個、b=描画用線分 千本）',
  'parse-fail': '解析 できず',
  'parse-stop': '解析 打ち切り（ほかの図面に替わった）',
  gpu: 'GPU へ送る 始め（a=描画用データ MB）',
  'gpu-ok': 'GPU へ送る 終わり',
  'k-on': '円を GPU で描く（K）を使う（a=曲線 千個、b=GPU の表 MB）',
  'k-skip': '円を GPU で描く（K）を使わない（a=理由 1:円を持つ形 2:持たない円なし 3:原点から1km超 4:表が大きすぎ 5:シェーダ 6:GPUのメモリ 7:そのほか 8:比べる間）',
  'm-plan': 'M：K の予定で読む（量の予算で止める。a=1 なら予定、0 なら予定なし）',
  'm-over': 'M：K が使えず今の描き方では予算を超えるので、線を描かない（a=K を使えなかった理由。k-skip と同じ番号）',
  'm-reload': 'M：K の予定なしで読み直す（a=図面 MB）',
  'm-far': 'M：原点から 1km 超で K を使えないので、裏で K の予定なしに読み直した',
  draw1: '最初の描画 終わり',
  shown: '文字まで描き終えた（開き終わり）',
  'show-fail': '表示の準備で止まった',
  commit: '正式保存 始め',
  'commit-ok': '正式保存 終わり',
  'commit-fail': '正式保存 できず',
  save: '保存（従来の流れ） 始め',
  'save-ok': '保存（従来の流れ） 終わり',
  'save-fail': '保存（従来の流れ） できず',
  restore: '前の図面へ戻す 始め',
  'restore-wait': '前の図面へ戻す：アプリが前に戻るのを待つ',
  'restore-retry': '前の図面へ戻す：読み出せなかったので 1 回だけやり直す',
  'restore-read': '前の図面を端末から読んだ（a=MB）',
  'restore-ok': '前の図面へ戻した',
  'restore-fail': '前の図面へ戻せず（最初の画面へ）',
  'launch-k2': '前回は確かめ用の検査（K・A3・吸着の索引・描き方）の途中で終わっていた（普段の読み込みではない）',
  k2: 'K 検査 始め（a=この起動で何回目、b=ファイル MB）',
  'k2-step': 'K 検査 途中（a=区切りの番号）',
  'k2-ok': 'K 検査 終わり',
  'k2-stop': 'K 検査 中断（a=1:中止 2:裏へ 3:別の図面 4:GPU を取り上げられた 5:失敗、b=区切りの番号）',
  'k2-free': 'K 検査 後片付け（a=1：描画面を閉じた）',
  a3: 'A3 検査 始め（a=この起動で何回目、b=ファイル MB）',
  'a3-step': 'A3 検査 途中（a=区切りの番号）',
  'a3-ok': 'A3 検査 終わり',
  'a3-stop': 'A3 検査 中断（a=1:中止 2:裏へ 3:別の図面 4:GPU を取り上げられた 5:失敗、b=区切りの番号）',
  'a3-free': 'A3 検査 後片付け（a=1：描画面を閉じた）',
  'open-prev': '直前の図面（a=直前に開いていた図面 MB、b=それを開き終えてからの秒数）',
  storage: '保存の使用量と上限の目安（a=使用 MB、b=上限 MB。WebKit が教える値で、端末の空きそのものではない）',
  held: '開き終えたときに持っているデータ（a=図面のデータ MB、b=吸着の索引 MB。数えた量で、端末の実測ではない）',
  mode: '開いた形（a=1:本命 0:従来の形 2:それ以外の組み合わせ、b=線分を持たない円の数）',
  sc: '吸着の索引の比べ 始め（a=この起動で何回目、b=ファイル MB）',
  'sc-step': '吸着の索引の比べ 途中（a=区切りの番号）',
  'sc-ok': '吸着の索引の比べ 終わり',
  'sc-stop': '吸着の索引の比べ 中断（a=1:中止 2:裏へ 3:別の図面 5:失敗、b=区切りの番号）',
  'sc-free': '吸着の索引の比べ 後片付け（a=1：切り替えは元のまま）',
  'base-copy': '比べる検査の土台に、従来の形の写しを検査の中だけで読んだ（a=ms。表示中の図面が本命の形のとき）',
  dc: '描き方の使い分けと作り置きの比べ 始め（a=この起動で何回目、b=ファイル MB）',
  'dc-step': '描き方の比べ 途中（a=区切りの番号）',
  'dc-ok': '描き方の比べ 終わり',
  'dc-stop': '描き方の比べ 中断（a=1:中止 2:裏へ 3:別の図面 4:GPU を取り上げられた 5:失敗、b=区切りの番号）',
  'dc-free': '描き方の比べ 後片付け（a=1：描画面を閉じた）',
  lc: 'ふだんの開き方で比べる 始め（a=この起動で何回目、b=ファイル MB）。このあとの「開く」〜「開き終わり」は検査が開き直したもの',
  'lc-step': 'ふだんの開き方で比べる 途中（a=何回目の開き直し、b=1:本命 0:従来の形）',
  'lc-ok': 'ふだんの開き方で比べる 終わり',
  'lc-stop': 'ふだんの開き方で比べる 中断（a=1:中止 2:裏へ 3:別の図面 5:失敗、b=何回目の開き直し）',
  'lc-free': 'ふだんの開き方で比べる 後片付け（a=1：ふだんの形に戻ったと確かめた 0：戻っていない 2：確かめられなかった）',
  'lc-cancel': 'ふだんの開き方で比べる 開き直しを取りやめた',
  'lc-clean': 'ふだんの開き方で比べる 後片付けでふだんの形に開き直す',
  'lc-time': 'ふだんの開き方で比べる 時間切れ（a=何回目の開き直し）',
};

/** 段階を記録するたびに呼ぶ（確かめ用の「ふだんの開き方で比べる」が段階ごとの時間を取るためだけ。記録の中身は変えない） */
let listener: ((s: string, a?: number, b?: number) => void) | null = null;
export function setStageListener(f: ((s: string, a?: number, b?: number) => void) | null): void {
  listener = f;
}

let entries: StageEntry[] | null = null;
/** 前回の起動は K の検査の途中で終わったか（起動したときに決める） */
let endedInCheck = false;
export function lastLaunchEndedInCheck(): boolean {
  return endedInCheck;
}
let launchNo = 0;
let seq = 0;
let fileBusy = false;
let fileDirty = false;
const native = Capacitor.isNativePlatform();
/** 起動して前回の写しを読み終えるまでは、写しを書かない（前回の分を上書きして消さないように） */
let fileReady = !native;

function load(): StageEntry[] {
  if (entries) return entries;
  entries = [];
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '[]') as unknown;
    if (Array.isArray(v)) entries = v.filter((e): e is StageEntry => !!e && typeof e === 'object' && typeof (e as StageEntry).s === 'string');
  } catch {
    // 読めなければ空から
  }
  const last = entries[entries.length - 1];
  seq = last ? last.n : 0;
  launchNo = last ? last.l : 0;
  return entries;
}

/** 段階を 1 件記録する。記録できなくても、図面を開くことには影響させない */
export function stage(s: string, a?: number, b?: number): void {
  if (listener) {
    try { listener(s, a, b); } catch { /* 検査の側で失敗しても記録は続ける */ }
  }
  try {
    const list = load();
    const e: StageEntry = { n: ++seq, l: launchNo, t: Date.now(), s };
    if (a !== undefined && Number.isFinite(a)) e.a = Math.round(a * 10) / 10;
    if (b !== undefined && Number.isFinite(b)) e.b = Math.round(b * 10) / 10;
    // 確かめ用の比べの「途中」は何百回も来るので、続けて来たら最後の 1 件だけ残す（ほかの記録を押し出さない）
    const prev = list[list.length - 1];
    if (REPLACE_STEPS.has(s) && prev && prev.s === s && prev.l === launchNo) list.pop();
    list.push(e);
    if (list.length > STAGE_LOG_MAX) list.splice(0, list.length - STAGE_LOG_MAX);
    const text = JSON.stringify(list);
    try {
      localStorage.setItem(KEY, text);
    } catch {
      // 容量がいっぱいなら古い半分を捨てて書き直す
      list.splice(0, list.length >> 1);
      try { localStorage.setItem(KEY, JSON.stringify(list)); } catch { /* 書けなくても続ける */ }
    }
    if (native) writeFile();
  } catch {
    // 記録できなくても続ける
  }
}

/** 起動したとき（記録の区切り）。interrupted は、前回は図面を開いている途中で終わっていたか */
export function stageLaunch(interrupted: boolean): void {
  const list = load();
  // 前回の最後の記録が K の検査の途中（後片付けの前）なら、検査中に終わった（普段の読み込みの強制終了と分ける）
  // （裏へ回った・GPU を取り上げられたなどの記録は飛ばして見る）
  let q = list.length - 1;
  while (q >= 0 && ['hidden', 'visible', 'pagehide', 'gl-lost', 'gl-restored'].includes(list[q].s)) q--;
  const last = q >= 0 ? list[q] : undefined;
  // ふだんの開き方で比べる検査は、途中で図面をふだんの道筋で開き直すので、最後の記録は「開く」などになる。
  // この起動の記録で、比べる検査の始め・途中のあとに終わり・中断・後片付けがなければ、検査の途中で終わった
  let lcOpen = false;
  for (let k = list.length - 1; k >= 0 && list[k].l === launchNo; k--) {
    const s = list[k].s;
    if (s === 'lc-ok' || s === 'lc-stop' || s === 'lc-free') break;
    if (s === 'lc' || s === 'lc-step' || s === 'lc-clean') { lcOpen = true; break; }
  }
  endedInCheck = lcOpen || !!last && ['k2', 'k2-step', 'k2-ok', 'k2-stop', 'a3', 'a3-step', 'a3-ok', 'a3-stop', 'sc', 'sc-step', 'sc-ok', 'sc-stop', 'dc', 'dc-step', 'dc-ok', 'dc-stop'].includes(last.s);
  launchNo++;
  stage('launch', interrupted ? 1 : 0);
  if (endedInCheck) stage('launch-k2');
  // 前回の写し（アプリ側のファイル）にしか無い記録を引き継ぐ（WebView の中だけが落ちて書き残せなかったとき）
  if (native) void mergeFile();
}

/** バイト数を MB に */
export function mb(bytes: number): number {
  return bytes / (1024 * 1024);
}

function writeFile(): void {
  if (fileBusy || !fileReady) {
    fileDirty = true;
    return;
  }
  fileBusy = true;
  fileDirty = false;
  const text = JSON.stringify(entries ?? []);
  void import('@capacitor/filesystem')
    .then(({ Filesystem, Directory, Encoding }) => Filesystem.writeFile({ path: FILE, data: text, directory: Directory.Data, encoding: Encoding.UTF8 }))
    .catch(() => {})
    .finally(() => {
      fileBusy = false;
      if (fileDirty) writeFile();
    });
}

async function readFile(): Promise<StageEntry[]> {
  try {
    const { Filesystem, Directory, Encoding } = await import('@capacitor/filesystem');
    const { data } = await Filesystem.readFile({ path: FILE, directory: Directory.Data, encoding: Encoding.UTF8 });
    const v = JSON.parse(typeof data === 'string' ? data : '[]') as unknown;
    return Array.isArray(v) ? v as StageEntry[] : [];
  } catch {
    return [];
  }
}

/**
 * アプリ側のファイルにしか残っていない記録（localStorage に書き残せずに終わった分）を足す。
 * 起動の記録より前の時刻のものだけを、時刻の順に差し込む
 */
async function mergeFile(): Promise<void> {
  const list = load();
  const fromFile = await readFile();
  const launch = list.find((e) => e.s === 'launch' && e.l === launchNo);
  const have = new Set(list.map((e) => `${e.t}:${e.s}`));
  const missing = !launch ? [] : fromFile
    .filter((e) => e && typeof e.s === 'string' && typeof e.t === 'number' && e.t < launch.t && !have.has(`${e.t}:${e.s}`))
    .map((e) => ({ ...e, f: 1 }));
  if (missing.length > 0) {
    list.push(...missing);
    list.sort((x, y) => x.t - y.t || x.n - y.n);
    if (list.length > STAGE_LOG_MAX) list.splice(0, list.length - STAGE_LOG_MAX);
    try { localStorage.setItem(KEY, JSON.stringify(list)); } catch { /* 書けなくても続ける */ }
  }
  fileReady = true;
  writeFile();
}

/** いまの記録（古い順） */
export function stageEntries(): readonly StageEntry[] {
  return load();
}

/** 記録を消す */
export function clearStageLog(): void {
  entries = [];
  try { localStorage.removeItem(KEY); } catch { /* 消せなくても続ける */ }
  if (native) writeFile();
}

function pad(n: number, w = 2): string {
  return String(n).padStart(w, '0');
}

/** 時刻を「12-06 23:10:05.123」（端末の時計）に */
export function stamp(t: number): string {
  const d = new Date(t);
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

/** コピーする文（新しい起動から limit 回分）。前の段階からの秒数を添える */
export function stageLogText(launches = 6): string {
  const list = load();
  const lastLaunch = list.length ? list[list.length - 1].l : 0;
  const from = lastLaunch - launches + 1;
  const lines: string[] = [];
  let prev = 0;
  let curLaunch = -1;
  for (const e of list) {
    if (e.l < from) continue;
    if (e.l !== curLaunch) {
      curLaunch = e.l;
      lines.push(`--- 起動 ${e.l}`);
      prev = e.t;
    }
    const dt = ((e.t - prev) / 1000).toFixed(1);
    prev = e.t;
    const nums = [e.a !== undefined ? `a=${e.a}` : '', e.b !== undefined ? `b=${e.b}` : ''].filter(Boolean).join(' ');
    const name = STAGE_NAMES[e.s]?.replace(/（[^）]*=[^）]*）$/, '') ?? e.s;
    const tail = e.f ? ' [ファイルの写しから]' : '';
    lines.push(`${stamp(e.t)} +${dt}s ${e.s} ${name}${nums ? ` ${nums}` : ''}${tail}`);
  }
  return lines.join('\n');
}
