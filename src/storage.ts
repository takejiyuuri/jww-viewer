import { DEFAULT_DISPLAY, type DisplaySettings } from './render/theme.ts';
import { DEFAULT_MEASURE_COLOR, MEASURE_COLORS } from './measure/colors.ts';
import { MEASURE_MODES, type MeasureMode } from './measure/measure.ts';

/**
 * 直近に開いた図面を IndexedDB に置いておき、次に開いたときすぐ表示する。
 * あわせて、最近開いた図面をいくつか取っておき、一覧から開き直せるようにする
 */

const DB_NAME = 'jww-viewer';
/**
 * 直近に開いた図面（次に起動したとき出し直す）と、解析を始める前に仮に置いた図面の記録。
 * KEY は 1.4 までの形（中身ごと持つ）。1.4.1 からは REF_KEY に名前と鍵だけを置き、中身は最近の一覧の側の 1 つだけにする
 * （同じ図面を 2 つ持たないので、端末の容量も、保存するときのメモリも半分で済む）
 */
const STORE = 'last';
const KEY = 'file';
/** 直近に開いた図面を、中身を持たずに指す記録（LastRef）。中身は RECENT_DATA の key */
const REF_KEY = 'ref';
/** 解析を始める前に仮に置いた図面の記録（PendingRecord）。中身は RECENT_DATA の key に置き、一覧（RECENT_META）にはまだ出さない */
const PENDING_KEY = 'pending';
/** 最近開いた図面の名前・大きさ・日時（一覧を出すたびに中身まで読まないよう、中身とは分けて置く） */
const RECENT_META = 'recent-meta';
/** 最近開いた図面の中身。recentKey の鍵で RECENT_META と対にする（名前だけを鍵にしていたころのものは名前が鍵） */
const RECENT_DATA = 'recent-data';
/** 最近開いた図面を取っておく数 */
export const RECENT_MAX = 10;

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    // 版 2 で最近開いた図面の置き場を足した（版 1 の直近の図面はそのまま残る）
    const req = indexedDB.open(DB_NAME, 2);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const name of [STORE, RECENT_META, RECENT_DATA]) {
        if (!db.objectStoreNames.contains(name)) db.createObjectStore(name);
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      // 新しい版のページが版を上げようとしたら、待たせないようにすぐ閉じる
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(req.error);
  });
}

export interface StoredFile {
  name: string;
  buffer: ArrayBuffer;
  savedAt: number;
  /** 最近の一覧での鍵（recentKey）。これを入れる前に保存したものには無い */
  key?: string;
}

/** 直近に開いた図面を指す記録（中身は最近の一覧の側にある） */
interface LastRef {
  name: string;
  key: string;
  savedAt: number;
}

/** 解析を始める前に仮に置いた図面。開けたら正式に一覧へ入れ、開けなければ（落ちたときは次の起動で）消す */
interface PendingRecord {
  name: string;
  key: string;
  size: number;
  savedAt: number;
  /** この仮置きの印。あとから同じ図面を仮置きし直したときに、前のものの後始末で消さないように見分ける */
  token: string;
}

function isRef(v: unknown): v is LastRef {
  return !!v && typeof (v as LastRef).name === 'string' && typeof (v as LastRef).key === 'string';
}

function isLegacy(v: unknown): v is StoredFile {
  return !!v && typeof (v as StoredFile).name === 'string' && (v as StoredFile).buffer instanceof ArrayBuffer;
}

/**
 * 次に起動したとき出し直す図面。1.4.1 からの形（指す記録）を先に見て、1.4 までの形（中身ごと）のほうが新しければそちらを使う
 * （1.4 に戻して開いた図面のあとで、また新しい版にしたときなど）
 */
