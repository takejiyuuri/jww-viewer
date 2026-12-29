/**
 * できたファイルを相手に渡す。iPhone・iPad は iOS の共有の画面（@capacitor/share）、Web 版はブラウザの共有か、ファイルとして保存。
 * 相手にちゃんと届いたかは、ここでは分からない（分かるのは、共有の画面が最後まで進んだかだけ）
 */
import { isNative } from '../native.ts';

/** done：共有の画面が最後まで進んだ／cancel：利用者がやめた／tap：もう一度押してもらう必要がある（ブラウザの決まり） */
export type Sent = 'done' | 'cancel' | 'tap';

/** iPhone の共有の画面に渡すファイルを置く所（アプリの中の一時の置き場）。次に渡すときと、起動したときに片付ける */
const FOLDER = 'Share';
/** 1 度に書く大きさ。大きい図面を丸ごと文字に直すと、メモリが何倍も要るため（3 の倍数） */
const PART = 3 << 20;

export const asFile = (data: Blob | ArrayBuffer, name: string): File => new File([data], name, { type: /\.zip$/i.test(name) ? 'application/zip' : 'application/octet-stream' });

/** ブラウザの共有で、このファイルを渡せるか */
export function webCanShare(name: string): boolean {
  try {
    return !isNative && typeof navigator.canShare === 'function' && navigator.canShare({ files: [asFile(new ArrayBuffer(1), name)] });
  } catch {
    return false;
  }
}

export async function webShare(file: File): Promise<Sent> {
  try {
    await navigator.share({ files: [file] });
    return 'done';
  } catch (e) {
    const name = (e as { name?: string }).name;
    if (name === 'AbortError') return 'cancel';
    if (name === 'NotAllowedError') return 'tap';
    throw e;
  }
}

export function download(file: File): void {
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = file.name;
  document.body.append(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** ファイルの読み書き（検査で差し替えられるように、使う分だけ） */
export interface ShareFiles {
  clear(): Promise<void>;
  /** 最初の 1 回は作り、2 回目からは後ろに足す。返すのはファイルの場所 */
  put(name: string, base64: string, first: boolean): Promise<string | null>;
  share(uri: string): Promise<void>;
}

export async function shareFiles(): Promise<ShareFiles> {
  const [{ Filesystem, Directory }, { Share }] = await Promise.all([import('@capacitor/filesystem'), import('@capacitor/share')]);
  const directory = Directory.Cache;
  return {
    clear: () => Filesystem.rmdir({ path: FOLDER, directory, recursive: true }),
    put: async (name, data, first) => {
      const path = `${FOLDER}/${name}`;
      if (!first) {
        await Filesystem.appendFile({ path, data, directory });
        return null;
      }
      return (await Filesystem.writeFile({ path, data, directory, recursive: true })).uri;
    },
    share: async (uri) => { await Share.share({ files: [uri] }); },
  };
}

/** 前に渡したファイルが残っていれば片付ける */
export async function clearShared(ops?: ShareFiles): Promise<void> {
  if (!isNative && !ops) return;
  // 無ければ失敗するが、それでよい
  await (ops ?? await shareFiles()).clear().catch(() => {});
}

function base64(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}

/** iPhone・iPad の共有の画面を出す。ファイルは少しずつ書く。progress は書き終えた割合 */
export async function nativeShare(data: Blob, name: string, progress: (rate: number) => void, cancelled: () => boolean, ops?: ShareFiles): Promise<Sent> {
  const f = ops ?? await shareFiles();
  await f.clear().catch(() => {});
  let uri = '';
  for (let i = 0; i === 0 || i < data.size; i += PART) {
    if (cancelled()) {
      await f.clear().catch(() => {});
      return 'cancel';
    }
    const part = new Uint8Array(await data.slice(i, i + PART).arrayBuffer());
    uri = await f.put(name, base64(part), i === 0) ?? uri;
    progress(Math.min(1, (i + PART) / Math.max(1, data.size)));
  }
  try {
    await f.share(uri);
    return 'done';
  } catch (e) {
    if (/cancel/i.test(String((e as { message?: string }).message ?? e))) return 'cancel';
    throw e;
  }
}
