/**
 * 見本の図面を読み出す。.jww をそのまま置けない配信先（試用のページなど）には、
 * 同じ中身を base64 の文字にした ruishin-sample.jww.txt を置くので、無ければそちらを読む
 */
export async function fetchSample(): Promise<ArrayBuffer> {
  const base = import.meta.env.BASE_URL;
  const res = await fetch(`${base}ruishin-sample.jww`).catch(() => null);
  // 無いファイルに最初の画面（HTML）を返す配信先もあるので、中身が図面かどうかで決める
  if (res?.ok) {
    const buf = await res.arrayBuffer();
    if (new TextDecoder().decode(new Uint8Array(buf, 0, Math.min(8, buf.byteLength))) === 'JwwData.') return buf;
  }
  const txt = await fetch(`${base}ruishin-sample.jww.txt`);
  if (!txt.ok) throw new Error(String(txt.status));
  const bin = atob((await txt.text()).trim());
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}