export async function loadLast(): Promise<StoredFile | null> {
  const db = await open();
  try {
    const tx = db.transaction([STORE, RECENT_DATA], 'readonly');
    const store = tx.objectStore(STORE);
    const [ref, file] = await Promise.all([get<unknown>(store, REF_KEY), get<unknown>(store, KEY)]);
    const legacy = isLegacy(file) ? file : null;
    if (isRef(ref) && (!legacy || ref.savedAt >= legacy.savedAt)) {
      const buffer = await get<unknown>(tx.objectStore(RECENT_DATA), ref.key);
      if (buffer instanceof ArrayBuffer) return { name: ref.name, buffer, savedAt: ref.savedAt, key: ref.key };
    }
    return legacy;
  } finally {
    db.close();
  }
}

// ---------- 最近開いた図面 ----------

export interface RecentFile {
  /** 一覧での鍵（recentKey）。開く・外すときはこれで指す */
  key: string;
  name: string;
  /** バイト数 */
  size: number;
  /** 最後に開いた日時（ミリ秒） */
  openedAt: number;
}

/** FNV-1a（32 ビット）。取り違えを見分けるための短い指紋で、暗号には使わない */
export function fnv1a(bytes: Uint8Array): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ bytes[i], 0x01000193);
  return h >>> 0;
}

/**
 * 最近の一覧での鍵。別の現場の同じ名前の図面を黙って入れ替えないよう、名前に大きさと中身の指紋を足す。
 * 同じ図面を開き直したときは同じ鍵になるので、一覧では 1 件のまま先頭に来る
 */
export function recentKey(name: string, buffer: ArrayBuffer): string {
  return `${name}#${buffer.byteLength}-${fnv1a(new Uint8Array(buffer)).toString(16).padStart(8, '0')}`;
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    // 要求の失敗（容量不足など）は取り消しより先に届き、そのときは tx.error がまだ空のことがあるので、要求の側のものを渡す
    tx.onerror = (ev) => reject((ev.target as IDBRequest | null)?.error ?? tx.error);
    tx.onabort = () => reject(tx.error ?? new DOMException('保存を取り消しました', 'AbortError'));
  });
}

/**
 * 書き込みを一つのトランザクションで行い、fn の結果を返す。
 * 途中で失敗したら全体を取り消し、取り消しの元になった理由（容量不足など）を投げる
 */
async function write<T>(stores: string[], fn: (tx: IDBTransaction) => Promise<T>): Promise<T> {
  const db = await open();
  try {
    const tx = db.transaction(stores, 'readwrite');
    const finished = done(tx);
    // 失敗は下で受け取る（受け取るまでのあいだに、受け手のない失敗として報告されないように）
    finished.catch(() => {});
    let result: T;
    try {
      result = await fn(tx);
    } catch (e) {
      try {
        tx.abort();
      } catch {
        // もう取り消されている
      }
      const reason = await finished.then(() => null, (r: unknown) => r);
      throw reason instanceof DOMException && reason.name !== 'AbortError' ? reason : e;
    }
    await finished;
    return result;
  } finally {
    db.close();
  }
}

function get<T>(store: IDBObjectStore, key: IDBValidKey): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const req = store.get(key);
    req.onsuccess = () => resolve(req.result as T | undefined);
    req.onerror = () => reject(req.error);
  });
}

function allMeta(store: IDBObjectStore): Promise<RecentFile[]> {
  return new Promise((resolve, reject) => {
    const req = store.getAll();
    req.onsuccess = () => resolve((req.result as Array<Partial<RecentFile> | null>)
      .filter((r): r is Partial<RecentFile> & { name: string } => !!r && typeof r.name === 'string')
      // 名前だけを鍵にしていたころのものは、名前を鍵とみなす
      .map((r) => ({ ...r, key: typeof r.key === 'string' ? r.key : r.name }) as RecentFile));
    req.onerror = () => reject(req.error);
  });
}

/**
 * 新しい順に並べて、RECENT_MAX を超えた古いものを消す。keep（次に起動したとき出し直す図面の中身）は消さずに 1 件と数え、
 * ほかを新しい順に残りの数だけ残す
 */
function trim(meta: IDBObjectStore, data: IDBObjectStore, list: RecentFile[], keep: string | null): void {
  list.sort((a, b) => b.openedAt - a.openedAt);
  let room = RECENT_MAX - (keep !== null && list.some((r) => r.key === keep) ? 1 : 0);
  for (const old of list) {
    if (old.key === keep) continue;
    if (room > 0) {
      room--;
      continue;
    }
    meta.delete(old.key);
    data.delete(old.key);
  }
}

