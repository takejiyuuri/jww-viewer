/**
 * 計測の記録を端末に残す仕組みと、画面（main.ts）との受け渡し。
 * 図面を開いたら前の記録を読んで戻し、記録・起点・DXF の単位と縮尺が変わるたびに残す。一覧の見た目には関わらない
 */
import type { MeasureMode, MeasurePoint } from '../measure/measure.ts';
import { isNative } from '../native.ts';
import type { OriginMemory } from '../ruishin/memory.ts';
import {
  NAME_MAX, RECORDS_MAX, cleanName, emptyDoc, mergeRecords, newOrigins, newUid, shiftOrigins, shiftPoints, type DocSummary, type GoneMark, type RecordDoc, type SavedRecord,
} from './doc.ts';
import { FileRecordStore, nativeFiles } from './filestore.ts';
import { drawingId } from './identity.ts';
import { RecordKeeper, type KeepState } from './keeper.ts';
import type { LoadResult, RecordStore } from './store.ts';
import { WebRecordStore } from './webstore.ts';

/** 画面の側（main.ts）の記録。uid 以下は、端末に残すときだけ付く */
export interface LiveRecord {
  no: number;
  mode: MeasureMode;
  value: string;
  detail: string;
  points: MeasurePoint[];
  scale: number;
  fixedScale: boolean;
  scaleText: string;
  color: string;
  height: number;
  time: number;
  outside?: boolean;
  partial?: boolean;
  uid?: string;
  name?: string;
  raw?: number;
  by?: string;
  byNo?: number;
  byId?: string;
  got?: boolean;
  unsure?: boolean;
  unit?: string;
}

/** 画面の側にしてもらうこと */
export interface SessionHost {
  records(): LiveRecord[];
  setRecords(list: LiveRecord[], nextNo: number): void;
  nextNo(): number;
  origins(): OriginMemory[];
  /** 前に残した起点の覚えを、いまの覚えより古いものとして足す */
  addOrigins(list: OriginMemory[]): void;
  /** 図面が画面にあるか（次の図面を開くために先に閉じているあいだは無い。I-006） */
  ready(): boolean;
  /** 開いたときに寄せた量（寄せていなければ undefined） */
  shift(): readonly [number, number] | undefined;
  /** DXF の単位と縮尺（DXF でなければ null）。chosen：今回この図面を開いてから、利用者が自分で選んだ */
  dxf(): { unit: number | null; scale: number; chosen: boolean } | null;
  setDxf(unit: number | null, scale: number): void;
  /** 単位と縮尺の言い方（「m・1/100」） */
  dxfLabel(unit: number | null, scale: number): string;
  /** その点が、いま表示している図形の上にあるか */
  shown(points: MeasurePoint[][]): boolean[];
  /** 受け取った記録の点を、いまの図面の上で確かめられるか（設計 3-6）。確かめられなければ図面に出さない */
  placed(list: readonly LiveRecord[]): boolean[];
  /** 丸める前の値 */
  raw(r: LiveRecord): number;
  /** 知らせる（図面を開いたときの大事な知らせが出ていれば、それを消さずに足す） */
  notice(text: string, ms: number): void;
  /** 残した状態・記録が変わった */
  changed(): void;
}

/** いまの記録が、別の図面を開いたらどうなるか。safe：端末に入っている／held：残せていないが、アプリを閉じるまでは覚えている／lost：消える */
export type Fate = 'safe' | 'held' | 'lost';

interface Drawing {
  /** 図面の中身の指紋 */
  id: string;
  name: string;
  size: number;
  /** 「最近開いた図面」の鍵 */
  recent: string | null;
  /** 開いたときに寄せた量。図面を先に閉じているあいだも変わらないよう、開いたときに控える */
  shift: readonly [number, number] | undefined;
}

export class RecordsSession {
  private readonly host: SessionHost;
  private store: RecordStore | null = null;
  private keeper: RecordKeeper | null = null;
  private readonly ready: Promise<void>;
  /** いま開いている図面（残す先がないときは null） */
  private cur: Drawing | null = null;
  private opened = 0;
  /** 図面を先に閉じているあいだ、前の記録を戻すのを待っているもの */
  private waiting: (() => void) | null = null;
  /** 端末に残っている起点と DXF の縮尺（変わったときだけ書く。空なら、まだ読み終えていない） */
  private keptView = '';

