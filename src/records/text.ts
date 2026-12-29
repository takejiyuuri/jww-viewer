/** 計測の記録の言い方（一覧・図面を見ているときの帯・コピーで同じにする） */
import { MODE_NAME } from './doc.ts';
import type { Mark } from '../share/people.ts';
import type { LiveRecord } from './session.ts';

/** I-108（D-165）：表示できなくなった図形の計測の印 */
export const OUTSIDE_NOTE = '表示していない図形の計測';
/** 作業4：「読めた所だけ」の図面での計測の印 */
export const PARTIAL_NOTE = '図面の一部だけを表示して計測';
/** 受け取った記録の点を、いまの図面の上で確かめられなかった印（1.7.0 段階 B、設計 3-6） */
export const UNSURE_NOTE = '位置を確かめられません';

/** 受け取った記録の印（people.ts の marksOf） */
export type Marks = ReadonlyMap<string, Mark>;
export const NO_MARKS: Marks = new Map();

/** 丸で囲んだ番号（①〜㊿）。それより大きければかっこで囲む */
export function circled(n: number): string {
  if (n >= 1 && n <= 20) return String.fromCharCode(0x2460 + n - 1);
  if (n >= 21 && n <= 35) return String.fromCharCode(0x3251 + n - 21);
  if (n >= 36 && n <= 50) return String.fromCharCode(0x32b1 + n - 36);
  return `(${n})`;
}

/** 記録の呼び方（「⑤」「佐藤さんの ⑤」） */
export function callNo(r: Pick<LiveRecord, 'no' | 'uid'>, marks: Marks): string {
  const m = marks.get(r.uid ?? '');
  return m ? `${m.person}の ${circled(m.byNo)}` : circled(r.no);
}

/**
 * 値に必ず添える注意。unit はいまの図面の設定（「m・1/100」）。図面を開いていないとき（undefined）は、受け取った記録の単位・縮尺をいつも書く。
 * 単位・縮尺が違っても、値は測ったときのまま（設計 3-6）
 */
export function notesOf(r: Pick<LiveRecord, 'outside' | 'partial' | 'unsure' | 'unit' | 'got' | 'mode'>, unit?: string): string[] {
  const other = r.unit !== undefined && r.mode !== 'angle' && (unit === undefined ? r.got === true : r.unit !== unit);
  return [r.partial ? `⚠ ${PARTIAL_NOTE}` : '', r.unsure ? `⚠ ${UNSURE_NOTE}` : r.outside ? OUTSIDE_NOTE : '', other ? `${r.unit} で計測` : ''].filter((t) => t);
}

type Line = Pick<LiveRecord, 'no' | 'mode' | 'name' | 'value' | 'detail' | 'scaleText' | 'outside' | 'partial' | 'uid' | 'unsure' | 'unit' | 'got'>;

/** 記録を写すときの 1 行（① 廊下　距離 8.490 m（3.555 m ＋ 4.935 m）1/50）。角度は縮尺によらないので縮尺を書かない */
export function recordLine(r: Line, marks: Marks = NO_MARKS, unit?: string): string {
  const scale = r.mode === 'angle' ? '' : r.scaleText;
  const detail = r.detail ? `（${r.detail}）` : scale ? ' ' : '';
  // 受け取った記録は、図面・一覧と同じ印（佐5）と、測った人を書く
  const m = marks.get(r.uid ?? '');
  const unsure = r.unsure ? UNSURE_NOTE : r.outside ? OUTSIDE_NOTE : '';
  const other = notesOf({ ...r, outside: false, partial: false, unsure: false }, unit)[0];
  return `${m ? `［${m.mark}］` : circled(r.no)} ${r.name ? `${r.name}　` : ''}${MODE_NAME[r.mode]} ${r.value}${detail}${scale}${unsure ? `（${unsure}）` : ''}${r.partial ? `（${PARTIAL_NOTE}）` : ''}${other ? `（${other}）` : ''}${m ? `（${m.person}）` : ''}`;
}

/** 記録を写すときの文（図面の名前を 1 行目に） */
export function recordLines(drawing: string, list: readonly Line[], marks: Marks = NO_MARKS, unit?: string): string[] {
  return [`${drawing} 計測の記録${list.some((r) => r.partial) ? `（⚠ ${PARTIAL_NOTE}。元の図面で確かめてください）` : ''}`, ...list.map((r) => recordLine(r, marks, unit))];
}

const pad = (n: number): string => String(n).padStart(2, '0');

/** 年月日と時刻 */
export function dateTime(t: number): string {
  const d = new Date(t);
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${d.getHours()}:${pad(d.getMinutes())}`;
}

/** 時刻。きょうの記録は時刻だけ、前の日の記録は日付も、前の年なら年も */
export function shortTime(t: number): string {
  const d = new Date(t);
  const now = new Date();
  const full = dateTime(t);
  if (d.getFullYear() !== now.getFullYear()) return full;
  return d.toDateString() === now.toDateString() ? full.slice(full.indexOf(' ') + 1) : full.slice(full.indexOf('/') + 1);
}
