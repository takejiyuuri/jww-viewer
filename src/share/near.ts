/**
 * 近くのミテハカールへ直接送る（1.7.0 段階 D、D-255）。ここは画面を持たない部分：
 * iPhone 側の橋渡し（ios/App/App/NearbyPlugin.swift）の呼び方、運ぶ品の作り方、届いた品を段階 B の「開いた包み」にそろえる所。
 *
 * - 段階 B の「渡し方」が 1 つ増えるだけ。届いたものは、ファイルで届いたときと同じ確かめ（openPack・図面の指紋）に渡す
 * - 「図面と記録」は 2 つの品で運ぶ：①元の図面のファイルそのまま ②記録の包み（段階 B の「記録だけ」と同じ ZIP）
 * - 品に付ける覚え書き（note）は、受け取る前の画面に出すためだけのもの。送った人の言い分なので信用せず、
 *   届いたあとに中身から確かめ直す。違っていたら、段階 B の確かめの画面をもう一度出す
 * - Web 版には出さない。切り替え（NEARBY）を false にすると、iPhone・iPad でも段階 A・B だけになる
 */
import { Capacitor, registerPlugin } from '@capacitor/core';
import { isNative } from '../native.ts';
import { MODE_NAME, NAME_MAX, cleanName, type SavedRecord } from '../records/doc.ts';
import { drawingId } from '../records/identity.ts';
import { LIMIT, PackError, cleanText, openPack, safeName, type Pack } from './pack.ts';

/**
 * 切り替え。false にすると「近くのミテハカールへ」「近くから受け取る」が出ず、橋渡しも呼ばない（段階 A・B だけの版になる）。
 * 実機で不合格だったときは、この 1 行を false にして作り直す（D-235 の方針）。
 * 検査で「切」の版を作るときは、ソースを変えずに VITE_NEARBY=off を付けて build する（付けなければ「入」）
 */
// location が無い所（node で動かす検査 tools/verify-near.ts）では import.meta.env が無いので、見ない
export const NEARBY: boolean = typeof location === 'undefined' || import.meta.env.VITE_NEARBY !== 'off';

/** この版に、近くへ送る機能が入っているか（使い方の説明に出すか）。Web 版と、切り替えが「切」の版では false */
export const NEAR_BUILT = NEARBY && isNative;

// ---------- 橋渡し ----------

export interface NearItem {
  kind: string;
  name: string;
  note: string;
  size: number;
}
/** 送りかけ 1 つ */
export interface NearOut {
  tid: string;
  peer: string;
  /** 6 桁を確かめ終わっているか（続きから送れるか） */
  paired: boolean;
  /** 期限まであと何秒 */
  left: number;
  items: NearItem[];
  total: number;
}
/** 受け取りかけ 1 つ */
export interface NearKept {
  tid: string;
  peer: string;
  consented: boolean;
  have: number;
  left: number;
  items: NearItem[];
  total: number;
}
export interface NearStatus {
  available: boolean;
  /** いま送っている転送（無ければ空） */
  active?: string;
  pending?: NearOut[];
  kept?: NearKept[];
  /** 受け取り済みで、まだ取り込んでいないもの */
  arrived?: { tid: string; dir: string }[];
}
export interface NearPeer {
  id: string;
  name: string;
  kind: string;
}