function isQuota(e: unknown): boolean {
  return e instanceof DOMException && e.name === 'QuotaExceededError';
}

/** 鍵の中身が置いてあるか（中身を読み出さずに数だけ見る） */
function has(store: IDBObjectStore, key: IDBValidKey): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const req = store.count(key);
    req.onsuccess = () => resolve(req.result > 0);
    req.onerror = () => reject(req.error);
  });
}

/** 次に起動したとき出し直す図面の中身の鍵（1.4 までの形なら null） */
async function refKey(lastStore: IDBObjectStore): Promise<string | null> {
  const ref = await get<unknown>(lastStore, REF_KEY);
  return isRef(ref) ? ref.key : null;
}

/**
 * 一覧に入れたあとの後始末。名前だけを鍵にしていたころに取っておいた同じ図面は入れ替え（中身が違えば別の図面として残す）、
 * 一覧の数を RECENT_MAX に収める
 */
async function tidy(tx: IDBTransaction, name: string, size: number, key: string): Promise<void> {
  const meta = tx.objectStore(RECENT_META);
  const data = tx.objectStore(RECENT_DATA);
  let list = await allMeta(meta);
  const legacy = list.find((r) => r.key === name && r.size === size);
  if (legacy) {
    const old = await get<unknown>(data, name);
    if (old instanceof ArrayBuffer && recentKey(name, old) === key) {
      meta.delete(name);
      data.delete(name);
      list = list.filter((r) => r !== legacy);
    }
  }
  trim(meta, data, list, await refKey(tx.objectStore(STORE)));
}

/** 次に起動したとき出し直す図面を key にする（1.4 までの形の、中身ごとの記録は消す） */
function pointLast(lastStore: IDBObjectStore, name: string, key: string, savedAt: number): void {
  lastStore.put({ name, key, savedAt } satisfies LastRef, REF_KEY);
  lastStore.delete(KEY);
}

/** 最近開いた図面として取っておく。last なら、次に起動したとき出し直す図面にもする */
async function putFile(name: string, buffer: ArrayBuffer, key: string, last: boolean): Promise<void> {
  const openedAt = Date.now();
  await write([STORE, RECENT_META, RECENT_DATA], async (tx) => {
    const meta = tx.objectStore(RECENT_META);
    const data = tx.objectStore(RECENT_DATA);
    meta.put({ key, name, size: buffer.byteLength, openedAt } satisfies RecentFile, key);
    data.put(buffer, key);
    if (last) pointLast(tx.objectStore(STORE), name, key, openedAt);
    await tidy(tx, name, buffer.byteLength, key);
  });
}

/** 容量を空けるため、最近の一覧のいちばん古いもの（keep 以外）を外す。外した中身の大きさを返す。外せるものがなければ null */
async function dropOldest(keep: string): Promise<number | null> {
  return write([RECENT_META, RECENT_DATA], async (tx) => {
    const meta = tx.objectStore(RECENT_META);
    const list = (await allMeta(meta)).filter((r) => r.key !== keep).sort((a, b) => a.openedAt - b.openedAt);
    const old = list[0];
    if (!old) return null;
    meta.delete(old.key);
    tx.objectStore(RECENT_DATA).delete(old.key);
    return old.size;
  });
}

/**
 * 開けた図面を取っておく。次に起動したとき出し直す図面にし、最近の一覧の先頭にも入れる（同じ図面なら入れ替える）。
 * 容量が足りないときは、一覧の古いものから外して空け、やり直す。外した数を返す。それでも入らなければ投げる
 */
