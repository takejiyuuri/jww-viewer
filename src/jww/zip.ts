/**
 * ZIP から図面（.jww・.dxf・.sfc・.p21）を取り出す。LINE などは .jww をそのまま送れず、ZIP にして届けるため。
 * 展開はブラウザの DecompressionStream（deflate-raw、iOS 16.4 以降）に任せる。ZIP64・パスワード付きには対応しない。
 * ファイル（Blob）のまま渡せば、目次と、開く図面の圧縮データだけを少しずつ読む（ZIP の丸ごとをメモリに載せない。1.7.0）
 */

/** 読むもと。場所を決めて、その分だけ読む */
export interface Bytes {
  readonly size: number;
  /** from から to の手前まで（終わりを超えたら、ある分だけ） */
  read(from: number, to: number): Promise<Uint8Array<ArrayBuffer>>;
}

export function bytesOf(b: ArrayBuffer | Blob): Bytes {
  if (b instanceof ArrayBuffer) {
    const all = new Uint8Array(b);
    return { size: b.byteLength, read: async (from, to) => all.subarray(from, to) };
  }
  return { size: b.size, read: async (from, to) => new Uint8Array(await b.slice(from, to).arrayBuffer()) };
}

export interface ZipEntry {
  /** フォルダを除いたファイル名 */
  name: string;
  /** 展開したあとの大きさ（ZIP に書いてある値） */
  size: number;
  /** 展開して中身を返す（呼ぶたびに展開する）。展開するまでは ZIP の中身だけを持つ */
  extract(): Promise<ArrayBuffer>;
}

/** 先頭が ZIP の印（PK\x03\x04）か */
export function isZipHead(b: Uint8Array): boolean {
  return b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;
}

/** 目次に書いてある 1 ファイル分 */
export interface DirEntry {
  /** 名前（書いてあるままのバイト列） */
  raw: Uint8Array;
  flags: number;
  method: number;
  crc: number;
  /** 圧縮したあとと、展開したあとの大きさ */
  csize: number;
  usize: number;
  /** 本体の見出しの場所 */
  local: number;
}

/** 終わりの記録（EOCD）と目次を読む。start は目次の始まる場所（中身は必ずその手前にある） */
export async function readDir(src: Bytes): Promise<{ list: DirEntry[]; start: number }> {
  // 終わりの記録を後ろから探す。後ろにコメント（最大 65535 バイト）が付くことがある
  const from = Math.max(0, src.size - 22 - 65535);
  const tail = await src.read(from, src.size);
  const t = new DataView(tail.buffer, tail.byteOffset, tail.length);
  let at = tail.length - 22;
  while (at >= 0 && t.getUint32(at, true) !== 0x06054b50) at--;
  if (at < 0) throw new Error('ZIP の形式が読めません');
  const count = t.getUint16(at + 10, true);
  const size = t.getUint32(at + 12, true);
  const start = t.getUint32(at + 16, true);
  if (count === 0xffff || start === 0xffffffff) throw new Error('この ZIP の形式（ZIP64）には対応していません');
  const end = from + at;
  // 目次の大きさがでたらめでも、終わりの記録までしか読まない
  const dir = start < end ? await src.read(start, Math.min(end, Math.max(start + size, start + count * 46))) : new Uint8Array(0);
  const v = new DataView(dir.buffer, dir.byteOffset, dir.length);
  const list: DirEntry[] = [];
  let p = 0;
  for (let k = 0; k < count; k++) {
    if (p + 46 > dir.length || v.getUint32(p, true) !== 0x02014b50) throw new Error('ZIP の形式が読めません');
    const nameLen = v.getUint16(p + 28, true);
    list.push({
      raw: dir.slice(p + 46, p + 46 + nameLen), flags: v.getUint16(p + 8, true), method: v.getUint16(p + 10, true), crc: v.getUint32(p + 16, true),
      csize: v.getUint32(p + 20, true), usize: v.getUint32(p + 24, true), local: v.getUint32(p + 42, true),
    });
    p += 46 + nameLen + v.getUint16(p + 30, true) + v.getUint16(p + 32, true);
  }
  return { list, start };
}

