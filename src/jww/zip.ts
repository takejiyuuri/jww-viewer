/**
 * ZIP から図面（.jww・.dxf・.sfc・.p21）を取り出す。LINE などは .jww をそのまま送れず、ZIP にして届けるため。
 * 展開はブラウザの DecompressionStream（deflate-raw、iOS 16.4 以降）に任せる。ZIP64・パスワード付きには対応しない
 */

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

/**
 * ZIP の中の図面（拡張子が formats のどれか。既定は .jww・.dxf・.sfc・.p21）を一覧にする（名前は ZIP の並び順）。
 * 図面がなければ空の配列。ここでは展開しない（開くと決めた図面だけを extract で展開する。
 * いくつも入った ZIP で、選ばない図面までメモリに広げないように）。
 * 展開後の大きさが maxBytes を超えるもの（ZIP 爆弾など）は一覧の時点で断り、展開も記録された大きさを超えたら止める
 */
export async function drawingsInZip(
  buffer: ArrayBuffer, maxBytes: number, formats: readonly string[] = ['jww', 'dxf', 'sfc', 'p21'],
): Promise<ZipEntry[]> {
  const bytes = new Uint8Array(buffer);
  const v = new DataView(buffer);
  // 終わりの記録（EOCD）を後ろから探す。後ろにコメント（最大 65535 バイト）が付くことがある
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65535); i--) {
    if (v.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('ZIP の形式が読めません');
  const count = v.getUint16(eocd + 10, true);
  let p = v.getUint32(eocd + 16, true);
  if (count === 0xffff || p === 0xffffffff) throw new Error('この ZIP の形式（ZIP64）には対応していません');

  const out: ZipEntry[] = [];
  for (let k = 0; k < count; k++) {
    if (p + 46 > bytes.length || v.getUint32(p, true) !== 0x02014b50) throw new Error('ZIP の形式が読めません');
    const flags = v.getUint16(p + 8, true);
    const method = v.getUint16(p + 10, true);
    const csize = v.getUint32(p + 20, true);
    const usize = v.getUint32(p + 24, true);
    const nameLen = v.getUint16(p + 28, true);
    const extraLen = v.getUint16(p + 30, true);
    const commentLen = v.getUint16(p + 32, true);
    const local = v.getUint32(p + 42, true);
    const path = decodeName(bytes.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;

    const name = path.split(/[/\\]/).pop() ?? '';
    // Mac で作った ZIP の付け足し（__MACOSX/ や ._ で始まるもの）は図面ではない
    const ext = /\.([^.]+)$/.exec(name)?.[1]?.toLowerCase() ?? '';
    if (!formats.includes(ext) || name.startsWith('._') || /(^|[/\\])__MACOSX[/\\]/.test(path)) continue;
    if (flags & 1) throw new Error('パスワード付きの ZIP には対応していません');
    if (method !== 0 && method !== 8) throw new Error('この ZIP の圧縮方式には対応していません');
    if (usize > maxBytes) throw new Error('ZIP の中の図面が大きすぎます');

    if (local + 30 > bytes.length || v.getUint32(local, true) !== 0x04034b50) throw new Error('ZIP の形式が読めません');
    const start = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
    const data = bytes.subarray(start, start + csize);
    if (data.length !== csize) throw new Error('ZIP が途中で切れています');
    out.push({ name, size: usize, extract: () => (method === 0 ? Promise.resolve(data.slice().buffer) : inflate(data, usize, name.includes('旧展開') || name.includes('全部旧'))) });
  }
  return out;
}

/** 展開の流れに一度に渡す圧縮データの大きさ */
const FEED = 1 << 20;

/** deflate を展開する。記録された大きさを超えたらそこで止める。圧縮データは複製せずに少しずつ流し込む */
async function inflate(data: Uint8Array<ArrayBuffer>, size: number, old = false): Promise<ArrayBuffer> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('この端末では ZIP を展開できません（iOS 16.4 以降が必要です）');
  }
  if (old) return inflateOld(data, size);
  const stream = new DecompressionStream('deflate-raw');
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  // 書き込みは読み出しと並べて進める（読み出しを待たずに全部書こうとすると、流れが詰まって止まる）
  const feeding = (async () => {
    for (let i = 0; i < data.length; i += FEED) {
      await writer.ready;
      await writer.write(data.subarray(i, i + FEED));
    }
    await writer.close();
  })();
  // 読み出し側で止めたときの書き込みの失敗は、下の読み出しの側で知らせる
  feeding.catch(() => {});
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

/** 調べる用の版：改善前の展開（圧縮データを複製して、まとめて流す） */
async function inflateOld(data: Uint8Array, size: number): Promise<ArrayBuffer> {
  const reader = new Blob([data.slice()]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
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
  if (n !== size) throw new Error('ZIP を展開できませんでした');
  return out.buffer;
}