/** 橋渡しからの知らせ。side は送る側（send）・受け取る側（recv）・アプリが前にいるか（app） */
export type NearEvent =
  | { side: 'app'; type: 'rest' | 'back' }
  | { side: 'send'; type: 'peers'; peers: NearPeer[] }
  | { side: 'send'; type: 'denied'; denied: boolean }
  | { side: 'send'; type: 'state'; tid: string; state: string }
  | { side: 'send'; type: 'digits'; tid: string; digits: string; peer: string }
  | { side: 'send'; type: 'path'; tid: string; direct: boolean }
  | { side: 'send'; type: 'progress'; tid: string; sent: number; total: number; rate?: number; left?: number }
  | { side: 'send'; type: 'advice'; tid: string; advice: string }
  | { side: 'send'; type: 'peerPaused' | 'lost' | 'needRestart'; tid: string }
  | { side: 'send'; type: 'done'; tid: string; already: boolean }
  | { side: 'send'; type: 'stopped'; tid: string; why: string; resumable: boolean }
  | { side: 'recv'; type: 'desk'; state: 'open' | 'closed' | 'denied' }
  | { side: 'recv'; type: 'digits'; tid: string; digits: string; peer: string }
  | { side: 'recv'; type: 'offer'; tid: string; peer: string; items: NearItem[]; total: number; free: number }
  | { side: 'recv'; type: 'withdrawn' | 'lost'; tid: string }
  | { side: 'recv'; type: 'receiving'; tid: string; got: number; total: number; direct: boolean }
  | { side: 'recv'; type: 'progress'; tid: string; got: number; total: number }
  | { side: 'recv'; type: 'peerPaused'; tid: string; switching: boolean }
  | { side: 'recv'; type: 'wantsResume'; tid: string; peer: string }
  | { side: 'recv'; type: 'ended'; tid: string; why: string }
  | { side: 'recv'; type: 'arrived'; tid: string; dir: string };

export interface NearBridge {
  status(): Promise<NearStatus>;
  setName(o: { name: string }): Promise<void>;
  recvOpen(): Promise<void>;
  recvClose(): Promise<void>;
  recvDigits(o: { same: boolean }): Promise<void>;
  recvOffer(o: { accept: boolean; skip?: number[] }): Promise<void>;
  recvAllow(o: { tid: string }): Promise<void>;
  recvCancel(o: { tid: string }): Promise<void>;
  recvConsumed(o: { tid: string }): Promise<void>;
  sendBrowse(): Promise<void>;
  sendStopBrowse(): Promise<void>;
  sendPrepare(o: { items: { kind: string; name: string; note: string; path: string }[] }): Promise<NearOut>;
  sendStart(o: { tid: string; peer?: string }): Promise<void>;
  sendRestart(o: { tid: string }): Promise<NearOut>;
  sendDigits(o: { same: boolean }): Promise<void>;
  sendCancel(o: { tid: string }): Promise<void>;
  addListener(name: 'nearby', fn: (e: NearEvent) => void): Promise<unknown> | unknown;
}

/** 端末の中のファイルの読み書き（検査で差し替えられるように、使う分だけ） */
export interface NearFiles {
  /** 前に書いた一時のファイルを片付ける */
  clear(): Promise<void>;
  /** 一時の置き場に書いて、場所を返す。progress は書き終えた割合 */
  write(name: string, data: Blob, progress: (rate: number) => void, cancelled: () => boolean): Promise<string | null>;
  read(uri: string): Promise<ArrayBuffer>;
  size(uri: string): Promise<number>;
}

export interface NearDeps {
  bridge: NearBridge;
  files: NearFiles;
}

const FOLDER = 'NearOut';
const PART = 3 << 20;

function base64(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}

async function nativeNearFiles(): Promise<NearFiles> {
  const { Filesystem, Directory } = await import('@capacitor/filesystem');
  const directory = Directory.Cache;
  return {
    clear: async () => { await Filesystem.rmdir({ path: FOLDER, directory, recursive: true }).catch(() => {}); },
    // 大きい図面を丸ごと文字に直すとメモリが何倍も要るので、少しずつ書く（send.ts と同じ）
    write: async (name, data, progress, cancelled) => {
      const path = `${FOLDER}/${name}`;
      let uri = '';
      for (let i = 0; i === 0 || i < data.size; i += PART) {
        if (cancelled()) return null;
        const part = base64(new Uint8Array(await data.slice(i, i + PART).arrayBuffer()));
        if (i === 0) uri = (await Filesystem.writeFile({ path, data: part, directory, recursive: true })).uri;
        else await Filesystem.appendFile({ path, data: part, directory });
        progress(Math.min(1, (i + PART) / Math.max(1, data.size)));
      }
      return uri;
    },
    read: async (uri) => {
      const res = await fetch(Capacitor.convertFileSrc(uri));
      if (!res.ok) throw new Error('read');
      return res.arrayBuffer();
    },
    size: async (uri) => (await Filesystem.stat({ path: uri })).size,
  };
}