export async function saveOpened(name: string, buffer: ArrayBuffer, key = recentKey(name, buffer)): Promise<number> {
  // 別の図面（か、外したあとに開き直した同じ図面）を表示したので、表示の状態をまた記録する
  forgottenView = null;
  let freed = 0;
  let dropped = 0;
  for (;;) {
    try {
      await putFile(name, buffer, key, true);
      return dropped;
    } catch (e) {
      // 図面 2 つ分（直近の図面と一覧の中身）を空けても入らないなら、足りないのはほかの理由なので、それ以上は外さない
      if (!isQuota(e) || freed >= 2 * buffer.byteLength) throw e;
      const size = await dropOldest(key);
      if (size === null) throw e;
      freed += size;
      dropped++;
    }
  }
}

// ---------- 仮置き（解析を始める前に端末へ置く） ----------
// 開けた図面を保存するとき、図面の中身を複製して書き込むので、解析したデータが残っている最中だと
// メモリがいちばん高くなる所をさらに押し上げる。そこで、解析を始める前（まだ図面のデータが無いうち）に
// 中身を「仮置き」し、開けたら一覧の記録だけを足して正式な保存にする（中身はもう一度は書かない）。
// 仮置きは一覧にも、次に起動したとき出し直す図面にも出さない。開けなかったら消し、
// 開いている途中でアプリが落ちたら、次に起動したとき消す（cleanup）

/** 仮置きの印を作る */
function newToken(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** 仮置きの中身を消す。一覧に載っている図面や、次に起動したとき出し直す図面の中身は消さない（同じ図面を開き直したとき） */
async function dropPendingData(tx: IDBTransaction, key: string): Promise<void> {
  if (await get(tx.objectStore(RECENT_META), key) !== undefined) return;
  if (await refKey(tx.objectStore(STORE)) === key) return;
  tx.objectStore(RECENT_DATA).delete(key);
}

/** 前の起動で残った仮置きを片付ける（落ちた・閉じたなどで、開けたかどうか決まらないまま終わったもの） */
async function cleanup(): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  await write([STORE, RECENT_META, RECENT_DATA], async (tx) => {
    const lastStore = tx.objectStore(STORE);
    const p = await get<PendingRecord>(lastStore, PENDING_KEY);
    if (!p) return;
    lastStore.delete(PENDING_KEY);
    if (typeof p.key === 'string') await dropPendingData(tx, p.key);
  });
}

/** 起動したときの片付け。仮置きはこれが済んでから行う（このあと置いた仮置きを消してしまわないように） */
const cleaned: Promise<void> = cleanup().catch(() => {});

/**
 * 解析を始める前に、図面の中身を仮置きする。仮置きの印を返す。
 * 同じ図面（同じ鍵）が一覧にもうあれば、中身は書き直さない。
 * 容量が足りないなどで置けなければ投げる（このときは一覧の古いものを外さない。開けるかどうか分からない図面のために消さないように）
 */
export async function stagePending(name: string, buffer: ArrayBuffer, key: string): Promise<string> {
  await cleaned;
  const token = newToken();
  await write([STORE, RECENT_META, RECENT_DATA], async (tx) => {
    const lastStore = tx.objectStore(STORE);
    const data = tx.objectStore(RECENT_DATA);
    // 前の仮置きが残っていたら（開いている途中でほかの図面を開いたなど）、それは片付ける
    const prev = await get<PendingRecord>(lastStore, PENDING_KEY);
    if (prev && typeof prev.key === 'string' && prev.key !== key) await dropPendingData(tx, prev.key);
    const known = await get(tx.objectStore(RECENT_META), key) !== undefined && await has(data, key);
    if (!known) data.put(buffer, key);
    lastStore.put({ name, key, size: buffer.byteLength, savedAt: Date.now(), token } satisfies PendingRecord, PENDING_KEY);
  });
  return token;
}

/**
 * 仮置きした図面が開けたので、正式に保存する（最近の一覧の先頭に入れ、次に起動したとき出し直す図面にする）。
 * 書くのは一覧の記録だけで、中身はもう一度書かない。中身が見つからなければ投げる
 */
