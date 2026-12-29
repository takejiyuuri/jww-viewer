/**
 * 測った人の印。自分の記録は丸に番号、受け取った記録は四角に頭文字と番号（「佐5」。D-240 の 6）。
 * 番号は、測った人の画面での番号（電話などで「佐藤さんの 5」と言えば、相手の画面の ⑤ と同じもの）
 */
import type { SavedRecord } from '../records/doc.ts';

type R = Pick<SavedRecord, 'uid' | 'no' | 'by' | 'byNo' | 'byId' | 'got'>;

export interface Mark {
  /** 四角の中の字（「佐5」） */
  mark: string;
  /** 測った人（「佐藤さん」「名前なしの人」。同じ名前の別の人がいれば「佐藤さん(A)」） */
  person: string;
  /** その人の画面での番号 */
  byNo: number;
}

const splitter = typeof Intl !== 'undefined' && 'Segmenter' in Intl ? new Intl.Segmenter('ja', { granularity: 'grapheme' }) : null;
/** 見た目の 1 文字ずつに分ける */
const letters = (s: string): string[] => (splitter ? Array.from(splitter.segment(s), (x) => x.segment) : Array.from(s));

const NONAME = '名前なしの人';
/** 人の見分け。名前が同じでも、印（byId）が違えば別の人 */
const keyOf = (r: R): string => `${r.byId ?? ''}|${r.by ?? ''}`;
const tag = (i: number): string => (i < 26 ? String.fromCharCode(65 + i) : `(${i + 1})`);

/** 同じものどうしに、出てきた順の A・B… を付ける（1 つだけなら付けない） */
function letter(list: string[]): string[] {
  const count = new Map<string, number>();
  for (const s of list) count.set(s, (count.get(s) ?? 0) + 1);
  const seen = new Map<string, number>();
  return list.map((s) => {
    if (count.get(s) === 1) return '';
    const n = seen.get(s) ?? 0;
    seen.set(s, n + 1);
    return tag(n);
  });
}

/** 受け取った記録（got）の印を作る。同じ頭文字の人がいれば 2 文字目まで、それでも同じなら A・B… を付ける */
export function marksOf(records: readonly R[]): Map<string, Mark> {
  const got = records.filter((r) => r.got).sort((a, b) => a.no - b.no);
  const people = Array.from(new Map(got.map((r) => [keyOf(r), r.by ?? ''])));
  const first = people.map(([, by]) => letters(by)[0] ?? '他');
  const short = people.map(([, by], i) => (by !== '' && first.filter((f) => f === first[i]).length > 1 ? letters(by).slice(0, 2).join('') : first[i]));
  const extra = letter(short);
  const same = letter(people.map(([, by]) => by));
  const of = new Map(people.map(([key, by], i) => [key, {
    // 頭文字が数字で終わると番号とつながって読めるので、間に線を入れる（「2」さんの 5 は「2-5」）
    head: `${short[i]}${extra[i]}${/[0-9０-９]$/.test(short[i] + extra[i]) ? '-' : ''}`,
    person: `${by === '' ? NONAME : `${by}さん`}${same[i] ? `(${same[i]})` : ''}`,
  }]));
  // その人が ① からやり直したあとに共有した記録は、同じ番号が 2 つになることがある。2 つ目からは「佐5-2」
  const used = new Map<string, number>();
  const out = new Map<string, Mark>();
  for (const r of got) {
    const p = of.get(keyOf(r))!;
    const base = `${p.head}${r.byNo ?? r.no}`;
    const n = (used.get(base) ?? 0) + 1;
    used.set(base, n);
    out.set(r.uid, { mark: n > 1 ? `${base}-${n}` : base, person: p.person, byNo: r.byNo ?? r.no });
  }
  return out;
}

/** 送った人・測った人の呼び方（1 人だけのとき） */
export const callName = (name: string): string => (name === '' ? NONAME : `${name}さん`);

// ---------- 自分の名前と印 ----------

const ME = 'jww-viewer:share-me';

export interface Me {
  /** 共有で付ける名前（空なら「名前なし」） */
  name: string;
  /** 名前をもう聞いたか */
  asked: boolean;
}

function read(): { name: string; asked: boolean; secret: string } {
  try {
    const v = JSON.parse(localStorage.getItem(ME) ?? 'null') as { name?: unknown; asked?: unknown; secret?: unknown } | null;
    return { name: typeof v?.name === 'string' ? v.name : '', asked: v?.asked === true, secret: typeof v?.secret === 'string' ? v.secret : '' };
  } catch {
    return { name: '', asked: false, secret: '' };
  }
}

export function loadMe(): Me {
  const { name, asked } = read();
  return { name, asked };
}

let memory = '';
function secret(): string {
  const v = read();
  if (v.secret !== '') return v.secret;
  memory ||= Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
  try {
    localStorage.setItem(ME, JSON.stringify({ ...v, secret: memory }));
  } catch {
    // 残せなければ、アプリを閉じるまで同じ印を使う
  }
  return memory;
}

export function saveMe(name: string): void {
  const s = secret();
  try {
    localStorage.setItem(ME, JSON.stringify({ name, asked: true, secret: s }));
  } catch {
    // 残せなくても、今回は渡せる
  }
}

/** この端末の人の、その図面での印。図面が違えば別の印になるので、別々の図面の記録から同じ人だとは分からない */
export async function myId(drawing: string, digest: (b: Uint8Array) => Uint8Array): Promise<string> {
  return Array.from(digest(new TextEncoder().encode(`mitehakaru-person-1|${secret()}|${drawing}`)).slice(0, 6), (b) => b.toString(16).padStart(2, '0')).join('');
}
