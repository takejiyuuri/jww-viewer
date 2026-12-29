/**
 * 共有のファイル（1.7.0 段階 B、D-236・D-247）。中身はふつうの ZIP：
 *
 * - mitehakaru.json … 目録（作ったアプリの印・書き方の番号・図面の名前と大きさと指紋・記録の確かめの数・送った人）
 * - 図面そのまま（.jww など。入れないこともある）
 * - 記録.json … 計測の記録（入れないこともある）。点は「元の図面の座標」
 * - はじめに.txt … パソコンで開いた人への説明
 *
 * 届いたファイルは信用しない（設計 5-3）：目次を先に確かめ、決めた大きさで止め、決めた欄だけを写し、値は点から計算し直す。
 * 悪い所が ZIP そのものにあれば全部を断り、記録 1 件だけが悪ければその 1 件だけを外して数を返す。
 * 確かめの数が合うのは「送った人が作ったとおりに届いた」という意味だけで、中身が正しいという意味ではない
 */
import { bytesOf, dataStart, readDir, unpack, type Bytes, type DirEntry } from '../jww/zip.ts';
import { MEASURE_COLORS, DEFAULT_MEASURE_COLOR } from '../measure/colors.ts';
import { formatAngle, formatArea, formatLength, formatVolume, measureAngles, measureArea, measureLengths, type MeasurePoint } from '../measure/measure.ts';
import { NAME_MAX, type SavedPoint, type SavedRecord } from '../records/doc.ts';
import { drawingId, sha256 } from '../records/identity.ts';
import { crc32, makeZip } from './zipwrite.ts';

/** 書き方の番号。大きい番号のファイルは「アプリを新しくしてください」 */
export const PACK_VERSION = 1;
/** 点の座標の決まりの番号（1：元の図面の座標、mm） */
export const COORD_RULE = 1;
const MANIFEST = 'mitehakaru.json';
const RECORDS = '記録.json';
const README = 'はじめに.txt';

export const LIMIT = {
  /** ZIP の中のファイルの数 */
  entries: 16,
  /** 展開したあとの大きさ（図面は、ふだん開ける上限と同じ） */
  drawing: 200 * 1024 * 1024, records: 2 * 1024 * 1024, manifest: 64 * 1024,
  /** 1 ファイルの記録の数と、1 件の点の数 */
  count: 500, points: 1000,
  coord: 1e9,
} as const;

/** 渡す記録 1 件。番号（no）・受け取った印など、端末の中だけのものは入れない */
export type SharedRecord = Omit<SavedRecord, 'no' | 'got' | 'outside' | 'unsure'> & { byNo: number; byId: string };

export interface Sender {
  /** 送った人の名前（付けていなければ空） */
  name: string;
  id: string;
}

export interface PackInput {
  /** 図面の指紋・名前・大きさ */
  id: string;
  name: string;
  size: number;
  /** 図面も入れるとき、その中身 */
  drawing: ArrayBuffer | null;
  records: readonly SharedRecord[];
  from: Sender;
}

export class PackError extends Error {
  /** くわしい理由（検査と、問い合わせのとき用。画面にはかっこの中に短く出す） */
  readonly reason: string;
  constructor(reason: string, message = 'このファイルはこわれているか、安全に開けない形のため、開けません') {
    super(message);
    this.reason = reason;
  }
}
const die = (reason: string): never => { throw new PackError(reason); };

const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/;
/** 名前などの文で使わない字。絵文字をつなぐ字（U+200C・200D）は、見た目を変えるだけで文を隠せないので許す */
const HIDDEN_TEXT = /[\u0000-\u001f\u007f-\u009f\u200b\u200e\u200f\u2028-\u202e\u2060-\u2069\ufeff]/;
/** 自分の側の文から、渡せない字を取る（よそから写した名前に混じっていて、渡した相手に断られないように） */
export const cleanText = (s: string): string => s.replace(new RegExp(HIDDEN_TEXT, 'g'), '');
const EXT = /\.(jww|dxf|sfc|p21)$/i;
const hex = (b: Uint8Array): string => Array.from(b, (n) => n.toString(16).padStart(2, '0')).join('');
const sum = (b: Uint8Array): string => hex(sha256(b));

