/**
 * iPhone アプリの記録の置き場：アプリの中のファイル。図面 1 枚につき 2 つ（.a と .b）を交互に書く。
 *
 * なぜ 2 つか：今使っているファイルの部品（@capacitor/filesystem）は、
 *   - 書き込み（writeFile）は同じファイルをその場で書き換える（途中で終わると、途中まで書いたファイルが残る）
 *   - 名前の変更（rename）は、先に行き先のファイルを消してから動かす（そのあいだに終わると、行き先のファイルが無い）
 * ので、「別の名前で書いてから置き換える」では前の記録を失う瞬間がある。
 * 2 つを交互に書けば、いつ終わっても、書いていない側に 1 つ前の記録がそのまま残る。
 *
 * 1 行目に見出し（何回目に書いたか・中身の長さ・確かめの数）、2 行目から中身。どちらが新しいか、途中で切れていないかは見出しで分かる。
 * 文字はすべて ASCII にする（日本語は \uXXXX）。見出しだけを先頭から読んでも、文字の途中で切れて読めなくなることがない
 */
import { fnv1a } from '../storage.ts';
import { digest, emptyDoc, markGone, parseDoc, type DocSummary, type GoneMark, type RecordDoc } from './doc.ts';
import type { Change, LoadResult, RecordStore } from './store.ts';

/** ファイルの読み書き（検査で差し替えられるように分けておく） */
export interface FileOps {
  /** フォルダの中のファイル。フォルダが無ければ空 */
  list(): Promise<Array<{ name: string; size: number }>>;
  /** length を渡したら先頭からその長さだけ */
  read(name: string, length?: number): Promise<string>;
  write(name: string, text: string): Promise<void>;
  /** to がまだ無い所への名前の変更だけに使う */
  rename(from: string, to: string): Promise<void>;
  remove(name: string): Promise<void>;
}

const MAGIC = 'MHREC1 ';
/** 見出しの長さの上限（図面の名前 255 字・鍵 300 字・記録の名前 20 字 × 2 を \uXXXX にしても収まる） */
export const HEAD_MAX = 8192;
const SLOTS = ['a', 'b'] as const;
type Slot = typeof SLOTS[number];

interface Head {
  /** 何回目に書いたか（大きいほうが新しい） */
  seq: number;
  /** 中身の長さと、確かめの数 */
  len: number;
  sum: string;
  /** 一覧に出すもの */
  name: string;
  size: number;
  recent: string | null;
  savedAt: number;
  count: number;
  lastAt: number;
  label: string;
}

const ascii = (s: string): string => s.replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
const sumOf = (s: string): string => fnv1a(new TextEncoder().encode(s)).toString(16).padStart(8, '0');

export function encodeFile(doc: RecordDoc, seq: number): string {
  const body = ascii(JSON.stringify(doc));
  const head: Head = {
    seq, len: body.length, sum: sumOf(body), name: doc.name.slice(0, 255), size: doc.size, recent: doc.recent?.slice(0, 300) ?? null,
    savedAt: doc.savedAt, count: doc.records.length, ...digest(doc.records),
  };
  return `${MAGIC}${ascii(JSON.stringify(head))}\n${body}`;
}

function parseHead(text: string): { head: Head; at: number } | null {
  if (!text.startsWith(MAGIC)) return null;
  const at = text.indexOf('\n');
  if (at < 0) return null;
  try {
    const h = JSON.parse(text.slice(MAGIC.length, at)) as Head;
    return Number.isInteger(h.seq) && Number.isInteger(h.len) && typeof h.sum === 'string' && typeof h.name === 'string' ? { head: h, at: at + 1 } : null;
  } catch {
    return null;
  }
}

type SlotState = { kind: 'none' } | { kind: 'bad' } | { kind: 'newer'; seq: number } | { kind: 'ok'; seq: number; doc: RecordDoc; dropped: number };

export function decodeFile(text: string, id: string): SlotState {
  // 書き方そのものが新しい（見出しの印が違う番号）なら触らない
  if (/^MHREC\d+ /.test(text) && !text.startsWith(MAGIC)) return { kind: 'newer', seq: Infinity };
  const h = parseHead(text);
  if (!h) return { kind: 'bad' };
  const body = text.slice(h.at);
  if (body.length !== h.head.len || sumOf(body) !== h.head.sum) return { kind: 'bad' };
  try {
    const p = parseDoc(JSON.parse(body), id);
    if (p.kind === 'newer') return { kind: 'newer', seq: h.head.seq };
    return p.kind === 'ok' ? { kind: 'ok', seq: h.head.seq, doc: p.doc, dropped: p.dropped } : { kind: 'bad' };
  } catch {
    return { kind: 'bad' };
  }
}

export class FileRecordStore implements RecordStore {
  private readonly ops: FileOps;
  /** 図面ごとの、今の記録が入っている側・回数・消した印（この起動で読むか書くかしたもの） */
  private readonly live = new Map<string, { slot: Slot; seq: number; gone: GoneMark[]; goneEdge: number }>();

