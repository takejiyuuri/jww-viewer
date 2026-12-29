/** ZIP を作る（渡すファイル用）。圧縮は端末の CompressionStream に任せ、無ければ（iOS 16.3 以前）圧縮せずに入れる */

const T = (() => {
  // 4 バイトずつ進める表（1 バイトずつの約 3 倍速い。100MB の図面で待たせないように）
  const t = Array.from({ length: 4 }, () => new Uint32Array(256));
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
    t[0][i] = c;
  }
  for (let i = 0; i < 256; i++) for (let k = 1; k < 4; k++) t[k][i] = (t[k - 1][i] >>> 8) ^ t[0][t[k - 1][i] & 255];
  return t;
})();

/** CRC-32。続きを計算するときは前の結果を prev に渡す */
export function crc32(d: Uint8Array, prev = 0): number {
  const [t0, t1, t2, t3] = T;
  let c = ~prev;
  let i = 0;
  for (const n = d.length - 3; i < n; i += 4) {
    c ^= d[i] | (d[i + 1] << 8) | (d[i + 2] << 16) | (d[i + 3] << 24);
    c = t3[c & 255] ^ t2[(c >>> 8) & 255] ^ t1[(c >>> 16) & 255] ^ t0[c >>> 24];
  }
  for (; i < d.length; i++) c = t0[(c ^ d[i]) & 255] ^ (c >>> 8);
  return ~c >>> 0;
}

export interface ZipFile {
  name: string;
  data: Uint8Array<ArrayBuffer>;
}

const FEED = 1 << 20;

/** 途中でやめたとき */
export class Cancelled extends Error {}

async function deflate(data: Uint8Array<ArrayBuffer>, step: (n: number) => void): Promise<Uint8Array<ArrayBuffer>[] | null> {
  if (typeof CompressionStream === 'undefined') return null;
  const s = new CompressionStream('deflate-raw');
  const w = s.writable.getWriter();
  const feeding = (async () => {
    for (let i = 0; i < data.length; i += FEED) {
      await w.ready;
      const part = data.subarray(i, i + FEED);
      step(part.length);
      await w.write(part);
    }
    await w.close();
  })();
  // 渡す側でやめた・失敗したら、流れを止める（読み出しが待ち続けないように）
  feeding.catch((e) => w.abort(e).catch(() => {}));
  const out: Uint8Array<ArrayBuffer>[] = [];
  const r = s.readable.getReader();
  try {
    for (;;) {
      const x = await r.read();
      if (x.done) break;
      out.push(x.value as Uint8Array<ArrayBuffer>);
    }
  } catch (e) {
    // 止めた元の理由（Cancelled など）があれば、そちらを投げる
    await feeding;
    throw e;
  }
  await feeding;
  return out;
}

/** ファイルを ZIP にまとめる。progress は 0〜1。cancelled が true を返したら Cancelled を投げる */
export async function makeZip(
  files: readonly ZipFile[], progress: (rate: number) => void = () => {}, cancelled: () => boolean = () => false,
): Promise<Blob> {
  const total = files.reduce((n, f) => n + f.data.length, 0) || 1;
  let done = 0;
  const step = (n: number): void => {
    if (cancelled()) throw new Cancelled();
    done += n;
    progress(done / total);
  };
  const now = new Date();
  const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const parts: BlobPart[] = [];
  const dir: Uint8Array<ArrayBuffer>[] = [];
  let at = 0;
  for (const f of files) {
    const name = new TextEncoder().encode(f.name);
    const packed = await deflate(f.data, step);
    if (!packed) step(f.data.length);
    const small = packed ? packed.reduce((n, b) => n + b.length, 0) : Infinity;
    const use = small < f.data.length;
    const size = use ? small : f.data.length;
    // 見出しの同じ所：必要な版 2.0・名前は UTF-8・圧縮の方法・日時・確かめの数・大きさ・名前の長さ
    const same = new DataView(new ArrayBuffer(26));
    [[0, 20], [2, 0x0800], [4, use ? 8 : 0], [6, time], [8, date], [22, name.length], [24, 0]].forEach(([o, v]) => same.setUint16(o, v, true));
    [[10, crc32(f.data)], [14, size], [18, f.data.length]].forEach(([o, v]) => same.setUint32(o, v, true));
    const local = new Uint8Array(30 + name.length);
    local.set([0x50, 0x4b, 3, 4]);
    local.set(new Uint8Array(same.buffer), 4);
    local.set(name, 30);
    const d = new Uint8Array(46 + name.length);
    d.set([0x50, 0x4b, 1, 2, 20, 0]);
    d.set(new Uint8Array(same.buffer), 6);
    new DataView(d.buffer).setUint32(42, at, true);
    d.set(name, 46);
    dir.push(d);
    parts.push(local, ...(use ? packed! : [f.data]));
    at += local.length + size;
  }
  const dirSize = dir.reduce((n, d) => n + d.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  [[0, 0x06054b50], [12, dirSize], [16, at]].forEach(([o, v]) => end.setUint32(o, v, true));
  [[8, files.length], [10, files.length]].forEach(([o, v]) => end.setUint16(o, v, true));
  return new Blob([...parts, ...dir, end.buffer as ArrayBuffer], { type: 'application/zip' });
}