/**
 * 橋渡し。使えない（Web 版・切り替えが「切」）なら null。
 * 開発中（npm run dev と e2e）だけ、検査が用意した代わりの橋渡し（window.__near）を使える。本番の build では消える
 */
export function nearDeps(): Promise<NearDeps | null> {
  deps ??= (async () => {
    if (!NEARBY) return null;
    if (import.meta.env.DEV) {
      const fake = (globalThis as { __near?: NearDeps }).__near;
      if (fake) return fake;
    }
    if (!isNative) return null;
    return { bridge: registerPlugin<NearBridge>('Nearby'), files: await nativeNearFiles() };
  })();
  return deps;
}
/** 橋渡しは 1 つだけ作る（同じ名前で 2 度は登録できない） */
let deps: Promise<NearDeps | null> | null = null;

// ---------- 運ぶ品 ----------

const ID = /^[0-9a-f]{64}$/;
const EXT = /\.(jww|dxf|sfc|p21)$/i;
const MODES = Object.keys(MODE_NAME) as SavedRecord['mode'][];
/** 記録の包みの大きさの上限（中の記録.json は 2MB まで。説明と目録の分を足す） */
const RECORDS_FILE_MAX = LIMIT.records + LIMIT.manifest + 65536;

/** 品に付ける覚え書き。図面：指紋だけ。記録：図面の指紋・名前・大きさと、件数 */
export function drawingNote(id: string): string {
  return JSON.stringify({ v: 1, id });
}
export function recordsNote(d: { id: string; name: string; size: number }, list: readonly { mode: SavedRecord['mode'] }[]): string {
  const modes: Record<string, number> = {};
  for (const m of MODES) {
    const n = list.filter((r) => r.mode === m).length;
    if (n > 0) modes[m] = n;
  }
  return JSON.stringify({ v: 1, id: d.id, name: Array.from(cleanText(d.name)).slice(0, 80).join(''), size: d.size, count: list.length, modes });
}

/** 受け取る前に見せる中身（送った人の言い分。届いたあとに確かめ直す） */
export interface Offer {
  drawing: { index: number; name: string; size: number; id: string } | null;
  records: { index: number; id: string; name: string; size: number; count: number; modes: Partial<Record<SavedRecord['mode'], number>> } | null;
}