/** 本体の見出しを読み、中身の始まる場所を返す */
export async function dataStart(src: Bytes, e: DirEntry): Promise<{ at: number; raw: Uint8Array }> {
  const h = await src.read(e.local, e.local + 30);
  const v = new DataView(h.buffer, h.byteOffset, h.length);
  if (h.length < 30 || v.getUint32(0, true) !== 0x04034b50) throw new Error('ZIP の形式が読めません');
  const n = v.getUint16(26, true);
  return { at: e.local + 30 + n + v.getUint16(28, true), raw: await src.read(e.local + 30, e.local + 30 + n) };
}

/**
 * ZIP の中の図面（拡張子が formats のどれか。既定は .jww・.dxf・.sfc・.p21）を一覧にする（名前は ZIP の並び順）。
 * 図面がなければ空の配列。ここでは展開しない（開くと決めた図面だけを extract で展開する。
 * いくつも入った ZIP で、選ばない図面までメモリに広げないように）。
 * 展開後の大きさが maxBytes を超えるもの（ZIP 爆弾など）は一覧の時点で断り、展開も記録された大きさを超えたら止める
 */
export async function drawingsInZip(
  file: ArrayBuffer | Blob, maxBytes: number, formats: readonly string[] = ['jww', 'dxf', 'sfc', 'p21'],
): Promise<ZipEntry[]> {
  const src = bytesOf(file);
  const out: ZipEntry[] = [];
  for (const e of (await readDir(src)).list) {
    const path = decodeName(e.raw);
    const name = path.split(/[/\\]/).pop() ?? '';
    // Mac で作った ZIP の付け足し（__MACOSX/ や ._ で始まるもの）は図面ではない
    const ext = /\.([^.]+)$/.exec(name)?.[1]?.toLowerCase() ?? '';
    if (!formats.includes(ext) || name.startsWith('._') || /(^|[/\\])__MACOSX[/\\]/.test(path)) continue;
    if (e.flags & 1) throw new Error('パスワード付きの ZIP には対応していません');
    if (e.method !== 0 && e.method !== 8) throw new Error('この ZIP の圧縮方式には対応していません');
    if (e.usize > maxBytes) throw new Error('ZIP の中の図面が大きすぎます');
    const { at } = await dataStart(src, e);
    if (at + e.csize > src.size) throw new Error('ZIP が途中で切れています');
    out.push({ name, size: e.usize, extract: () => unpack(src, e, at) });
  }
  return out;
}

/** 1 ファイル分を取り出す（圧縮なしなら、そのまま写す） */
export async function unpack(src: Bytes, e: DirEntry, at: number): Promise<ArrayBuffer> {
  if (e.method !== 0) return inflate(src, at, e.csize, e.usize);
  const d = await src.read(at, at + e.csize);
  return d.byteOffset === 0 && d.length === d.buffer.byteLength ? d.buffer : d.slice().buffer;
}

/** 展開の流れに一度に渡す圧縮データの大きさ */
const FEED = 1 << 20;

/** deflate を展開する。記録された大きさを超えたらそこで止める。圧縮データは丸ごと複製せずに少しずつ流し込む */
async function inflate(src: Bytes, at: number, csize: number, size: number): Promise<ArrayBuffer> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('この端末では ZIP を展開できません（iOS 16.4 以降が必要です）');
  }
  const stream = new DecompressionStream('deflate-raw');
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  // 書き込みは読み出しと並べて進める（読み出しを待たずに全部書こうとすると、流れが詰まって止まる）
  const feeding = (async () => {
    for (let i = 0; i < csize; i += FEED) {
      await writer.ready;
      await writer.write(await src.read(at + i, at + Math.min(csize, i + FEED)));
    }
    await writer.close();
  })();
  // 書き込みの側で失敗したら（ファイルを読めなかったときなど）流れを止め、下の読み出しの側で知らせる
  feeding.catch((e) => writer.abort(e).catch(() => {}));
  const out = new Uint8Array(size);
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (n + value.length > size) {
      await reader.cancel();
      throw new Error('ZIP を展開できませんでした');
    }
    out.set(value, n);
    n += value.length;
  }
  await feeding;
  if (n !== size) throw new Error('ZIP を展開できませんでした');
  return out.buffer;
}

/**
 * ファイル名を読む。UTF-8 として読めなければ Shift_JIS とみなす
 * （Windows で作った ZIP は日本語の名前を Shift_JIS で入れることが多く、UTF-8 の印も付けない）
 */
function decodeName(b: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(b);
  } catch {
    return new TextDecoder('shift_jis').decode(b);
  }
}
