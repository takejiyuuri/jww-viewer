/**
 * 計測の記録を残す試作の入口（既定は切）。
 * 入るのは、自動検査・シミュレータの検査で VITE_RECSTORE=on を付けたときだけ。付けないビルドにはこのフォルダの中身は入らない
 */
export const REC_STORE: boolean = import.meta.env.VITE_RECSTORE === 'on';