const int = (v: unknown, a: number, b: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= a && v <= b;
const plain = (v: unknown, n: number): v is string => typeof v === 'string' && v !== '' && Array.from(v).length <= n && cleanText(v) === v;

function note(text: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(text);
    return v && typeof v === 'object' && (v as { v?: unknown }).v === 1 ? v as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/**
 * 届くものの一覧を読む。決まりに合わなければ null（受け取らない）。
 * 図面は 1 つまで・記録の包みは 1 つまで、大きさは段階 B と同じ上限、2 つあるときは同じ図面のもの
 */
export function readOffer(items: readonly NearItem[]): Offer | null {
  const out: Offer = { drawing: null, records: null };
  if (items.length < 1 || items.length > 2) return null;
  for (const [index, it] of items.entries()) {
    const n = note(it.note);
    if (!n || !ID.test(String(n.id))) return null;
    if (it.kind === 'drawing' && !out.drawing) {
      if (!plain(it.name, 255) || !EXT.test(it.name) || safeName(it.name, 255) !== it.name || !int(it.size, 1, LIMIT.drawing)) return null;
      out.drawing = { index, name: it.name, size: it.size, id: n.id as string };
    } else if (it.kind === 'records' && !out.records) {
      if (!int(it.size, 1, RECORDS_FILE_MAX) || !plain(n.name, 255) || !int(n.size, 1, LIMIT.drawing) || !int(n.count, 1, LIMIT.count)) return null;
      const modes: Partial<Record<SavedRecord['mode'], number>> = {};
      const m = n.modes as Record<string, unknown> | null;
      if (!m || typeof m !== 'object') return null;
      let sum = 0;
      for (const k of MODES) {
        if (m[k] === undefined) continue;
        if (!int(m[k], 1, LIMIT.count)) return null;
        modes[k] = m[k];
        sum += m[k];
      }
      if (sum !== n.count) return null;
      out.records = { index, id: n.id as string, name: n.name, size: n.size, count: n.count, modes };
    } else return null;
  }
  if (out.drawing && out.records && (out.drawing.id !== out.records.id || out.drawing.size !== out.records.size)) return null;
  return out;
}

/** 種類ごとの数（「距離 11・面積 5」） */
export function offerKinds(r: NonNullable<Offer['records']>): string {
  return MODES.filter((m) => r.modes[m]).map((m) => `${MODE_NAME[m]} ${r.modes[m]}`).join('・');
}

// ---------- 届いた品 ----------

interface Row {
  kind: string;
  name: string;
  note: string;
  file: string;
  peer: string;
  skipped?: string;
}

/** 届いた品をそろえたもの。same は、受け取る前に見せた中身と同じか（同じなら、確かめの画面をもう一度は出さない） */
export interface Arrival {
  pack: Pack;
  peer: string;
  same: boolean;
}

/** 届いたものが決まりに合わない。画面には「開けません」と理由（かっこの中）を出す */
const bad = (reason: string): never => { throw new PackError(reason, '届いたものがこわれているか、安全に開けない形のため、開けません'); };

/**
 * 受け取り済みの置き場（dir）の品を、段階 B の「開いた包み」と同じ形にそろえる。
 * 通信の部品は、2 つそろって全体の確かめ（SHA-256）が合ったものだけをここに置く。ここでは中身を段階 B と同じ決まりで確かめ直す：
 * 記録の包みは openPack、図面は取り出すときに指紋を計算し直して、記録の包みの目録（無ければ覚え書き）の指紋と比べる。
 * shown は、受け取る前に見せた中身（アプリを開き直したあとは無い）
 */
export async function readArrival(files: NearFiles, dir: string, shown: Offer | null): Promise<Arrival> {
  const at = dir.endsWith('/') ? dir : `${dir}/`;
  let rows: Row[] = [];
  try {
    rows = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await files.read(`${at}items.json`))) as Row[];
  } catch {
    bad('品の一覧');
  }
  if (!Array.isArray(rows) || rows.some((r) => !r || typeof r.kind !== 'string' || typeof r.name !== 'string' || typeof r.note !== 'string' || !/^[0-9]$/.test(String(r.file)))) bad('品の一覧');
  // 送ってもらわなかった図面（もう持っている）の大きさは、記録の包みの覚え書きの値を借りる（下で目録と比べる）
  const claimed = Number(rows.map((r) => (r.kind === 'records' ? note(r.note)?.size : undefined)).find((v) => typeof v === 'number') ?? 0);
  const sizes = await Promise.all(rows.map((r) => (r.skipped ? Promise.resolve(r.kind === 'drawing' ? claimed : 0) : files.size(`${at}${r.file}`))));
  const offer = readOffer(rows.map((r, i) => ({ kind: r.kind, name: r.name, note: r.note, size: sizes[i] })));
  if (!offer) return bad('品の形');
  const peer = cleanName(cleanText(String(rows[0].peer ?? ''))).slice(0, NAME_MAX);
  const rec = offer.records ? rows[offer.records.index] : null;
  const dr = offer.drawing ? rows[offer.drawing.index] : null;
  if (rec?.skipped) bad('記録が無い');

  let pack: Pack;
  if (rec) {
    const p = await openPack(await files.read(`${at}${rec.file}`));
    if (!p) return bad('記録の包み');
    if (p.kind === 'newer') throw new PackError('newer', '新しい版のミテハカールで作った記録です。アプリを新しくすると受け取れます');
    // 記録の包みに図面は入れない決まり。目録の図面が、覚え書きの図面と違えば受け取らない
    if (p.drawing || p.id !== offer.records!.id) bad('記録の包みの図面');
    pack = p;
  } else {
    const d = offer.drawing!;
    pack = { kind: 'ok', id: d.id, name: d.name, size: d.size, from: { name: peer, id: '' }, drawing: null, records: [], bad: 0, placeable: true };
  }
  if (dr && !dr.skipped) {
    const d = offer.drawing!;
    if (rec && (d.size !== pack.size)) bad('図面の大きさ');
    const uri = `${at}${dr.file}`;
    pack.drawing = async () => {
      const data = await files.read(uri);
      // 名前ではなく、中身の指紋で確かめる（D-255 の 4）
      if (data.byteLength !== d.size || await drawingId(data) !== pack.id) bad('図面の確かめの数');
      return data;
    };
    // 図面だけのとき、名前は届いた品の名前。図面と記録のときは、記録の包みの目録の名前（段階 B と同じ）
    if (!rec) pack.name = d.name;
  }
  const s = shown;
  const same = !!s && pack.bad === 0 && pack.placeable
    && (s.records ? pack.records.length === s.records.count && pack.id === s.records.id && pack.size === s.records.size && cleanText(pack.name).startsWith(s.records.name) : pack.records.length === 0)
    && (s.drawing ? !!dr && pack.id === s.drawing.id : !dr);
  return { pack, peer, same };
}

