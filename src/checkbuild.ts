/**
 * 確かめ用の版（TestFlight の内部テスターだけに配る版）か。
 * true のときだけ、図面情報のいちばん下に「確かめ用」の欄（処理の段階の記録のコピー・GPU の精度検査）を出す。
 * ふだんの版（App Store に出す版）は false のまま。確かめ用の版のブランチでだけ true にする。
 * 開発中（npm run dev と e2e）は ?check を付けると出せる（本番の build では消える）
 */
export const CHECK_BUILD = false;

export const CHECK_SCREEN: boolean = CHECK_BUILD
  || (import.meta.env.DEV && new URLSearchParams(location.search).has('check'));
