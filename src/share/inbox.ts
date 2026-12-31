/**
 * 「受け取った記録」の置き場（設計 3-7）。計測の記録とは別の場所に、同じ書き方で置く
 * （iPhone は別のフォルダのファイル 2 つを交互に、Web 版は別のデータベース）。
 * ここにあるものは、まだ自分の記録ではない。自動では消さず、上限に届いたら新しく受け取る分を断る
 */
import { emptyDoc, type RecordDoc, type SavedRecord } from '../records/doc.ts';
import { newChange, type RecordStore } from '../records/store.ts';
import type { Sender, SharedRecord } from './pack.ts';

/** 1 図面と、全体の上限（暫定。設計 3-7） */
export const BOX_DRAWING = 500;
export const BOX_ALL = 2000;

/** 置いてある記録 1 件。at は受け取った日時、from・fromId は送った人（測った人 by とは別） */
export interface BoxRecord extends SavedRecord {
  at: number;
  from: string;
  fromId: string;
}

export interface BoxDrawing {
  id: string;
  name: string;
  size: number;
  records: BoxRecord[];
}

/** 上限に届いたので断った */
export class BoxFull extends Error {
  readonly limit: number;
  constructor(limit: number) {
    super('full');
    this.limit = limit;
  }
}

export class Inbox {
  private readonly store: Promise<RecordStore>;
  /** 読んで書くまでのあいだに、ほかの操作を挟まない */
  private last: Promise<unknown> = Promise.resolve();

  constructor(store: Promise<RecordStore>) {
    this.store = store;
    store.catch(() => {});
  }

  private turn<T>(fn: (s: RecordStore) => Promise<T>): Promise<T> {
    const next = this.last.then(async () => fn(await this.store));
    this.last = next.catch(() => {});
    return next;
  }

  private static async read(s: RecordStore, id: string): Promise<RecordDoc | null> {
    const r = await s.load(id);
    if (r.kind === 'newer') throw new Error('newer');
    return r.kind === 'ok' ? r.doc : null;
  }

  /** 図面 1 枚分（なければ空）。読めなければ投げる */
  get(id: string): Promise<BoxRecord[]> {
    return this.turn(async (s) => ((await Inbox.read(s, id))?.records ?? []) as BoxRecord[]);
  }

  /** 全部。送った日時の新しい図面から */
  all(): Promise<BoxDrawing[]> {
    return this.turn(async (s) => {
      const out: BoxDrawing[] = [];
      for (const d of await s.list()) {
        const doc = await Inbox.read(s, d.id).catch(() => null);
        if (doc && doc.records.length > 0) out.push({ id: d.id, name: doc.name, size: doc.size, records: doc.records as BoxRecord[] });
      }
      const top = (d: BoxDrawing): number => Math.max(...d.records.map((r) => r.at));
      return out.sort((a, b) => top(b) - top(a));
    });
  }

  /** 全部の件数（中身は読まない） */
  count(): Promise<number> {
    return this.turn(async (s) => (await s.list()).reduce((n, d) => n + d.count, 0));
  }

  /** 届いた記録を置く。もう置いてある記録は増やさない。入りきらなければ 1 件も置かずに BoxFull を投げる。返すのは新しく置いた数 */
  receive(d: { id: string; name: string; size: number }, list: readonly SharedRecord[], from: Sender, at = Date.now()): Promise<number> {
    return this.add(d, list.map((r) => ({ ...r, no: 1, at, from: from.name, fromId: from.id })));
  }

  /** 取り込みを「元に戻す」で外した記録や、ゴミ箱で消した記録を戻す */
  putBack(d: { id: string; name: string; size: number }, list: readonly BoxRecord[]): Promise<number> {
    return this.add(d, list, false);
  }

  private add(d: { id: string; name: string; size: number }, list: readonly BoxRecord[], limit = true): Promise<number> {
    return this.turn(async (s) => {
      const doc = await Inbox.read(s, d.id);
      const old = doc?.records ?? [];
      const known = new Set(old.map((r) => r.uid));
      const fresh = list.filter((r) => !known.has(r.uid));
      if (fresh.length === 0) return 0;
      if (limit) {
        if (old.length + fresh.length > BOX_DRAWING) throw new BoxFull(BOX_DRAWING);
        if ((await s.list()).reduce((n, x) => n + x.count, 0) + fresh.length > BOX_ALL) throw new BoxFull(BOX_ALL);
      }
      let no = Math.max(0, ...old.map((r) => r.no));
      const records = [...old, ...fresh.map((r) => ({ ...r, no: ++no }))];
      const c = newChange();
      for (const r of fresh) c.put.add(r.uid);
      await s.save({ ...emptyDoc(d.id, d.name, d.size, null), savedAt: Date.now(), nextNo: no + 1, records }, c);
      return fresh.length;
    });
  }

  /** 取り込んだ・ゴミ箱で消した記録を外す。消した印は付けない（まだ自分の記録ではないので、また受け取れば確認が出る） */
  remove(id: string, uids: ReadonlySet<string>): Promise<void> {
    return this.turn(async (s) => {
      const doc = await Inbox.read(s, id);
      if (!doc || !doc.records.some((r) => uids.has(r.uid))) return;
      const records = doc.records.filter((r) => !uids.has(r.uid));
      const c = newChange();
      for (const r of doc.records) if (uids.has(r.uid)) c.drop.add(r.uid);
      await s.save({ ...doc, name: records.length > 0 ? doc.name : '', savedAt: Date.now(), records }, c);
    });
  }
}
