/**
 * Web 版の記録の置き場：「最近開いた図面」とは別のデータベース（IndexedDB）。
 *
 * - 図面 1 枚につき見出し 1 つと、記録 1 件ずつ。書くのは変わった記録だけなので、
 *   同じ図面を 2 つの窓（タブ）で開いて記録しても、あとから書いたほうが前のほうを消さない
 * - 1 回の保存は 1 つのまとまり（トランザクション）：全部入るか、何も変わらないか
 * - 別のデータベースにするのは、今のデータベース（jww-viewer）の版を上げると、古い版の Web 版が開けなくなるため
 */
import { DOC_VERSION, digest, emptyDoc, markGone, parseDoc, type DocSummary, type GoneMark, type RecordDoc, type SavedRecord } from './doc.ts';
import type { Change, LoadResult, RecordStore } from './store.ts';

const DOCS = 'docs';
const RECORDS = 'records';

/** 見出し。一覧に出す日時と名前は、保存のたびに、残っている記録の全部から作り直す */
type Head = Omit<RecordDoc, 'records'> & { lastAt: number; label: string };
interface Row {
  doc: string;
  uid: string;
  record: SavedRecord;
}

function open(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const q = indexedDB.open(name, 1);
    q.onupgradeneeded = () => {
      q.result.createObjectStore(DOCS, { keyPath: 'id' });
      q.result.createObjectStore(RECORDS, { keyPath: ['doc', 'uid'] });
    };
    q.onsuccess = () => {
      q.result.onversionchange = () => q.result.close();
      resolve(q.result);
    };
    q.onerror = () => reject(q.error);
    q.onblocked = () => reject(new Error('ほかの窓が使っているため開けません'));
  });
}

const ask = <T>(q: IDBRequest<T>): Promise<T> => new Promise((resolve, reject) => {
  q.onsuccess = () => resolve(q.result);
  q.onerror = () => reject(q.error);
});

/** 図面 1 枚の記録の範囲（uid は文字なので、空の文字から配列の前まで） */
const rangeOf = (id: string): IDBKeyRange => IDBKeyRange.bound([id, ''], [id, []]);

async function run<T>(name: string, mode: IDBTransactionMode, fn: (docs: IDBObjectStore, records: IDBObjectStore) => Promise<T>): Promise<T> {
  const db = await open(name);
  try {
    // strict：端末に書き終えてから「済んだ」と返してもらう（対応していないブラウザでは無視される）
    const tx = db.transaction([DOCS, RECORDS], mode, mode === 'readwrite' ? { durability: 'strict' } : undefined);
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new DOMException('保存を取り消しました', 'AbortError'));
    });
    done.catch(() => {});
    let r: T;
    try {
      r = await fn(tx.objectStore(DOCS), tx.objectStore(RECORDS));
    } catch (e) {
      try { tx.abort(); } catch { /* もう取り消されている */ }
      throw e;
    }
    await done;
    return r;
  } finally {
    db.close();
  }
}

export class WebRecordStore implements RecordStore {
  private readonly db: string;
  private asked = false;

  /** db はデータベースの名前（「受け取った記録」は別のデータベースに置く） */
  constructor(db = 'jww-records') {
    this.db = db;
  }

  async load(id: string): Promise<LoadResult> {
    const [head, rows] = await run(this.db, 'readonly', (docs, records) => Promise.all([
      ask(docs.get(id)) as Promise<Head | undefined>, ask(records.getAll(rangeOf(id))) as Promise<Row[]>,
    ]));
    if (!head) return { kind: 'none' };
    const p = parseDoc({ ...head, records: rows.map((r) => r.record).sort((a, b) => a.no - b.no || a.time - b.time) }, id);
    return p.kind === 'ok' ? { kind: 'ok', doc: p.doc, recovered: false, dropped: p.dropped } : p;
  }

  async save(doc: RecordDoc, change: Change): Promise<string[]> {
    this.keep();
    const { records: list, ...head } = doc;
    return run(this.db, 'readwrite', async (docs, records) => {
      const old = await ask(docs.get(doc.id)) as Head | undefined;
      if (old && old.v > DOC_VERSION) throw new Error('newer');
      // 消した印は、ほかの窓が付けたものに足す。印のある記録は、「元に戻す」のほかでは書かない
      // （ほかの窓で消した記録を、こちらの窓で名前を変えたりしても戻らないように）
      const marks = markGone(old?.gone ?? [], old?.goneEdge ?? 0, change.del, change.back, Date.now());
      const gone = new Set(marks.gone.map((m) => m[0]));
      for (const uid of change.del.keys()) records.delete([doc.id, uid]);
      for (const uid of change.drop) records.delete([doc.id, uid]);
      const refused: string[] = [];
      for (const r of list) {
        if (!change.put.has(r.uid)) continue;
        if (gone.has(r.uid)) refused.push(r.uid);
        else records.put({ doc: doc.id, uid: r.uid, record: r } satisfies Row);
      }
      // ほかの窓が足した・消した分も入れた、いまの全部
      const all = (await ask(records.getAll(rangeOf(doc.id))) as Row[]).map((r) => r.record);
      // 番号の続きは、ほかの窓が進めていたらそれに合わせる
      docs.put({ ...head, ...marks, nextNo: Math.max(head.nextNo, list.length > 0 ? old?.nextNo ?? 1 : 1), ...digest(all) } satisfies Head);
      return refused;
    });
  }

  async marks(id: string): Promise<{ gone: readonly GoneMark[]; goneEdge: number }> {
    const head = await run(this.db, 'readonly', (docs) => ask(docs.get(id)) as Promise<Head | undefined>);
    return { gone: head?.gone ?? [], goneEdge: head?.goneEdge ?? 0 };
  }

  async list(): Promise<DocSummary[]> {
    return run(this.db, 'readonly', async (docs, records) => {
      const heads = await ask(docs.getAll()) as Head[];
      const counts = await Promise.all(heads.map((h) => ask(records.count(rangeOf(h.id)))));
      return heads.map((h, i) => ({ id: h.id, name: h.name, size: h.size, recent: h.recent, savedAt: h.savedAt, count: counts[i], lastAt: h.lastAt, label: h.label }))
        .filter((d) => d.count > 0)
        .sort((a, b) => b.lastAt - a.lastAt);
    });
  }

  async remove(id: string, extra: ReadonlyMap<string, number> = new Map()): Promise<void> {
    await run(this.db, 'readwrite', async (docs, records) => {
      const old = await ask(docs.get(id)) as Head | undefined;
      if (old && old.v > DOC_VERSION) throw new Error('newer');
      const rows = await ask(records.getAll(rangeOf(id))) as Row[];
      const del = new Map([...extra, ...rows.map((r): GoneMark => [r.uid, Number.isFinite(r.record?.time) ? r.record.time : 0])]);
      const { records: _, ...head } = emptyDoc(id, '', 0, null);
      docs.put({ ...head, ...markGone(old?.gone ?? [], old?.goneEdge ?? 0, del, new Set(), Date.now()), savedAt: Date.now(), lastAt: 0, label: '' } satisfies Head);
      records.delete(rangeOf(id));
    });
  }

  /** ブラウザが容量を空けるときに消さないよう頼む（最初に残すとき 1 回だけ。断られても使える） */
  private keep(): void {
    if (this.asked) return;
    this.asked = true;
    void navigator.storage?.persist?.().catch(() => {});
  }
}