  constructor(host: SessionHost, store?: RecordStore) {
    this.host = host;
    this.ready = (async () => {
      this.store = store ?? (isNative ? new FileRecordStore(await nativeFiles()) : new WebRecordStore());
      this.keeper = new RecordKeeper(this.store, (id, state) => this.stateChanged(id, state));
      this.keeper.onRefused = (id, uids) => this.refused(id, uids);
    })();
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') void this.retry();
      else void this.keeper?.flush();
    });
    window.addEventListener('pagehide', () => void this.keeper?.flush());
  }

  private last: KeepState | undefined;
  private stateChanged(id: string, state: KeepState): void {
    if (id === this.cur?.id) {
      // 残せなくなったときに 1 回だけ知らせる（書き直して失敗するたびには出さない）
      if (state === 'failed' && this.last !== 'failed') this.host.notice('計測の記録を端末に残せませんでした（空き容量をご確認ください）。アプリを閉じるまでは覚えています', 8000);
      if (state !== 'saving') this.last = state;
    } else if ((state === 'failed' || state === 'unread') && this.keeper!.dirty(id)) {
      // 別の図面へ移ったあとで残せなかったとき。書けるまで持ち続けて、アプリに戻ったときなどに書き直す
      this.host.notice('前の図面の計測の記録を、まだ端末に残せていません（空き容量をご確認ください）', 8000);
    }
    this.host.changed();
  }

  /** ほかの窓で消した記録を、こちらの窓で直した。書いていないので、画面からも外して知らせる */
  private refused(id: string, uids: string[]): void {
    if (id !== this.cur?.id) return;
    const h = this.host;
    const rest = h.records().filter((r) => !uids.includes(r.uid!));
    if (rest.length === h.records().length) return;
    h.setRecords(rest, h.nextNo());
    h.notice(`ほかの窓で消した記録（${uids.length} 件）だったので、一覧から外しました`, 6000);
    h.changed();
  }

  /** 図面の中身の指紋（解析の作業場へ中身を渡す前に呼ぶ） */
  identify(buffer: ArrayBuffer, cancelled: () => boolean): Promise<string | null> {
    return drawingId(buffer, cancelled).catch(() => null);
  }

  /** いま開いている図面の指紋 */
  get id(): string | null {
    return this.cur?.id ?? null;
  }

  // ---------- 開く・戻す ----------

  /** 図面を表示した。前の記録を読み、あれば戻す。返すのは読んだ結果（途中で別の図面に替わった・読めなかったときは null） */
  async open(id: string | null, name: string, size: number, recent: string | null): Promise<LoadResult | null> {
    this.leave();
    const seq = this.opened;
    if (!id) return null;
    const cur: Drawing = { id, name, size, recent, shift: this.host.shift() };
    this.cur = cur;
    const before = this.view();
    await this.ready;
    if (seq !== this.opened) return null;
    let r: LoadResult;
    try {
      r = await this.keeper!.load(cur.id);
    } catch {
      if (seq === this.opened) this.host.notice('前の計測の記録を読み出せませんでした。記録はそのまま残っています（あとで読み直します）', 6000);
      return null;
    }
    // 読むあいだに、次の図面を開くために先に閉じていたら（I-006）、戻るか替わるかが決まるまで待つ
    if (seq === this.opened && !this.host.ready()) await new Promise<void>((done) => { this.waiting = done; });
    if (seq !== this.opened) return null;
    let clash = false;
    if (r.kind === 'newer') {
      this.host.notice('この図面の記録は新しい版のアプリで残したものなので、この版では読めません（消していません）', 8000);
    } else if (r.kind === 'broken') {
      this.host.notice('この図面の前の記録はこわれていて読めませんでした。新しい記録はこれまでどおり残します', 8000);
    } else if (r.kind === 'ok') {
      clash = this.restore(r.doc, r.recovered, r.dropped);
    }
    // 読むあいだに起点・縮尺を変えていたら（戻した分は別として）ここで残す。
    // DXF の単位・縮尺を、読むあいだに利用者が選んでいたら、戻さずに、選んだほうを残す
    const now = this.view();
    this.keptView = r.kind === 'none' || r.kind === 'broken' || clash ? before : now;
    if (this.keptView !== now || clash) this.save({});
    this.host.changed();
    return r;
  }

  /** 先に閉じていた図面が画面に戻った（I-006） */
  resumed(): void {
    this.waiting?.();
    this.waiting = null;
  }

  /** 図面を画面から外した。このあと画面の記録・起点が空になっても、端末に残した分は変えない */
  leave(): void {
    this.opened++;
    this.cur = null;
    this.keptView = '';
    this.last = undefined;
    this.resumed();
  }

  /** 前の記録・起点・DXF の単位と縮尺を戻して知らせる。単位・縮尺が今回選んだものと違い、戻さなかったら true */
  private restore(doc: RecordDoc, recovered: boolean, dropped: number): boolean {
    const h = this.host;
    const dxf = h.dxf();
    let clash = false;
    let dxfPart = '';
    if (dxf && doc.dxfScale !== null) {
      const label = h.dxfLabel(doc.dxfUnit, doc.dxfScale);
      const differs = dxf.unit !== doc.dxfUnit || dxf.scale !== doc.dxfScale;
      // 今回、利用者が自分で選んだものは変えない
      clash = differs && dxf.chosen;
      if (differs && !clash) h.setDxf(doc.dxfUnit, doc.dxfScale);
      // 図面の指定のまま（単位を選ばず 1/1）なら、わざわざ知らせない
      if (!clash && (differs || doc.dxfUnit !== null || doc.dxfScale !== 1)) dxfPart = `計測の単位・縮尺（${label}）`;
    }
    const shift = this.cur!.shift;
    const live = doc.records.map((r): LiveRecord => ({ ...r, points: shiftPoints(r.points, shift, -1) }));
    this.check(live);
    // 読み終えるまでに記録したもの（あれば）を後ろに足す。出し直せなかった図面の控え（I-006）から戻した記録も、同じ見分けなので重ならない
    const gone = new Set(doc.gone.map((m) => m[0]));
    const fresh = h.records().filter((r) => !gone.has(r.uid!));
    const m = mergeRecords(live as SavedRecord[], fresh as SavedRecord[], doc.nextNo);
    const extra = m.records.slice(live.length).map((r) => r.uid);
    const here = new Set(fresh.map((r) => r.uid));
    h.setRecords(m.records as LiveRecord[], m.nextNo);
    const old = newOrigins(shiftOrigins(doc.origins, shift, -1), h.origins());
    const moved = old.filter((o) => o.origin).length;
    if (old.length > 0) h.addOrigins(old);
    const back = live.filter((r) => !here.has(r.uid)).length;
    if (extra.length > 0) this.save({ put: extra });
    const parts = [back > 0 ? `前回の計測の記録 ${back} 件` : '', moved > 0 ? '動かした起点' : '', dxfPart].filter((t) => t);
    const lines = [
      parts.length > 0 ? `${parts.join('と')}を戻しました${recovered ? '（前回、保存の途中で終わったため、最後の 1 回の変更が入っていないことや、消した記録が戻っていることがあります）' : ''}` : '',
      dropped > 0 ? `読めない記録が ${dropped} 件あり、一覧には出していません（消さずに取ってあります）` : '',
      clash ? `単位・縮尺は、いま選んだ ${h.dxfLabel(dxf!.unit, dxf!.scale)} のままです（前回は ${h.dxfLabel(doc.dxfUnit, doc.dxfScale!)}）` : '',
    ].filter((t) => t);
    if (lines.length > 0) h.notice(lines.join('。'), recovered || dropped > 0 || clash ? 8000 : dxfPart ? 6000 : 4000);
    return clash;
  }

  /** 図面の上に出せる記録かを確かめて、印を付け直す（受け取った記録は、点の位置と縮尺も確かめる） */
  private check(live: LiveRecord[]): void {
    const h = this.host;
    const ok = h.shown(live.map((r) => r.points));
    const got = live.filter((r) => r.got);
    const placed = new Map(h.placed(got).map((p, i) => [got[i], p]));
    live.forEach((r, i) => {
      const unsure = placed.get(r) === false;
      if (unsure) r.unsure = true;
      else delete r.unsure;
      if (ok[i] && !unsure) delete r.outside;
      else r.outside = true;
    });
  }

  // ---------- 残す ----------

  private doc(cur: Drawing): RecordDoc {
    const h = this.host;
    const dxf = h.dxf();
    return {
      ...emptyDoc(cur.id, cur.name, cur.size, cur.recent),
      savedAt: Date.now(), nextNo: h.nextNo(), dxfUnit: dxf?.unit ?? null, dxfScale: dxf?.scale ?? null,
      records: h.records().map((r): SavedRecord => ({
        uid: r.uid!, no: r.no, mode: r.mode, name: r.name ?? '', value: r.value, detail: r.detail, raw: r.raw ?? h.raw(r),
        points: shiftPoints(r.points, cur.shift, 1).map((p) => ({ x: p.x, y: p.y, glayer: p.glayer, kind: p.kind, scale: p.scale })),
        scale: r.scale, fixedScale: r.fixedScale, scaleText: r.scaleText, color: r.color, height: r.height, time: r.time,
        ...(r.outside ? { outside: true } : {}),
        ...(r.partial ? { partial: true } : {}),
        ...(r.by !== undefined ? { by: r.by } : {}),
        ...(r.byNo !== undefined ? { byNo: r.byNo } : {}),
        ...(r.byId !== undefined ? { byId: r.byId } : {}),
        ...(r.got ? { got: true } : {}),
        ...(r.unsure ? { unsure: true } : {}),
        ...(r.unit !== undefined ? { unit: r.unit } : {}),
      })),
      origins: shiftOrigins(h.origins(), cur.shift, 1),
    };
  }

  private save(change: Parameters<RecordKeeper['save']>[1]): void {
    if (this.cur) {
      if (this.keptView !== '') this.keptView = this.view();
      this.keeper?.save(this.doc(this.cur), change);
    }
  }

  /** 起点・DXF の縮尺が変わったかもしれない。列を作り直しただけなら書かない */
  touched(): void {
    // 読み終えるまでは見ない（読み終えたら open の最後で比べる）
    if (this.cur && this.keptView !== '' && this.view() !== this.keptView) this.save({});
  }

  /** 起点と DXF の縮尺（記録とは別に、変わったかどうかを比べるもの） */
  private view(): string {
    const dxf = this.host.dxf();
    return JSON.stringify([this.host.origins().map((o) => [o.offset, o.spans.length, o.origin, o.seq]), dxf?.unit ?? null, dxf?.scale ?? null]);
  }

  /** 記録した（画面の一覧にはもう入っている） */
  added(r: LiveRecord): void {
    r.uid = newUid();
    r.name = '';
    r.raw = this.host.raw(r);
    const dxf = this.host.dxf();
    if (dxf) r.unit = this.host.dxfLabel(dxf.unit, dxf.scale);
    this.save({ put: [r.uid] });
  }

  /** 記録を消した（画面の一覧からはもう外してある） */
  removed(list: readonly LiveRecord[]): void {
    if (list.length > 0) this.save({ del: list.map((r) => [r.uid!, r.time] as const) });
  }

  /** 消した記録を「元に戻す」で戻した（画面の一覧にはもう入っている） */
  undone(list: readonly LiveRecord[]): void {
    if (list.length > 0) this.save({ back: list.map((r) => r.uid!) });
  }

  /** 次の番号だけが変わった（すべて消して ① からに戻した） */
  renumbered(): void {
    this.save({});
  }

  /** 記録に名前を付けた */
  rename(uid: string, name: string): void {
    const h = this.host;
    h.setRecords(h.records().map((r) => (r.uid === uid ? { ...r, name: cleanName(name) } : r)), h.nextNo());
    this.save({ put: [uid] });
  }

  // ---------- 共有と取り込み（1.7.0 段階 B） ----------

  /** 開いている図面に、いま取り込みや共有の印を書けるか（前の記録を読めていない・新しい版の記録があるときは書かない） */
  writable(): boolean {
    const s = this.state();
    return this.cur !== null && this.host.ready() && s !== undefined && s !== 'loading' && s !== 'unread' && s !== 'blocked';
  }

  /** id の図面の、いまの記録と消した印。開いている図面なら画面の記録。読めなければ投げる（「無い」と取り違えない） */
  async known(id: string): Promise<{ records: SavedRecord[]; gone: readonly GoneMark[]; goneEdge: number }> {
    await this.ready;
    await this.keeper!.flush();
    if (this.cur?.id === id) {
      if (!this.writable()) throw new Error('まだ読めていません');
      return { records: this.doc(this.cur).records, ...await this.store!.marks(id) };
    }
    const r = await this.store!.load(id);
    if (r.kind === 'newer') throw new Error('newer');
    return r.kind === 'ok' ? { records: r.doc.records, gone: r.doc.gone, goneEdge: r.doc.goneEdge } : { records: [], gone: [], goneEdge: 0 };
  }

  /**
   * 渡す記録に、測った人の名前・番号・印を付ける（初めて共有する記録だけ。決めたものは変えない）。
   * 渡せる形の記録を返す。開いていない図面なら、残してある記録に付ける
   */
  async stamp(id: string, uids: ReadonlySet<string> | null, me: { name: string; id: string }): Promise<SavedRecord[]> {
    await this.ready;
    const mark = <T extends { no: number; byNo?: number; by?: string; byId?: string }>(r: T): T => (
      r.byNo !== undefined && r.byId !== undefined ? r : { ...r, ...(me.name !== '' ? { by: me.name } : {}), byNo: r.no, byId: me.id });
    const pick = <T extends { uid?: string }>(r: T): boolean => uids === null || uids.has(r.uid!);
    if (this.cur?.id === id) {
      const h = this.host;
      const fresh = h.records().filter((r) => pick(r) && (r.byNo === undefined || r.byId === undefined)).map((r) => r.uid!);
      if (fresh.length > 0) {
        h.setRecords(h.records().map((r) => (pick(r) ? mark(r) : r)), h.nextNo());
        this.save({ put: fresh });
        await this.keeper!.flush();
      }
      return this.doc(this.cur).records.filter(pick);
    }
    const r = await this.keeper!.load(id);
    if (r.kind !== 'ok') return [];
    const fresh = r.doc.records.filter((x) => pick(x) && (x.byNo === undefined || x.byId === undefined)).map((x) => x.uid);
    const records = r.doc.records.map((x) => (pick(x) ? mark(x) : x));
    if (fresh.length > 0) {
      this.keeper!.save({ ...r.doc, records, savedAt: Date.now() }, { put: fresh });
      await this.keeper!.flush();
    }
    return records.filter(pick);
  }

  /**
   * 受け取った記録を、開いている図面に取り込む。全部入るか、何も変わらないか（端末に残せなければ元に戻して false）。
   * 自分の記録・番号・付けた名前は変えない。入れた分は続きの番号になる。names は、名前のない自分の側の記録に入れる名前
   */
  async take(list: readonly SavedRecord[], names: ReadonlyMap<string, string>, myId: string): Promise<{ added: LiveRecord[]; undo: () => Promise<void> } | false> {
    const cur = this.cur;
    if (!cur || !this.writable()) return false;
    const { gone } = await this.store!.marks(cur.id);
    // 印を読むあいだに別の図面に替わった・記録が増えたかもしれないので、入れる直前に数え直す
    if (this.cur !== cur || !this.writable()) return false;
    const h = this.host;
    const before = h.records();
    const nextBefore = h.nextNo();
    const have = new Set(before.map((r) => r.uid));
    const fresh = list.filter((r) => !have.has(r.uid));
    if (before.length + fresh.length > RECORDS_MAX) return false;
    let no = Math.max(h.nextNo(), ...before.map((r) => r.no + 1));
    const live = fresh.map((r): LiveRecord => ({
      uid: r.uid, no: no++, mode: r.mode, name: r.name, value: r.value, detail: r.detail, raw: r.raw, points: shiftPoints(r.points, cur.shift, -1),
      scale: r.scale, fixedScale: r.fixedScale, scaleText: r.scaleText, color: r.color, height: r.height, time: r.time,
      ...(r.partial ? { partial: true } : {}),
      ...(r.by !== undefined ? { by: r.by } : {}), byNo: r.byNo, byId: r.byId,
      ...(r.unit !== undefined ? { unit: r.unit } : {}),
      // 自分が測って渡し、手元から消した記録が戻ってきたときは、自分の記録
      ...(r.byId === myId ? {} : { got: true }),
    }));
    this.check(live);
    const renamed = before.filter((r) => names.has(r.uid!) && !r.name).map((r) => r.uid!);
    h.setRecords([...before.map((r) => (renamed.includes(r.uid!) ? { ...r, name: names.get(r.uid!)! } : r)), ...live], no);
    const uids = live.map((r) => r.uid!);
    this.save({ back: uids, put: renamed });
    const undo = async (): Promise<void> => {
      if (this.cur !== cur) return;
      const out = new Set(uids);
      const was = new Map(gone);
      // 次の番号も、取り込む前に戻す（そのあとに自分で測った記録があれば、その続き）
      const rest = h.records().filter((r) => !out.has(r.uid!));
      h.setRecords(rest.map((r) => (renamed.includes(r.uid!) && r.name === names.get(r.uid!) ? { ...r, name: '' } : r)), Math.max(nextBefore, ...rest.map((r) => r.no + 1)));
      // 前に消した記録を選んで入れたものは、消した印も元に戻す
      this.save({ put: renamed, del: uids.filter((u) => was.has(u)).map((u) => [u, was.get(u)!] as const), drop: uids.filter((u) => !was.has(u)) });
      await this.keeper!.flush();
    };
    await this.keeper!.flush();
    if (this.keeper!.dirty(cur.id)) {
      await undo();
      return false;
    }
    return { added: live, undo };
  }

  // ---------- 状態 ----------

  /** 別の図面を開いたら、いまの記録はどうなるか */
  fate(): Fate {
    return this.fateOf(this.id, this.host.records().length);
  }

  /** id の図面の記録 n 件が、画面から外れたらどうなるか */
  fateOf(id: string | null, n: number): Fate {
    if (n === 0) return 'safe';
    const s = id ? this.keeper?.state(id) : undefined;
    if (s === 'failed' || s === 'unread') return 'held';
    // 読んでいる・書いている途中も、終わりしだい入る
    return s === 'saved' || s === 'saving' || s === 'loading' ? 'safe' : 'lost';
  }

  /** いまの図面を残す状態（残す先がないときは undefined） */
  state(): KeepState | undefined {
    return this.cur ? this.keeper?.state(this.cur.id) : undefined;
  }

  /** いまの図面に、端末に入っていない分があるか */
  dirty(): boolean {
    return this.cur !== null && (this.keeper?.dirty(this.cur.id) ?? false);
  }

  /** 前に開いた図面に、残せていない分があるか */
  heldOthers(): boolean {
    return this.keeper?.heldOthers(this.id) ?? false;
  }

  /** 残せていない分を書き直す。前の記録を読めていなければ、読むところからやり直す */
  async retry(): Promise<void> {
    if (!this.keeper) return;
    // 先に閉じているあいだ（I-006）は読み直さない。戻るか替わるかしたあとの retry で足りる
    if (this.cur && this.keeper.state(this.cur.id) === 'unread') {
      if (this.host.ready()) await this.open(this.cur.id, this.cur.name, this.cur.size, this.cur.recent);
    } else await this.keeper.flush();
  }

  // ---------- 残した記録の一覧（図面ごと） ----------

  /** 残した図面の一覧。読めなければ投げる */
  async list(): Promise<DocSummary[]> {
    await this.ready;
    return this.store!.list();
  }

  /** 開いていない図面の記録を読む */
  async peek(id: string): Promise<LoadResult> {
    await this.ready;
    return this.store!.load(id);
  }

  /** 図面ごと消す。いま開いている図面なら、画面の記録も消す（起点は残る） */
  async drop(id: string): Promise<void> {
    await this.ready;
    if (id !== this.id) {
      await this.keeper!.remove(id);
      return;
    }
    const h = this.host;
    const list = h.records();
    h.setRecords([], 1);
    this.removed(list);
    await this.keeper!.flush();
    if (this.dirty()) throw new Error('消したことを、まだ端末に残せていません');
  }

  /** いまの記録を全部書き直す（検査用） */
  touchAll(): void {
    this.save({ put: this.host.records().map((r) => r.uid!) });
  }

  /** 書き終わるのを待つ（検査用） */
  async idle(): Promise<void> {
    await this.ready;
    await this.keeper!.flush();
  }
}

export { NAME_MAX };

/** 記録がどこに残るか（一覧に出す短い言い方） */
export const KEPT_AT = isNative ? 'この端末に残ります' : 'このブラウザに残ります';
