/**
 * 計測の記録を端末に残す（試作、既定は切。D-208・D-209、I-125）。
 *
 * ここには「何を残すか」と、画面にも端末にも依存しない計算（確かめる・足す・合わせる・合計）だけを置く。
 * 端末への書き方は、iPhone アプリ（filestore.ts）と Web 版（webstore.ts）で分ける。
 */
import type { SnapKind } from '../measure/snap.ts';
import { MEASURE_MODES, formatArea, formatLength, formatVolume, type MeasureMode } from '../measure/measure.ts';
import type { OriginMemory } from '../ruishin/memory.ts';

/** 書き方の番号。知らない（新しい）番号のものは読まないし、上書きもしない */
export const DOC_VERSION = 1;
/** 名前の長さの上限（文字の数。D-209 の暫定） */
export const NAME_MAX = 20;
/** 1 図面に残せる記録の数（D-225 の暫定上限）。画面で新しく記録するときだけに使い、読み出し・合わせるときに減らすことはしない */
export const RECORDS_MAX = 200;

/** 記録の点。座標は、図面を開いたときに寄せた分を戻した「元の図面の座標」で持つ（寄せ方が変わっても同じ所に戻るように） */
export interface SavedPoint {
  x: number;
  y: number;
  glayer: number;
  kind: SnapKind;
  scale: number | null;
}

export interface SavedRecord {
  /** 記録 1 件ずつの見分け（番号は消すと欠け、2 つの窓で同じになりうるので、見分けには使わない） */
  uid: string;
  /** 図面に出す番号 */
  no: number;
  mode: MeasureMode;
  /** 利用者が付けた名前（無ければ空） */
  name: string;
  /** 記録したときに画面に出ていた値と内訳。戻したときに計算し直さず、このまま出す */
  value: string;
  detail: string;
  /** 丸める前の値（mm・mm²・mm³、角度は度）。合計に使う */
  raw: number;
  points: SavedPoint[];
  scale: number;
  fixedScale: boolean;
  scaleText: string;
  color: string;
  height: number;
  time: number;
  /** 表示していない図形の計測（I-108） */
  outside?: boolean;
  /** 図面の一部だけを読めた図面での計測（D-218） */
  partial?: boolean;
}

/** 1 枚の図面の記録 */
export interface RecordDoc {
  v: number;
  /** 図面の中身の指紋（identity.ts） */
  id: string;
  /** 最後に開いたときの図面の名前と大きさ（一覧に出すだけで、見分けには使わない） */
  name: string;
  size: number;
  /** 「最近開いた図面」の鍵（まだ残っていれば、保存した記録の一覧から開ける） */
  recent: string | null;
  savedAt: number;
  nextNo: number;
  /** DXF で選んでいた単位と縮尺（JWW では null） */
  dxfUnit: number | null;
  dxfScale: number | null;
  records: SavedRecord[];
  /** 起点の覚え（I-041）。向き・位置は元の図面の座標 */
  origins: OriginMemory[];
}

/** 一覧に出す 1 行 */
export interface DocSummary {
  id: string;
  name: string;
  size: number;
  recent: string | null;
  savedAt: number;
  count: number;
  /** 最後に計測した日時（記録がなければ 0）と、代表的な記録の名前。同じ名前の図面を見分けるために出す */
  lastAt: number;
  label: string;
}

export const MODE_NAME: Record<MeasureMode, string> = { length: '距離', area: '面積', volume: '体積', angle: '角度' };

export function emptyDoc(id: string, name: string, size: number, recent: string | null): RecordDoc {
  return { v: DOC_VERSION, id, name, size, recent, savedAt: 0, nextNo: 1, dxfUnit: null, dxfScale: null, records: [], origins: [] };
}

/** 残した記録の一覧で図面を見分ける手がかり：最後に計測した日時と、新しい順に 2 つまでの名前（名前がなければ最後の値） */
export function digest(records: ReadonlyArray<Pick<SavedRecord, 'name' | 'mode' | 'value' | 'time'>>): { lastAt: number; label: string } {
  if (records.length === 0) return { lastAt: 0, label: '' };
  const list = records.slice().sort((a, b) => b.time - a.time);
  const names = Array.from(new Set(list.map((r) => r.name).filter((n) => n !== '')));
  const shown = names.length > 0 ? names.slice(0, 2).join('、') : `${MODE_NAME[list[0].mode]} ${list[0].value}`;
  return { lastAt: list[0].time, label: `${shown}${(names.length > 0 ? names.length > 2 : list.length > 1) ? ' ほか' : ''}` };
}

/** 記録 1 件の見分けを作る */
export function newUid(): string {
  const r = new Uint32Array(3);
  crypto.getRandomValues(r);
  return Array.from(r, (n) => n.toString(36).padStart(7, '0')).join('');
}