  constructor(ops: FileOps) {
    this.ops = ops;
  }

  private file(id: string, slot: Slot): string {
    return `${id}.${slot}.json`;
  }

  async load(id: string): Promise<LoadResult> {
    const names = new Set((await this.ops.list()).map((f) => f.name));
    const states: Record<Slot, SlotState> = { a: { kind: 'none' }, b: { kind: 'none' } };
    const texts: Partial<Record<Slot, string>> = {};
    for (const s of SLOTS) {
      if (!names.has(this.file(id, s))) continue;
      texts[s] = await this.ops.read(this.file(id, s));
      states[s] = decodeFile(texts[s], id);
    }
    if (states.a.kind === 'newer' || states.b.kind === 'newer') return { kind: 'newer' };
    const ok = SLOTS.filter((s) => states[s].kind === 'ok')
      .sort((p, q) => (states[q] as { seq: number }).seq - (states[p] as { seq: number }).seq);
    const bad = SLOTS.filter((s) => states[s].kind === 'bad');
    if (ok.length === 0) {
      if (bad.length === 0) {
        this.live.delete(id);
        return { kind: 'none' };
      }
      // 最初の 1 回目を書いている途中で終わったものか、両方こわれたもの。消さずに別の名前で取っておく
      const stamp = Date.now().toString(36);
      for (const s of bad) await this.ops.rename(this.file(id, s), `broken-${stamp}-${this.file(id, s)}`);
      this.live.delete(id);
      return { kind: 'broken' };
    }
    const best = states[ok[0]] as Extract<SlotState, { kind: 'ok' }>;
    this.live.set(id, { slot: ok[0], seq: best.seq, gone: best.doc.gone, goneEdge: best.doc.goneEdge });
    // 読めない記録が混ざっていたら、このあと書くと無くなるので、元のファイルの写しを取っておく（同じ中身の写しは 1 つだけ）。
    // 取れなければ投げる＝読めなかったものとして扱い、写しが取れるまで書かない
    if (best.dropped > 0) {
      const text = texts[ok[0]]!;
      const copy = `broken-${sumOf(text)}-${this.file(id, ok[0])}`;
      if (!names.has(copy)) {
        await this.ops.write(copy, text);
        if (await this.ops.read(copy) !== text) throw new Error('写しを取れませんでした');
      }
    }
    // 前回、書いている途中で終わっていたら、もう片方も今の中身にそろえておく。
    // とくに「消した」の 1 つ目だけが入って終わったとき、古い側に残っている消した記録が、あとで戻ってくることがないように
    // （そろえられなくても、今の側はそのままなので読み出しは成功。消した記録が残っていれば stale で伝え、呼ぶ側が書き直す）
    const now = new Set(best.doc.records.map((r) => r.uid));
    const old = ok[1] ? states[ok[1]] as Extract<SlotState, { kind: 'ok' }> : null;
    const stale = old ? old.doc.records.filter((r) => !now.has(r.uid)).map((r): GoneMark => [r.uid, r.time]) : [];
    // 2 回目より後なら両方あるはず。片方が無くなっていたら、こわれていたときと同じに扱う（図面ごと消したものなら記録は 0 件）
    const lost = bad.length > 0 || (ok.length === 1 && best.seq > 1 && best.doc.records.length > 0);
    const healed = lost || stale.length > 0 ? await this.put(best.doc).then(() => true, () => false) : true;
    return { kind: 'ok', doc: best.doc, recovered: lost, dropped: best.dropped, ...(healed || stale.length === 0 ? {} : { stale }) };
  }

  async save(doc: RecordDoc, change: Change): Promise<string[]> {
    // この起動でまだ読んでいない図面に前の記録があれば、書かない（読んでいない記録を消してしまうので。呼ぶ側が先に load する）
    if (!this.live.has(doc.id)) {
      const r = await this.load(doc.id);
      if (r.kind === 'newer') throw new Error('newer');
      if (r.kind === 'ok') {
        this.live.delete(doc.id);
        throw new Error('先に読み出してください');
      }
    }
    const now = this.live.get(doc.id);
    const marks = markGone(now?.gone ?? [], now?.goneEdge ?? 0, change.del, change.back, Date.now());
    const gone = new Set(marks.gone.map((m) => m[0]));
    const refused = doc.records.filter((r) => gone.has(r.uid)).map((r) => r.uid);
    const next: RecordDoc = { ...doc, ...marks, records: refused.length > 0 ? doc.records.filter((r) => !gone.has(r.uid)) : doc.records };
    await this.put(next);
    // 消した記録が 1 つ前の側に残らないよう、消したときはもう片方も書く（1 つ目が入ったことを確かめたあとなので、途中で終わってもよい）。
    // 2 つとも書いて読み直しが合うまで戻らない＝片方だけでは「残せた」にならない（D-225 の審査の 2）
    if (change.del.size > 0 || change.drop.size > 0) await this.put(next);
    return refused;
  }

