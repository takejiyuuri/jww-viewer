/**
 * 計測の記録を端末に残す順番と失敗の扱い（試作）。置き場（iPhone のファイル／Web のデータベース）にはよらない。
 *
 * 決まり：
 * 1. 読み終えるまで書かない。読めなかった図面には、読めるまで書かない（前の記録を空で上書きしないように）
 * 2. 変わるたびにすぐ書く（まとめて待たない）。書いている間に変わった分は、終わってからまとめて 1 回で書く
 * 3. 失敗したら変わった分を持ったままにして知らせ、次に変わったとき・アプリに戻ったとき・押したときに書き直す
 * 4. 図面を替えても、まだ書けていない分は持ち続けて書く
 */
import { mergeRecords, newOrigins, type RecordDoc, type SavedRecord } from './doc.ts';
import type { Change, LoadResult, RecordStore } from './store.ts';

export type KeepState =
  /** 前の記録を読んでいる */
  | 'loading'
  | 'saving'
  /** 端末に入っている */
  | 'saved'
  /** 残せなかった（空きが足りないなど） */
  | 'failed'
  /** 前の記録を読み出せなかった。読めるまで書かない */
  | 'unread'
  /** 新しい版が書いた記録があるので、残さない */
  | 'blocked';

interface Job {
  doc: RecordDoc;
  change: Change;
}

const add = (to: Set<string>, from: Iterable<string>, not: Set<string>): void => {
  for (const v of from) {
    to.add(v);
    not.delete(v);
  }
};

/** 端末に残っていた中身に、まだ書いていない分（読み終える前に足した・消した・直した分）を合わせる */
function merged(old: RecordDoc, job: Job): RecordDoc {
  const { put, del } = job.change;
  const now = new Map(job.doc.records.map((r) => [r.uid, r]));
  const base = old.records.filter((r) => !del.has(r.uid)).map((r): SavedRecord => (put.has(r.uid) ? { ...(now.get(r.uid) ?? r), no: r.no } : r));
  const m = mergeRecords(base, job.doc.records, Math.max(old.nextNo, job.doc.nextNo));
  return { ...job.doc, records: m.records, nextNo: m.nextNo, origins: [...newOrigins(old.origins, job.doc.origins), ...job.doc.origins] };
}

export class RecordKeeper {
  private readonly store: RecordStore;
  private readonly onState: (id: string, state: KeepState, error: unknown) => void;
  private readonly states = new Map<string, KeepState>();
  private readonly jobs = new Map<string, Job>();
  private running: Promise<void> | null = null;

  constructor(store: RecordStore, onState: (id: string, state: KeepState, error: unknown) => void) {
    this.store = store;
    this.onState = onState;
  }

  state(id: string): KeepState | undefined {
    return this.states.get(id);
  }

  private set(id: string, s: KeepState, error: unknown = null): void {
    this.states.set(id, s);
    this.onState(id, s, error);
  }

  /**
   * 図面を開いたとき、前の記録を読む。読めなければ投げる（そのあいだの記録は持っておき、読めてから合わせて書く）。
   * まだ書けていない分があれば、読んだものと合わせてから書く（読んでいない前の記録を、新しい記録だけで上書きしない）
   */
  async load(id: string): Promise<LoadResult> {
    await this.running;
    this.set(id, 'loading');
    let r: LoadResult;
    try {
      r = await this.store.load(id);
    } catch (e) {
      this.set(id, 'unread', e);
      throw e;
    }
    // 消した記録が古い側のファイルに残ったままなら、消し終えていない。書けていない分として持ち、書き直す
    if (r.kind === 'ok' && r.stale) {
      const j = this.jobs.get(id) ?? { doc: r.doc, change: { put: new Set<string>(), del: new Set<string>() } };
      add(j.change.del, r.stale, j.change.put);
      this.jobs.set(id, j);
    }
    const job = this.jobs.get(id);
    if (r.kind === 'newer') this.jobs.delete(id);
    else if (r.kind === 'ok' && job) {
      job.doc = merged(r.doc, job);
      r = { ...r, doc: job.doc };
    }
    this.set(id, r.kind === 'newer' ? 'blocked' : 'saved');
    this.kick();
    return r;
  }

  /** 変わった分を残す。doc はそのときの全部 */
  save(doc: RecordDoc, put: Iterable<string>, del: Iterable<string> = []): void {
    if (this.states.get(doc.id) === 'blocked') return;
    const job = this.jobs.get(doc.id) ?? { doc, change: { put: new Set<string>(), del: new Set<string>() } };
    job.doc = doc;
    add(job.change.put, put, job.change.del);
    add(job.change.del, del, job.change.put);
    this.jobs.set(doc.id, job);
    if (this.writable(doc.id)) this.kick();
  }

  private writable(id: string): boolean {
    const s = this.states.get(id);
    return s !== 'loading' && s !== 'unread';
  }

  /** 書けていない分を書き直し、書き終わるのを待つ（失敗しても戻る）。読めなかった図面は、読むところからやり直す */
  async flush(): Promise<void> {
    for (const id of Array.from(this.jobs.keys())) if (this.states.get(id) === 'unread') await this.load(id).catch(() => {});
    this.kick();
    await this.running;
  }

  /** 端末に入っていない分があるか */
  dirty(id: string): boolean {
    return this.jobs.has(id);
  }

  /** id のほかに、残せないまま持っている図面があるか（別の図面へ移ったあとも、書けるまで知らせておくため） */
  heldOthers(id: string | null): boolean {
    return Array.from(this.jobs.keys()).some((k) => k !== id && (this.states.get(k) === 'failed' || this.states.get(k) === 'unread'));
  }

  private kick(): void {
    if (this.jobs.size > 0) this.running ??= this.run().finally(() => { this.running = null; });
  }

  private async run(): Promise<void> {
    const failed = new Set<string>();
    for (;;) {
      const next = Array.from(this.jobs).find(([id]) => !failed.has(id) && this.writable(id));
      if (!next) return;
      const [id, job] = next;
      this.jobs.delete(id);
      this.set(id, 'saving');
      try {
        await this.store.save(job.doc, job.change);
        if (!this.jobs.has(id)) this.set(id, 'saved');
      } catch (e) {
        // 書いている間に変わった分と合わせて持ち直す（新しいほうの中身を残す）
        const later = this.jobs.get(id);
        const put = new Set(job.change.put);
        const del = new Set(job.change.del);
        if (later) {
          add(put, later.change.put, del);
          add(del, later.change.del, put);
        }
        this.jobs.set(id, { doc: later?.doc ?? job.doc, change: { put, del } });
        failed.add(id);
        const newer = e instanceof Error && e.message === 'newer';
        if (newer) this.jobs.delete(id);
        this.set(id, newer ? 'blocked' : 'failed', e);
      }
    }
  }
}