export async function commitPending(token: string, name: string, key: string, size: number): Promise<void> {
  forgottenView = null;
  const openedAt = Date.now();
  await write([STORE, RECENT_META, RECENT_DATA], async (tx) => {
    const lastStore = tx.objectStore(STORE);
    if (!await has(tx.objectStore(RECENT_DATA), key)) throw new Error('仮置きした図面が見つかりません');
    tx.objectStore(RECENT_META).put({ key, name, size, openedAt } satisfies RecentFile, key);
    pointLast(lastStore, name, key, openedAt);
    const p = await get<PendingRecord>(lastStore, PENDING_KEY);
    if (p?.token === token) lastStore.delete(PENDING_KEY);
    await tidy(tx, name, size, key);
  });
}

/** 開けなかった図面の仮置きを消す（印が違えば、もうほかの仮置きに替わっているので何もしない） */
export async function discardPending(token: string): Promise<void> {
  await write([STORE, RECENT_META, RECENT_DATA], async (tx) => {
    const lastStore = tx.objectStore(STORE);
    const p = await get<PendingRecord>(lastStore, PENDING_KEY);
    if (!p || p.token !== token) return;
    lastStore.delete(PENDING_KEY);
    await dropPendingData(tx, p.key);
  });
}

/** key の図面が端末に取ってあるか（一覧に載っていて、中身もある）。読み出せなければ false */
export async function isStored(key: string): Promise<boolean> {
  try {
    const db = await open();
    try {
      const tx = db.transaction([RECENT_META, RECENT_DATA], 'readonly');
      return await get(tx.objectStore(RECENT_META), key) !== undefined && await has(tx.objectStore(RECENT_DATA), key);
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

/** 図面を最近開いたものとして取っておく（次に起動したとき出し直す図面は変えない）。同じ図面なら入れ替えて先頭へ */
export async function saveRecent(name: string, buffer: ArrayBuffer): Promise<void> {
  await putFile(name, buffer, recentKey(name, buffer), false);
}

/** 最近開いた図面（新しい順） */
export async function listRecent(): Promise<RecentFile[]> {
  const db = await open();
  try {
    const tx = db.transaction(RECENT_META, 'readonly');
    const list = await allMeta(tx.objectStore(RECENT_META));
    return list.sort((a, b) => b.openedAt - a.openedAt);
  } finally {
    db.close();
  }
}

/** 最近開いた図面の中身（鍵は RecentFile.key）。無ければ null */
export async function loadRecent(key: string): Promise<ArrayBuffer | null> {
  const db = await open();
  try {
    const tx = db.transaction(RECENT_DATA, 'readonly');
    return await new Promise<ArrayBuffer | null>((resolve, reject) => {
      const req = tx.objectStore(RECENT_DATA).get(key);
      req.onsuccess = () => resolve(req.result instanceof ArrayBuffer ? req.result : null);
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

/** 一覧から外した図面を元に戻すための控え */
export interface RemovedRecent {
  meta: RecentFile;
  buffer: ArrayBuffer;
  /** 次に起動したとき出し直す図面でもあったら、その記録（1.4.1 からの指す形か、1.4 までの中身ごとの形） */
  last: LastRef | StoredFile | null;
  /** 消した表示の状態の記録（localStorage の中身そのまま） */
  view: string | null;
}

/**
 * 最近開いた図面の一覧から外し、端末に取っておいた中身も消す。
 * 次に起動したとき出し直す図面も同じ図面なら、それと表示の状態の記録も消す（外した図面が端末に残らないように）。
 * 元に戻すための控えを返す（中身がもう無かったときは null）
 */
export async function removeRecent(key: string): Promise<RemovedRecent | null> {
  const removed = await write([STORE, RECENT_META, RECENT_DATA], async (tx): Promise<RemovedRecent | null> => {
    const metaStore = tx.objectStore(RECENT_META);
    const dataStore = tx.objectStore(RECENT_DATA);
    const lastStore = tx.objectStore(STORE);
    const [meta, buffer, ref, file] = await Promise.all([
      get<Partial<RecentFile>>(metaStore, key), get<unknown>(dataStore, key),
      get<unknown>(lastStore, REF_KEY), get<unknown>(lastStore, KEY),
    ]);
    metaStore.delete(key);
    dataStore.delete(key);
    if (!meta || typeof meta.name !== 'string' || !(buffer instanceof ArrayBuffer)) {
      // 中身が無くても、それを指す記録は残さない
      if (isRef(ref) && ref.key === key) lastStore.delete(REF_KEY);
      return null;
    }
    // 名前だけを鍵にしていたころのものや、鍵を持たない直近の図面は、中身から鍵を作って比べる
    const content = key === meta.name ? recentKey(meta.name, buffer) : key;
    let last: LastRef | StoredFile | null = null;
    if (isRef(ref) && (ref.key === key || ref.key === content)) {
      lastStore.delete(REF_KEY);
      last = ref;
    }
    if (isLegacy(file) && (file.key ?? recentKey(file.name, file.buffer)) === content) {
      lastStore.delete(KEY);
      last ??= file;
    }
    return { meta: { ...meta, key } as RecentFile, buffer, last, view: null };
  });
  if (removed?.last) removed.view = forgetView(removed.meta.name);
  return removed;
}

/** removeRecent で外した図面を元に戻す */
export async function restoreRecent(r: RemovedRecent): Promise<void> {
  await write([STORE, RECENT_META, RECENT_DATA], async (tx) => {
    const meta = tx.objectStore(RECENT_META);
    const data = tx.objectStore(RECENT_DATA);
    const lastStore = tx.objectStore(STORE);
    meta.put(r.meta, r.meta.key);
    data.put(r.buffer, r.meta.key);
    // 次に起動したとき出し直す図面は、外したあとにほかの図面を開いていなければ戻す
    if (r.last && !(await get(lastStore, REF_KEY)) && !(await get(lastStore, KEY))) {
      if (isLegacy(r.last)) lastStore.put(r.last, KEY);
      else lastStore.put(r.last, REF_KEY);
    }
    trim(meta, data, await allMeta(meta), await refKey(lastStore));
  });
  if (!r.last) return;
  if (forgottenView === r.meta.name) forgottenView = null;
  try {
    if (r.view && localStorage.getItem(HIDDEN_KEY) === null) localStorage.setItem(HIDDEN_KEY, r.view);
  } catch {
    // 表示の状態が戻らなくても、図面は戻る
  }
}

// ---------- 表示設定 ----------
// 端末ごとの好みなので localStorage に置く。使えない環境（プライベートブラウズ等）でも
// 画面が壊れないよう、読み書きの失敗は既定値で受け流す。

const DISPLAY_KEY = 'jww-viewer:display';
const HIDDEN_KEY = 'jww-viewer:hidden';

export function loadDisplay(): DisplaySettings {
  try {
    const raw = localStorage.getItem(DISPLAY_KEY);
    if (!raw) return { ...DEFAULT_DISPLAY };
    const v = JSON.parse(raw) as Partial<DisplaySettings>;
    // 1.5.x までの「線の色：単色」（mono）は 1.6.0 でなくした。保存されていても読み捨てて通常のカラーで出し、
    // 次に保存するときは書かない（背景の白黒は今までどおり使う）
    return { background: v.background === 'light' ? 'light' : 'dark' };
  } catch {
    return { ...DEFAULT_DISPLAY };
  }
}

export function saveDisplay(d: DisplaySettings): void {
  try {
    localStorage.setItem(DISPLAY_KEY, JSON.stringify({ background: d.background }));
  } catch {
    // 保存できなくても表示には影響しない
  }
}

// ---------- 選択モードの「図形の情報」を開いておくか（1.6.0、端末ごとの好み） ----------
const ENT_INFO_KEY = 'jww-viewer:ent-info';

/** 図形の情報をたたんでいるか（最初は開く）。読めなければ開く */
export function loadEntInfoFolded(): boolean {
  try {
    return localStorage.getItem(ENT_INFO_KEY) === 'folded';
  } catch {
    return false;
  }
}

export function saveEntInfoFolded(folded: boolean): void {
  try {
    localStorage.setItem(ENT_INFO_KEY, folded ? 'folded' : 'open');
  } catch {
    // 保存できなくても表示には影響しない
  }
}

/** 計測の好み（色・種類・体積の高さ）。端末ごとに次回も使う */
export interface MeasurePrefs {
  color: string;
  mode: MeasureMode;
  /** 体積で面積に掛ける高さ（実寸 mm） */
  height: number;
}

const MEASURE_KEY = 'jww-viewer:measure';
export const DEFAULT_HEIGHT = 1000;

export function loadMeasurePrefs(): MeasurePrefs {
  const prefs: MeasurePrefs = { color: DEFAULT_MEASURE_COLOR, mode: 'length', height: DEFAULT_HEIGHT };
  try {
    const v = JSON.parse(localStorage.getItem(MEASURE_KEY) ?? 'null') as Partial<MeasurePrefs> | null;
    if (!v) return prefs;
    if (MEASURE_COLORS.some((c) => c.id === v.color)) prefs.color = v.color as string;
    if (MEASURE_MODES.includes(v.mode as MeasureMode)) prefs.mode = v.mode as MeasureMode;
    if (typeof v.height === 'number' && Number.isFinite(v.height) && v.height > 0) prefs.height = v.height;
  } catch {
    // 読めなければ既定のまま
  }
  return prefs;
}

export function saveMeasurePrefs(p: MeasurePrefs): void {
  try {
    localStorage.setItem(MEASURE_KEY, JSON.stringify(p));
  } catch {
    // 保存できなくても計測には影響しない
  }
}

/** 図面ごとに覚えておく表示の状態 */
export interface ViewState {
  /** 隠している線色番号 */
  pens: number[];
  /**
   * 隠しているレイヤグループ（0〜15）とレイヤ（0〜255）。
   * null のときは記録がないので、Jw_cad で保存したときの状態から始める。
   */
  groups: number[] | null;
  layers: number[] | null;
  /**
   * 記録したときの、図面に保存されていたレイヤの状態の要約。
   * 図面の側が変わっていたら（同じ名前の別の図面など）、レイヤの記録は当てない
   */
  jw: string | null;
  /** 反転で覚えておいた設定（グループ番号、その中で隠していたレイヤ 0〜15、グループのスイッチが入っていたら 1） */
  stash: Array<[number, number[], number?]> | null;
  /** DXF で選んだ単位（$INSUNITS の番号。null なら図面の指定） */
  dxfUnit?: number | null;
  /** DXF で選んだ縮尺の分母 */
  dxfScale?: number | null;
}

const EMPTY_VIEW: ViewState = { pens: [], groups: null, layers: null, jw: null, stash: null };

function stashList(v: unknown): Array<[number, number[], number?]> | null {
  if (!Array.isArray(v)) return null;
  const out: Array<[number, number[], number?]> = [];
  for (const e of v) {
    if (!Array.isArray(e) || e.length < 2 || e.length > 3) continue;
    const [g, off, on] = e as unknown[];
    const list = intList(off, 16);
    if (!(Number.isInteger(g) && (g as number) >= 0 && (g as number) < 16 && list)) continue;
    out.push(on === 1 ? [g as number, list, 1] : [g as number, list]);
  }
  return out;
}

function intList(v: unknown, max: number): number[] | null {
  if (!Array.isArray(v)) return null;
  return v.filter((p): p is number => Number.isInteger(p) && p >= 0 && p < max);
}

/**
 * 最後に開いた図面の表示状態。
 * 同じ図面を開き直したときだけ戻し、別の図面では最初から（色は全部、レイヤは Jw_cad の状態）。
 * 色だけを覚えていた以前の形式もそのまま読める。
 */
export function loadViewState(name: string): ViewState {
  try {
    const v = JSON.parse(localStorage.getItem(HIDDEN_KEY) ?? 'null') as Record<string, unknown> | null;
    if (!v || v.name !== name) return { ...EMPTY_VIEW };
    return {
      pens: intList(v.pens, 1 << 16) ?? [],
      groups: intList(v.groups, 16),
      layers: intList(v.layers, 256),
      jw: typeof v.jw === 'string' ? v.jw : null,
      stash: stashList(v.stash),
      dxfUnit: Number.isInteger(v.dxfUnit) ? v.dxfUnit as number : null,
      dxfScale: typeof v.dxfScale === 'number' && v.dxfScale > 0 && Number.isFinite(v.dxfScale) ? v.dxfScale : null,
    };
  } catch {
    return { ...EMPTY_VIEW };
  }
}

/**
 * 一覧から外した直近の図面の名前。表示し続けていても、その図面の表示の状態は記録しない
 * （外した図面の名前が端末に残らないように）。ほかの図面を開いて保存したら戻す
 */
let forgottenView: string | null = null;

/** 表示の状態の記録が name の図面のものなら消し、この後も記録しないようにする。消した記録を返す */
function forgetView(name: string): string | null {
  forgottenView = name;
  try {
    const raw = localStorage.getItem(HIDDEN_KEY);
    if (!raw || (JSON.parse(raw) as { name?: unknown } | null)?.name !== name) return null;
    localStorage.removeItem(HIDDEN_KEY);
    return raw;
  } catch {
    return null;
  }
}

export function saveViewState(name: string, state: ViewState): void {
  if (name === forgottenView) return;
  try {
    localStorage.setItem(HIDDEN_KEY, JSON.stringify({ name, ...state }));
  } catch {
    // 保存できなくても表示には影響しない
  }
}

// ---------- レイヤ・表示のパネルの大きさ ----------
// 指で変えた高さを、パネルごとに、縦の画面と横の iPhone で別々に覚える。端末ごとの好みなので localStorage に置く。
// 無ければ既定の大きさで出す（1.3 以前から更新したときも同じ）。読み書きできなくても、パネルは既定の大きさで使える

export type SizedPanel = 'layer' | 'display';

export interface PanelSize {
  /** 縦の画面（iPhone の縦・iPad）での高さ（CSS ピクセル） */
  h?: number;
  /**
   * 横の iPhone で右に寄せたときの高さ（CSS ピクセル）。
   * TestFlight のビルド 16 までは横の幅（w）を覚えていたが、横も高さを変えるようにしたので読まない
   */
  sh?: number;
}

export type PanelSizes = Record<SizedPanel, PanelSize>;

const PANEL_SIZE_KEY = 'jww-viewer:panel-size';

function sizeValue(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 20 && v <= 10000 ? Math.round(v) : undefined;
}

export function loadPanelSizes(): PanelSizes {
  const sizes: PanelSizes = { layer: {}, display: {} };
  try {
    const v = JSON.parse(localStorage.getItem(PANEL_SIZE_KEY) ?? 'null') as Record<string, Record<string, unknown>> | null;
    if (!v || typeof v !== 'object') return sizes;
    for (const id of ['layer', 'display'] as const) {
      const p = v[id];
      if (!p || typeof p !== 'object') continue;
      const h = sizeValue(p.h);
      const sh = sizeValue(p.sh);
      if (h !== undefined) sizes[id].h = h;
      if (sh !== undefined) sizes[id].sh = sh;
    }
  } catch {
    // 読めなければ既定の大きさ
  }
  return sizes;
}

export function savePanelSizes(s: PanelSizes): void {
  try {
    localStorage.setItem(PANEL_SIZE_KEY, JSON.stringify(s));
  } catch {
    // 保存できなくても、開いている間の大きさは変わらない
  }
}

// ---- 測り方の案内 ----
// 図面を開いた直後に「次にすること」を知らせるのは、この端末で最初の 3 回だけ。
const TAP_GUIDE_KEY = 'jww-viewer:tapguide';
const TAP_GUIDE_TIMES = 3;

/** 案内を出してよければ 1 回と数えて true。覚えられない環境では出さない（毎回出し続けないように） */
export function takeTapGuide(): boolean {
  try {
    const shown = Number(localStorage.getItem(TAP_GUIDE_KEY)) || 0;
    if (shown >= TAP_GUIDE_TIMES) return false;
    localStorage.setItem(TAP_GUIDE_KEY, String(shown + 1));
    return true;
  } catch {
    return false;
  }
}