/** ZIP の中や、渡すファイルの名前に使える形にする（使えない文字は _ に） */
export function safeName(name: string, max = 80): string {
  const dot = /\.[0-9a-z]{1,8}$/i.exec(name)?.[0] ?? '';
  const base = name.slice(0, name.length - dot.length).normalize('NFC').replace(new RegExp(HIDDEN, 'g'), '').replace(/[\\/:*?"<>|]/g, '_').replace(/^[.\s]+|[.\s]+$/g, '');
  return `${Array.from(base).slice(0, max).join('') || '図面'}${dot}`;
}

/** 渡すファイルの名前 */
export function packName(p: Pick<PackInput, 'name' | 'records'> & { drawing: unknown }): string {
  const base = safeName(p.name).replace(EXT, '');
  if (p.records.length === 0) return `${base}.zip`;
  return `${base}_${p.drawing ? '図面と記録' : '計測の記録'}${p.records.length}件.zip`;
}

function readme(p: PackInput): string {
  const what = [p.drawing ? '図面' : '', p.records.length > 0 ? `計測の記録 ${p.records.length} 件` : ''].filter((t) => t).join('と');
  return ['JWWミテハカールで作った、共有のファイルです。', '', `中身：${what}（${p.name}）`, '',
    'iPhone・iPad では、このファイル（ZIP）のまま JWWミテハカール で開いてください。',
    ...(p.drawing ? ['パソコンでは、ZIP を展開すると図面をそのまま開けます。'] : []),
    '計測の記録は、同じ図面を開いている JWWミテハカール（1.7.0 以降）に取り込めます。', ''].join('\r\n');
}

/** 共有のファイルを作る。記録が 0 件なら、図面だけのふつうの ZIP にする（目録も付けない） */
export async function makePack(p: PackInput, progress?: (rate: number) => void, cancelled?: () => boolean): Promise<Blob> {
  const enc = new TextEncoder();
  const drawing = p.drawing ? [{ name: safeName(p.name), data: new Uint8Array(p.drawing) }] : [];
  if (p.records.length === 0) return makeZip(drawing, progress, cancelled);
  const records = enc.encode(JSON.stringify({ v: PACK_VERSION, coord: COORD_RULE, id: p.id, records: p.records }));
  const manifest = enc.encode(JSON.stringify({
    app: 'mitehakaru', v: PACK_VERSION, made: Date.now(), from: p.from,
    drawing: { name: p.name, size: p.size, id: p.id, inside: p.drawing !== null },
    records: { count: p.records.length, sum: sum(records) },
  }));
  return makeZip([
    { name: README, data: enc.encode(`\ufeff${readme(p)}`) }, { name: MANIFEST, data: manifest }, { name: RECORDS, data: records }, ...drawing,
  ], progress, cancelled);
}

// ---------- 読む ----------

export interface Pack {
  kind: 'ok';
  /** 図面の指紋・名前・大きさ（図面が入っていなくても分かる） */
  id: string;
  name: string;
  size: number;
  from: Sender;
  /** 図面が入っていれば、取り出して確かめる（指紋が違えば投げる） */
  drawing: (() => Promise<ArrayBuffer>) | null;
  records: SharedRecord[];
  /** 読めずに外した記録の数 */
  bad: number;
  /** 点の座標の決まりを、この版が知っているか（知らなければ図面に出せない） */
  placeable: boolean;
}
/** 新しい版が作ったファイル。図面はふつうの ZIP として開ける */
export interface NewerPack {
  kind: 'newer';
}

const num = (v: unknown, a: number, b: number): v is number => typeof v === 'number' && Number.isFinite(v) && v >= a && v <= b;
const text = (v: unknown, n: number): v is string => typeof v === 'string' && v.length <= n * 8 && !HIDDEN_TEXT.test(v) && Array.from(v).length <= n;
const KIND: ReadonlySet<string> = new Set(['endpoint', 'center', 'intersection', 'midpoint', 'online', 'quadrant', 'free']);
const MIN: Record<string, number> = { length: 2, area: 3, volume: 3, angle: 3 };
const PERSON = /^[0-9a-f]{12}$/;

function sender(v: unknown): Sender {
  const f = v as Sender;
  return f && text(f.name, NAME_MAX) && PERSON.test(String(f.id)) ? { name: f.name.trim(), id: f.id } : { name: '', id: '' };
}

/** 決めた欄だけを写す。値は点・縮尺・高さから計算し直し、合わなければ使わない（null） */
export function cleanShared(v: unknown, now = Date.now()): SharedRecord | null {
  const r = v as SharedRecord;
  if (!r || typeof r !== 'object' || typeof r.uid !== 'string' || !/^[0-9a-z]{16,40}$/.test(r.uid) || typeof r.mode !== 'string' || !Object.hasOwn(MIN, r.mode)) return null;
  if (!text(r.name, NAME_MAX) || !text(r.by ?? '', NAME_MAX) || !text(r.detail, 20000) || !text(r.scaleText, 40) || !text(r.value, 40) || !text(r.unit ?? '', 40)) return null;
  if (typeof r.byId !== 'string' || !PERSON.test(r.byId) || !Number.isInteger(r.byNo) || !num(r.byNo, 1, 1e6) || !text(r.color, 20)) return null;
  if (!num(r.scale, 1e-9, 1e9) || !num(r.height, 0, 1e9) || !num(r.time, 1577836800000, now + 864e5) || typeof r.fixedScale !== 'boolean') return null;
  if (!Array.isArray(r.points) || r.points.length < MIN[r.mode] || r.points.length > LIMIT.points) return null;
  const points: SavedPoint[] = [];
  for (const p of r.points as SavedPoint[]) {
    if (!p || typeof p !== 'object' || !num(p.x, -LIMIT.coord, LIMIT.coord) || !num(p.y, -LIMIT.coord, LIMIT.coord) || !Number.isInteger(p.glayer) || !num(p.glayer, -1, 65535)
      || typeof p.kind !== 'string' || !KIND.has(p.kind) || !(p.scale === null || num(p.scale, 1e-9, 1e9))) return null;
    points.push({ x: p.x, y: p.y, glayer: p.glayer, kind: p.kind, scale: p.scale });
  }
  const [raw, value] = shown(r, points);
  // 0 の長さ（同じ点を 2 回）は計測として残せるので、0 も通す
  if (raw === null || !num(raw, 0, 1e30) || !num(r.raw, 0, 1e30) || Math.abs(r.raw - raw) > Math.max(1e-6, raw * 1e-9)) return null;
  const by = (r.by ?? '').trim();
  return {
    uid: r.uid, mode: r.mode, name: r.name.trim(), value, detail: r.detail, raw, points, scale: r.scale, fixedScale: r.fixedScale, scaleText: r.scaleText,
    color: MEASURE_COLORS.some((c) => c.id === r.color) ? r.color : DEFAULT_MEASURE_COLOR, height: r.height, time: r.time,
    ...(by !== '' ? { by } : {}), byNo: r.byNo, byId: r.byId,
    ...(r.partial === true ? { partial: true } : {}),
    ...(r.unit ? { unit: r.unit } : {}),
  };
}

/** 点・縮尺・高さから計算し直した値と、その書き方（記録したときと同じ式） */
function shown(r: Pick<SharedRecord, 'mode' | 'scale' | 'fixedScale' | 'height'>, points: MeasurePoint[]): [number | null, string] {
  if (r.mode === 'length') {
    const n = measureLengths(points, r.scale, r.fixedScale).total;
    return [n, formatLength(n)];
  }
  if (r.mode === 'angle') {
    const a = measureAngles(points).at(-1) ?? null;
    return [a, a === null ? '' : formatAngle(a)];
  }
  const a = measureArea(points, r.scale, r.fixedScale).area;
  return r.mode === 'area' ? [a, formatArea(a)] : [a * r.height, formatVolume(a * r.height)];
}

const same = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((n, i) => n === b[i]);

/** 目次を全部確かめる（1 つでも悪ければ投げる） */
async function strictDir(src: Bytes, list: DirEntry[], start: number): Promise<Array<{ name: string; e: DirEntry; at: number }>> {
  if (list.length > LIMIT.entries) die('ファイルの数');
  const out: Array<{ name: string; e: DirEntry; at: number }> = [];
  const names = new Set<string>();
  for (const e of list) {
    let name = '';
    try {
      name = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(e.raw);
    } catch {
      die('名前の文字');
    }
    if (name === '' || e.raw.length > 512 || HIDDEN.test(name) || /[\\/:]/.test(name) || name.includes('..') || /^\.+$/.test(name)) die('名前');
    const key = name.normalize('NFKC').toLowerCase();
    if (names.has(key)) die('同じ名前');
    names.add(key);
    if (e.flags & 0x2041) die('暗号');
    if (e.method !== 0 && e.method !== 8) die('圧縮方式');
    if (e.csize === 0xffffffff || e.usize === 0xffffffff || e.local === 0xffffffff) die('ZIP64');
    if (e.method === 0 && e.csize !== e.usize) die('大きさ');
    const s = await dataStart(src, e).catch(() => die('位置'));
    if (s.at + e.csize > start) die('位置');
    if (!same(s.raw, e.raw)) die('名前の食い違い');
    if (out.some((o) => e.local < o.at + o.e.csize && o.e.local < s.at + e.csize)) die('重なり');
    out.push({ name, e, at: s.at });
  }
  return out;
}

async function take(src: Bytes, f: { e: DirEntry; at: number }, max: number): Promise<ArrayBuffer> {
  if (f.e.flags & 0x2041) die('暗号');
  if (f.e.usize > max) die('大きすぎる');
  const d = await unpack(src, f.e, f.at).catch(() => die('展開'));
  if (d.byteLength !== f.e.usize || crc32(new Uint8Array(d)) !== f.e.crc) die('展開した中身');
  return d;
}

function json(b: ArrayBuffer): Record<string, unknown> {
  let v: unknown = null;
  try {
    v = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(b));
  } catch {
    die('目録・記録の文字');
  }
  return v && typeof v === 'object' ? v as Record<string, unknown> : die('目録・記録の形');
}

/**
 * 共有のファイルを読む。ミテハカールの共有のファイルでなければ null（ふつうの ZIP。今までの開き方に任せる）。
 * 図面はここでは取り出さない（大きいので、受け取ると決めてから取り出して確かめる）
 */
export async function openPack(file: ArrayBuffer | Blob): Promise<Pack | NewerPack | null> {
  const src = bytesOf(file);
  let dir: Awaited<ReturnType<typeof readDir>>;
  try {
    dir = await readDir(src);
  } catch {
    return null;
  }
  const mark = new TextEncoder().encode(MANIFEST);
  const me = dir.list.find((e) => same(e.raw, mark));
  if (!me) return null;
  const m = json(await take(src, { e: me, at: (await dataStart(src, me).catch(() => die('位置'))).at }, LIMIT.manifest));
  if (m.app !== 'mitehakaru' || !Number.isInteger(m.v) || (m.v as number) < 1) die('目録');
  // 新しい書き方のファイルは、この版の決まりでは確かめられない。図面だけは、ふつうの ZIP として開ける
  if ((m.v as number) > PACK_VERSION) return { kind: 'newer' };
  const files = await strictDir(src, dir.list, dir.start);
  const d = m.drawing as { name: string; size: number; id: string } | null;
  if (!d || !text(d.name, 255) || d.name === '' || !num(d.size, 1, LIMIT.drawing) || !/^[0-9a-f]{64}$/.test(String(d.id))) return die('目録の図面');
  const drawings = files.filter((f) => EXT.test(f.name));
  if (drawings.length > 1) die('図面が 2 つ');
  const f = drawings[0];
  if (f && f.e.usize !== d.size) die('図面の大きさ');
  const out: Pack = { kind: 'ok', id: d.id, name: d.name, size: d.size, from: sender(m.from), drawing: null, records: [], bad: 0, placeable: true };
  if (f) {
    out.drawing = async () => {
      const data = await take(src, f, LIMIT.drawing);
      if (await drawingId(data) !== d.id) die('図面の確かめの数');
      return data;
    };
  }
  const rf = files.find((x) => x.name === RECORDS);
  if (rf) {
    const b = await take(src, rf, LIMIT.records);
    if ((m.records as { sum?: unknown } | null)?.sum !== sum(new Uint8Array(b))) die('記録の確かめの数');
    const j = json(b);
    if (j.id !== d.id || !Array.isArray(j.records) || j.records.length > LIMIT.count) die('記録の形');
    out.placeable = j.coord === COORD_RULE;
    const seen = new Set<string>();
    for (const x of j.records as unknown[]) {
      const r = cleanShared(x);
      if (!r || seen.has(r.uid)) {
        out.bad++;
        continue;
      }
      seen.add(r.uid);
      out.records.push(r);
    }
  }
  if (!f && !rf) die('中身がない');
  return out;
}
