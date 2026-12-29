/** 計測の記録の言い方（一覧・図面を見ているときの帯・コピーで同じにする） */
import { MODE_NAME } from './doc.ts';
import type { LiveRecord } from './session.ts';

/** I-108（D-165）：表示できなくなった図形の計測の印 */
export const OUTSIDE_NOTE = '表示していない図形の計測';
/** 作業4：「読めた所だけ」の図面での計測の印 */
export const PARTIAL_NOTE = '図面の一部だけを表示して計測';

/** 丸で囲んだ番号（①〜㊿）。それより大きければかっこで囲む */
export function circled(n: number): string {
  if (n >= 1 && n <= 20) return String.fromCharCode(0x2460 + n - 1);
  if (n >= 21 && n <= 35) return String.fromCharCode(0x3251 + n - 21);
  if (n >= 36 && n <= 50) return String.fromCharCode(0x32b1 + n - 36);
  return `(${n})`;
}

type Line = Pick<LiveRecord, 'no' | 'mode' | 'name' | 'value' | 'detail' | 'scaleText' | 'outside' | 'partial'>;

/** 記録を写すときの 1 行（① 廊下　距離 8.490 m（3.555 m ＋ 4.935 m）1/50）。角度は縮尺によらないので縮尺を書かない */
export function recordLine(r: Line): string {
  const scale = r.mode === 'angle' ? '' : r.scaleText;
  const detail = r.detail ? `（${r.detail}）` : scale ? ' ' : '';
  return `${circled(r.no)} ${r.name ? `${r.name}　` : ''}${MODE_NAME[r.mode]} ${r.value}${detail}${scale}${r.outside ? `（${OUTSIDE_NOTE}）` : ''}${r.partial ? `（${PARTIAL_NOTE}）` : ''}`;
}

/** 記録を写すときの文（図面の名前を 1 行目に） */
export function recordLines(drawing: string, list: readonly Line[]): string[] {
  return [`${drawing} 計測の記録${list.some((r) => r.partial) ? `（⚠ ${PARTIAL_NOTE}。元の図面で確かめてください）` : ''}`, ...list.map(recordLine)];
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