// ---------- 画面に出す言葉 ----------

export const sizeMB = (b: number): string => (b >= 1048576 ? `${(b / 1048576).toFixed(1)}MB` : `${Math.max(1, Math.round(b / 1024))}KB`);

/** 残りの時間の見込み（「あと約 20 秒」「あと約 3 分」） */
export function leftText(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '';
  if (sec < 50) return `あと約 ${Math.max(5, Math.ceil(sec / 5) * 5)} 秒`;
  return `あと約 ${Math.round(sec / 60) || 1} 分`;
}

/** 期限までの残り（「あと約 23 時間は続きから送れます」）。did は「送れます」「受け取れます」 */
export function keepText(sec: number, did: string): string {
  return `あと約 ${sec >= 5400 ? `${Math.round(sec / 3600)} 時間` : `${Math.max(1, Math.round(sec / 60))} 分`}は続きから${did}`;
}

/** 止まった理由（通信の部品の言葉）を、画面の言葉に直す。専門の言葉は出さない */
export function whyText(why: string, side: 'send' | 'recv'): string {
  const other = side === 'send' ? '相手' : '送った人';
  if (why.includes('数字が合わない')) return '数字が違ったので、やめました';
  if (why.includes('受け取らない')) return `${other}が受け取りませんでした`;
  // 空きが足りないことは、受け取る端末の画面にだけ出す。送った人には「受け取れない」とだけ届く（空きの量から分かったことは端末の外へ出さない）
  if (why.includes('空きが足りない')) return side === 'send' ? '相手の端末で受け取れませんでした。相手の画面を見てください' : 'この端末の空きが足りません';
  if (why.includes('受け取れない')) return side === 'send' ? '相手の端末で受け取れませんでした。相手の画面を見てください' : 'この端末で受け取れませんでした';
  if (why.includes('やめた')) return `${other}がやめました`;
  if (why.includes('答えがなかった')) return side === 'send' ? '相手の返事がありませんでした' : '時間内に返事をしなかったので、やめました';
  if (why.includes('見つからない')) return '相手が見つかりませんでした';
  if (why.includes('期限切れ')) return '時間がたちすぎたので、続きからは送れません';
  if (why.includes('目録ちがい') || why.includes('相手ちがい')) return '前と違う中身だったので、やめました';
  return 'つながりませんでした';
}

/** 受け取る人に見せる、自分の名前（入れていなければ端末の種類） */
export function shownName(name: string): string {
  if (name !== '') return name;
  return /iPad|Macintosh/.test(navigator.userAgent) ? 'iPad' : 'iPhone';
}