/** 名前を整える：改行や続いた空きは 1 つの空きに、前後の空きは取り、NAME_MAX 文字まで */
export function cleanName(text: string): string {
  return Array.from(text.replace(/\s+/g, ' ').trim()).slice(0, NAME_MAX).join('').trim();
}

const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const str = (v: unknown): v is string => typeof v === 'string';
const KINDS: ReadonlySet<string> = new Set<SnapKind>(['endpoint', 'center', 'intersection', 'midpoint', 'online', 'quadrant', 'free']);
/** 種類ごとに要る点の数 */
const MIN_POINTS: Record<MeasureMode, number> = { length: 2, area: 3, volume: 3, angle: 3 };

function validPoint(v: unknown): v is SavedPoint {
  const p = v as SavedPoint;
  return !!p && num(p.x) && num(p.y) && num(p.glayer) && KINDS.has(p.kind) && (p.scale === null || num(p.scale));
}

export function validRecord(v: unknown): v is SavedRecord {
  const r = v as SavedRecord;
  return !!r && str(r.uid) && r.uid !== '' && num(r.no) && Number.isInteger(r.no) && r.no > 0 && MEASURE_MODES.includes(r.mode)
    && str(r.name) && str(r.value) && str(r.detail) && num(r.raw) && num(r.scale) && typeof r.fixedScale === 'boolean'
    && str(r.scaleText) && str(r.color) && num(r.height) && num(r.time)
    && Array.isArray(r.points) && r.points.length >= MIN_POINTS[r.mode] && r.points.every(validPoint);
}

function validOrigin(v: unknown): v is OriginMemory {
  const m = v as OriginMemory;
  return !!m && num(m.ux) && num(m.uy) && num(m.offset) && num(m.group) && num(m.seq)
    && (m.origin === null || (!!m.origin && num(m.origin.x) && num(m.origin.y)))
    && Array.isArray(m.spans) && m.spans.every((s) => !!s && num(s.a) && num(s.b) && str(s.tag));
}

export type ParsedDoc = { kind: 'ok'; doc: RecordDoc; dropped: number } | { kind: 'newer' } | { kind: 'broken' };

/**
 * 読み出したものを確かめる。書き方が新しければ newer（触らない）、形が違えば broken。
 * 1 件だけおかしい記録は、その 1 件だけを外して数を返す（ほかの記録まで捨てない）
 */
export function parseDoc(v: unknown, id?: string): ParsedDoc {
  const d = v as RecordDoc;
  if (!d || typeof d !== 'object' || !num(d.v)) return { kind: 'broken' };
  if (d.v > DOC_VERSION) return { kind: 'newer' };
  if (!str(d.id) || (id !== undefined && d.id !== id) || !str(d.name) || !num(d.size) || !num(d.savedAt) || !Array.isArray(d.records)) {
    return { kind: 'broken' };
  }
  const records = d.records.filter(validRecord);
  let top = records.reduce((n, r) => Math.max(n, r.no), 0);
  // 2 つの窓で同じ番号を付けていたら、あとから記録したほうを続きの番号にする（番号で記録を指すので、重ならないように）
  const used = new Set<number>();
  for (const r of records.slice().sort((a, b) => a.time - b.time)) {
    if (used.has(r.no)) records[records.indexOf(r)] = { ...r, no: ++top };
    else used.add(r.no);
  }
  records.sort((a, b) => a.no - b.no);
  return {
    kind: 'ok',
    dropped: d.records.length - records.length,
    doc: {
      v: DOC_VERSION, id: d.id, name: d.name, size: d.size, recent: str(d.recent) ? d.recent : null, savedAt: d.savedAt,
      nextNo: num(d.nextNo) && d.nextNo > top ? d.nextNo : top + 1,
      dxfUnit: num(d.dxfUnit) ? d.dxfUnit : null, dxfScale: num(d.dxfScale) && d.dxfScale > 0 ? d.dxfScale : null,
      records, origins: Array.isArray(d.origins) ? d.origins.filter(validOrigin) : [],
    },
  };
}

/**
 * 端末に残っていた記録（saved）に、読み出しを待つあいだに足した記録（fresh）を足す。
 * 端末の側の番号は変えない。番号が重なった新しい記録は、続きの番号に付け替える
 */
export function mergeRecords(saved: readonly SavedRecord[], fresh: readonly SavedRecord[], nextNo: number): { records: SavedRecord[]; nextNo: number } {
  const known = new Set(saved.map((r) => r.uid));
  const used = new Set(saved.map((r) => r.no));
  const records = saved.slice();
  let next = Math.max(nextNo, ...Array.from(used, (n) => n + 1), 1);
  for (const r of fresh) {
    if (known.has(r.uid)) continue;
    if (used.has(r.no)) records.push({ ...r, no: next++ });
    else {
      records.push(r);
      next = Math.max(next, r.no + 1);
    }
    used.add(records[records.length - 1].no);
  }
  return { records, nextNo: records.length === 0 ? 1 : next };
}