  async marks(id: string): Promise<{ gone: readonly GoneMark[]; goneEdge: number }> {
    if (!this.live.has(id)) await this.load(id);
    const { gone, goneEdge } = this.live.get(id) ?? { gone: [], goneEdge: 0 };
    return { gone, goneEdge };
  }

  /** 今の記録が入っていない側へ書き、読み直して確かめてから、そちらを今の側にする */
  private async put(doc: RecordDoc): Promise<void> {
    const now = this.live.get(doc.id);
    const slot: Slot = now?.slot === 'a' ? 'b' : 'a';
    const seq = (now?.seq ?? 0) + 1;
    const text = encodeFile(doc, seq);
    await this.ops.write(this.file(doc.id, slot), text);
    // 空きが足りないときなどに、失敗と言わずに途中までしか入らないことがないかを確かめる
    if (await this.ops.read(this.file(doc.id, slot)) !== text) throw new Error('書いた中身が違います');
    this.live.set(doc.id, { slot, seq, gone: doc.gone, goneEdge: doc.goneEdge });
  }

  async list(): Promise<DocSummary[]> {
    const best = new Map<string, { seq: number; head: Head }>();
    for (const f of await this.ops.list()) {
      const m = /^([0-9a-f]{64})\.[ab]\.json$/.exec(f.name);
      if (!m) continue;
      const h = parseHead(await this.ops.read(f.name, HEAD_MAX));
      // 途中で切れたものは大きさが合わない（中身まで読まずに見分ける）
      if (!h || f.size !== h.at + h.head.len) continue;
      const b = best.get(m[1]);
      if (!b || h.head.seq > b.seq) best.set(m[1], { seq: h.head.seq, head: h.head });
    }
    return Array.from(best, ([id, { head }]) => ({
      id, name: head.name, size: head.size, recent: head.recent, savedAt: head.savedAt, count: head.count, lastAt: head.lastAt, label: head.label,
    }))
      .filter((d) => d.count > 0)
      .sort((a, b) => b.lastAt - a.lastAt);
  }

  async remove(id: string, extra: ReadonlyMap<string, number> = new Map()): Promise<void> {
    const r = await this.load(id);
    if (r.kind === 'newer') throw new Error('newer');
    // 消した印だけを残した「空」を 2 つとも書く。1 つ目を書いて止まっても新しい側は空なので、消した記録は戻ってこない
    const del = new Map([...extra, ...(r.kind === 'ok' ? r.doc.records.map((x): GoneMark => [x.uid, x.time]) : [])]);
    const now = this.live.get(id);
    const marks = markGone(now?.gone ?? [], now?.goneEdge ?? 0, del, new Set(), Date.now());
    if (r.kind === 'ok' || marks.gone.length > 0) {
      const empty: RecordDoc = { ...emptyDoc(id, '', 0, null), ...marks, savedAt: Date.now() };
      await this.put(empty);
      await this.put(empty);
    }
    // こわれて取っておいたものも、図面ごと消すときはいっしょに消す
    for (const f of await this.ops.list()) if (f.name.startsWith('broken-') && f.name.includes(id)) await this.ops.remove(f.name);
  }
}

/** iPhone アプリのファイル。dir は置くフォルダ（アプリ専用の Library の中。「ファイル」アプリには出ず、端末のバックアップには入る） */
export async function nativeFiles(dir = 'MeasureRecords'): Promise<FileOps> {
  const { Filesystem, Directory, Encoding } = await import('@capacitor/filesystem');
  const at = (name: string) => ({ path: `${dir}/${name}`, directory: Directory.Library });
  let made = false;
  return {
    async list() {
      if (!made) {
        // もうあれば失敗するが、それでよい（本当に作れなかったときは下の readdir が失敗して伝わる）
        await Filesystem.mkdir({ path: dir, directory: Directory.Library, recursive: true }).catch(() => {});
        made = true;
      }
      return (await Filesystem.readdir({ path: dir, directory: Directory.Library })).files.map((f) => ({ name: f.name, size: f.size }));
    },
    async read(name, length) {
      const r = await Filesystem.readFile({ ...at(name), encoding: Encoding.UTF8, ...(length ? { offset: 0, length } : {}) });
      if (typeof r.data !== 'string') throw new Error('文字として読めません');
      return r.data;
    },
    async write(name, text) {
      await Filesystem.writeFile({ ...at(name), data: text, encoding: Encoding.UTF8, recursive: true });
    },
    async rename(from, to) {
      await Filesystem.rename({ from: `${dir}/${from}`, to: `${dir}/${to}`, directory: Directory.Library, toDirectory: Directory.Library });
    },
    async remove(name) {
      await Filesystem.deleteFile(at(name));
    },
  };
}