export interface Sum {
  mode: 'length' | 'area' | 'volume';
  count: number;
  raw: number;
  text: string;
  /** 一覧に出ている（丸めた）値を足した数とは、最後の桁が合わない */
  rounded: boolean;
}

const UNIT: Record<string, number> = { mm: 1, m: 1e3, 'mm²': 1, 'm²': 1e6, 'cm³': 1e3, 'm³': 1e9 };
/** 画面に出す形の値（「33.351 m²」）を mm・mm²・mm³ に戻す */
const shownRaw = (text: string): number => Number(text.slice(0, text.indexOf(' '))) * UNIT[text.slice(text.indexOf(' ') + 1)];

/**
 * 合計の丸め方（D-225 の審査の 5）：表示する最後の桁の 1 つ下で四捨五入し、ちょうど中間（…5）は必ず切り上げる。
 *
 * toFixed をそのまま使わないのは、1.2345 のような小数が 2 進数では中間よりわずかに小さい・大きいことがあり、
 * 同じ「ちょうど中間」でも、値によって切り捨てたり切り上げたりするため。
 * mm・mm²・mm³ のまま、表示の最後の桁を 1 とする数に直してから丸める。足し算の計算誤差（値の約 20 兆分の 1 まで）で
 * 中間のすぐ下になったものも中間とみなす（足す順番で合計が変わらないように）。
 * 値は [小さい単位の最後の桁, 単位を切り替える境目, 大きい単位の最後の桁]
 */
const STEP: Record<Sum['mode'], readonly [number, number, number]> = { length: [0.1, 1e3, 1], area: [0.1, 1e4, 1e3], volume: [100, 1e7, 1e6] };
const halfUp = (raw: number, step: number): number => Math.floor((raw / step) * (1 + 2 ** -44) + 0.5) * step;
export function roundTotal(mode: Sum['mode'], raw: number): number {
  const [small, border, big] = STEP[mode];
  const s = halfUp(raw, small);
  return s >= border ? halfUp(raw, big) : s;
}

/**
 * 種類別の合計。丸める前の値を足し、最後に 1 回だけ、記録と同じ桁に丸める（roundTotal）。
 * 1 件だけのときは、その記録に出ている値のまま。角度は合計せず、数だけ返す
 */
export function sumRecords(list: ReadonlyArray<Pick<SavedRecord, 'mode' | 'raw'>>): { sums: Sum[]; angles: number } {
  const format = { length: formatLength, area: formatArea, volume: formatVolume };
  const sums: Sum[] = [];
  for (const mode of ['length', 'area', 'volume'] as const) {
    const of = list.filter((r) => r.mode === mode);
    if (of.length === 0) continue;
    const raw = of.reduce((s, r) => s + r.raw, 0);
    const text = format[mode](of.length === 1 ? raw : roundTotal(mode, raw));
    sums.push({ mode, count: of.length, raw, text, rounded: of.length > 1 && format[mode](roundTotal(mode, of.reduce((s, r) => s + shownRaw(format[mode](r.raw)), 0))) !== text });
  }
  return { sums, angles: list.filter((r) => r.mode === 'angle').length };
}

/** 点を、表示の座標から元の図面の座標へ（sign = 1）、または戻す（-1）。寄せていなければそのまま */
export function shiftPoints<T extends { x: number; y: number }>(points: readonly T[], origin: readonly [number, number] | undefined, sign: 1 | -1): T[] {
  const [ox, oy] = origin ?? [0, 0];
  return points.map((p) => ({ ...p, x: p.x + sign * ox, y: p.y + sign * oy }));
}

/** 起点の覚えを、表示の座標から元の図面の座標へ（sign = 1）、または戻す（-1） */
export function shiftOrigins(list: readonly OriginMemory[], origin: readonly [number, number] | undefined, sign: 1 | -1): OriginMemory[] {
  const ox = sign * (origin?.[0] ?? 0);
  const oy = sign * (origin?.[1] ?? 0);
  return list.map((m) => {
    const t = m.ux * ox + m.uy * oy;
    return {
      ...m,
      // 寸法線の法線は (-uy, ux)
      offset: m.offset - m.uy * ox + m.ux * oy,
      spans: m.spans.map((s) => ({ ...s, a: s.a + t, b: s.b + t })),
      origin: m.origin ? { x: m.origin.x + ox, y: m.origin.y + oy } : null,
    };
  });
}

/** 起点の覚えのうち、known にもう入っているもの（作った順番だけ違うものも同じとみなす）を除く */
export function newOrigins(list: readonly OriginMemory[], known: readonly OriginMemory[]): OriginMemory[] {
  const key = (m: OriginMemory): string => JSON.stringify([m.ux, m.uy, m.offset, m.group, m.spans, m.origin]);
  const seen = new Set(known.map(key));
  return list.filter((m) => !seen.has(key(m)));
}
