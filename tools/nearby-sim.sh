#!/bin/bash
# 「近くのミテハカールへ」を、シミュレーター 2 台（iPhone と iPad）の間で、本物の橋渡しと通信の部品で確かめる
# （.github/workflows/nearby.yml が動かす）。先に VITE_NEARSIM=on の Web を入れた App.app をシミュレーター向けに作っておくこと。
#   1 画面から送る（iPhone → iPad）：見本の図面と記録 3 件。6 桁が 2 台で同じか・同意・届いた中身を見る
#   2 画面から送る（iPad → iPhone）：6 桁のあと・「受け取る」の前に、受け取る側を強制終了。開き直すと、もう一度聞かれるか
#   3 大きなデータ（iPhone → iPad）：受け取っている途中で、受け取る側を強制終了。開き直して続きから
#   4 大きなデータ：送っている途中で、送る側を強制終了。開き直して続きから（I-150 の順番）
#   5 大きなデータ：送っている途中で、受け取る側・送る側を代わる代わるほかのアプリに切り替えて戻す
# 出力：nearsim/ に結果の JSON・起きたことの記録・画面の写し。シミュレーターどうしなので、電波（直接の道）・許可の窓・速さは確かめられない
set -uo pipefail
BUNDLE=io.github.takejiyuuri.mitehakaru
APP=${SIM_APP:-build/derived/Build/Products/Debug-iphonesimulator/App.app}
OUT=${SIM_OUT:-nearsim}
CHUNKS=${SIM_CHUNKS:-75}   # 品 1 つ＝4MB × この数。品は 2 つ
ITEM_MB=$((CHUNKS * 4))
mkdir -p "$OUT"

pick() { xcrun simctl list devices available -j | python3 -c '
import json, sys
want = sys.argv[1]
best = None
for rt, devs in json.load(sys.stdin)["devices"].items():
    if "iOS" not in rt: continue
    ver = [int(x) for x in rt.rsplit("iOS-", 1)[-1].split("-") if x.isdigit()]
    for d in devs:
        if not d["name"].startswith(want): continue
        rank = (ver, "mini" in d["name"] or "Pro Max" in d["name"])
        if best is None or rank > best[0]: best = (rank, d["udid"], d["name"], rt)
if best: print(best[1]); print(best[2:], file=sys.stderr)' "$1"; }
A=$(pick iPhone); B=$(pick iPad)
[ -z "$A" ] || [ -z "$B" ] && { echo "シミュレーターが 2 台そろいません"; exit 1; }
for U in "$A" "$B"; do xcrun simctl boot "$U" 2>/dev/null || true; done
xcrun simctl bootstatus "$A" -b; xcrun simctl bootstatus "$B" -b

DA=; DB=
fresh() { # アプリを入れ直す（前の回の図面・記録・送りかけを残さない）
  for U in "$A" "$B"; do xcrun simctl terminate "$U" "$BUNDLE" 2>/dev/null; xcrun simctl uninstall "$U" "$BUNDLE" 2>/dev/null; xcrun simctl install "$U" "$APP"; done
  DA=$(xcrun simctl get_app_container "$A" "$BUNDLE" data); DB=$(xcrun simctl get_app_container "$B" "$BUNDLE" data)
  mkdir -p "$DA/Documents" "$DB/Documents"
}
launch() { printf '%s' "$3" > "$2/Documents/nearsim-mode.txt"; xcrun simctl launch "$1" "$BUNDLE" | awk '{print $NF}'; }
stop() { kill -9 "$1" 2>/dev/null; sleep 0.6; }
result() { for _ in $(seq "$3"); do [ -s "$1/Documents/nearsim-$2.json" ] && return 0; sleep 1; done; echo "== $2 の結果が来ません"; return 1; }
shots() { xcrun simctl io "$A" screenshot "$OUT/$1-iphone.png" >/dev/null 2>&1; xcrun simctl io "$B" screenshot "$OUT/$1-ipad.png" >/dev/null 2>&1; }
keep() { # $1 番号。結果と記録を残して、次の回のために結果を消す
  for f in "$DA"/Documents/nearsim-*.json; do [ -e "$f" ] && cp "$f" "$OUT/$1-iphone-$(basename "$f" | sed 's/^nearsim-//')"; done
  for f in "$DB"/Documents/nearsim-*.json; do [ -e "$f" ] && cp "$f" "$OUT/$1-ipad-$(basename "$f" | sed 's/^nearsim-//')"; done
  cp "$DA/Documents/nearsim-log.txt" "$OUT/$1-iphone-log.txt" 2>/dev/null; cp "$DB/Documents/nearsim-log.txt" "$OUT/$1-ipad-log.txt" 2>/dev/null
  rm -f "$DA"/Documents/nearsim-*.json "$DB"/Documents/nearsim-*.json "$DA"/Documents/nearsim-log.txt "$DB"/Documents/nearsim-log.txt
}
# 受け取る側の置き場に届いている量（MB）。$1＝受け取る側のデータの場所
got() { du -sk "$1/Library/Nearby/in" 2>/dev/null | awk '{print int($1/1024)}'; }
# 届いている量が $2 MB を超えるまで待つ（$3 秒まで）。超えたら 0
grown() { for _ in $(seq $(( $3 * 50 ))); do [ "$(got "$1")" -ge "$2" ] 2>/dev/null && return 0; sleep 0.02; done; return 1; }
# 届いたファイル（$1＝受け取る側のデータの場所）が、決まった模様と同じか
same() { python3 - "$1/Library/Nearby/in/done" "$CHUNKS" <<'PY'
import hashlib, os, sys
root, n = sys.argv[1], int(sys.argv[2])
one = bytes(((i * 31 + (i >> 8) * 17 + 7) & 0xff) for i in range(4 << 20))
want = hashlib.sha256()
for _ in range(n): want.update(one)
want = want.hexdigest()
dirs = [d for d in sorted(os.listdir(root)) if os.path.isdir(os.path.join(root, d))] if os.path.isdir(root) else []
ok = len(dirs) == 1
for d in dirs:
    for name in ('0', '1'):
        h = hashlib.sha256()
        try:
            with open(os.path.join(root, d, name), 'rb') as f:
                for part in iter(lambda: f.read(1 << 20), b''): h.update(part)
            good = h.hexdigest() == want
        except OSError as e:
            good = False; print('  読めない', name, e)
        print('  届いたファイル', d[:8], name, os.path.getsize(os.path.join(root, d, name)) if os.path.exists(os.path.join(root, d, name)) else '-', '同じ' if good else '違う')
        ok = ok and good
print('SAME' if ok else 'DIFFERENT', len(dirs))
sys.exit(0 if ok else 1)
PY
}
leftover() { # 送りかけ・受け取りかけ・作りかけの残り（MB と数）
  echo "  送る側の置き場 $(du -sk "$1/Library/Nearby/out" 2>/dev/null | awk '{print int($1/1024)}')MB／受け取る側の置き場 $(du -sk "$2/Library/Nearby/in" 2>/dev/null | awk '{print int($1/1024)}')MB"
}
NOTES="$OUT/notes.txt"; : > "$NOTES"
say() { echo "$*" | tee -a "$NOTES"; }

say "== 1 画面から送る（iPhone → iPad）"
fresh
PB=$(launch "$B" "$DB" ui-recv); sleep 8
PA=$(launch "$A" "$DA" ui-send)
result "$DA" ui-send 240; result "$DB" ui-recv 120; sleep 1; shots 1
stop "$PA"; stop "$PB"; keep 1

say "== 2 画面から送る（iPad → iPhone）。6 桁のあと・「受け取る」の前に、受け取る側を強制終了"
fresh
PA=$(launch "$A" "$DA" ui-recv-hold); sleep 8
PB=$(launch "$B" "$DB" ui-send)
if result "$DA" ui-recv-hold 240; then
  shots 2a
  say "  受け取る側（iPhone）を強制終了。届いている量 $(got "$DA")MB"
  stop "$PA"; sleep 2
  PA=$(launch "$A" "$DA" ui-recv)
  result "$DB" ui-send 240; result "$DA" ui-recv 120; sleep 1; shots 2b
fi
stop "$PA"; stop "$PB"; keep 2

big() { # $1 番号 $2 説明 $3 途中ですること（関数の名前）
  say "== $1 大きなデータ ${ITEM_MB}MB × 2（iPhone → iPad）。$2"
  fresh
  PB=$(launch "$B" "$DB" big-recv); sleep 6
  PA=$(launch "$A" "$DA" "big-send:$CHUNKS")
  if result "$DA" big-send-digits 400; then
    "$3"
    result "$DA" big-send 600; result "$DB" big-recv 300
  fi
  shots "$1"
  say "$(same "$DB")"
  say "$(leftover "$DA" "$DB")"
  stop "$PA"; stop "$PB"; keep "$1"
}
kill_receiver() {
  if grown "$DB" 80 120; then
    say "  受け取る側（iPad）を強制終了。届いている量 $(got "$DB")MB／$((ITEM_MB * 2))MB"
    stop "$PB"; sleep 2
    PB=$(launch "$B" "$DB" big-recv)
  else say "  途中で止められなかった（届いている量 $(got "$DB")MB）"; fi
}
kill_sender() {
  if grown "$DB" 80 120; then
    say "  送る側（iPhone）を強制終了。届いている量 $(got "$DB")MB／$((ITEM_MB * 2))MB"
    stop "$PA"; sleep 2
    PA=$(launch "$A" "$DA" "big-send:$CHUNKS")
  else say "  途中で止められなかった（届いている量 $(got "$DB")MB）"; fi
}
switch_apps() { # ほかのアプリ（設定）を前に出して、戻す。受け取る側・送る側を代わる代わる
  local n=0
  for side in B A B A; do
    [ -s "$DB/Documents/nearsim-big-recv.json" ] && break
    grown "$DB" $(( $(got "$DB") + 30 )) 60 || break
    local at; at=$(got "$DB")
    if [ "$side" = B ]; then xcrun simctl launch "$B" com.apple.Preferences >/dev/null; else xcrun simctl launch "$A" com.apple.Preferences >/dev/null; fi
    sleep 3
    local held; held=$(got "$DB")
    sleep 2
    say "  $([ "$side" = B ] && echo 受け取る側 || echo 送る側)をほかのアプリに切り替えた。切り替えた時 ${at}MB、3 秒後 ${held}MB、5 秒後 $(got "$DB")MB／$((ITEM_MB * 2))MB"
    if [ "$side" = B ]; then xcrun simctl launch "$B" "$BUNDLE" >/dev/null; else xcrun simctl launch "$A" "$BUNDLE" >/dev/null; fi
    n=$((n + 1))
  done
  say "  切り替えた回数 $n"
}
big 3 "受け取っている途中で、受け取る側を強制終了 → 開き直して続きから" kill_receiver
big 4 "送っている途中で、送る側を強制終了 → 開き直して続きから" kill_sender
big 5 "送っている途中で、ほかのアプリに切り替えて戻す（受け取る側・送る側を代わる代わる）" switch_apps

xcrun simctl shutdown "$A" || true; xcrun simctl shutdown "$B" || true

python3 - "$OUT" <<'PY'
import json, os, re, sys
o = sys.argv[1]
def j(n):
    try: return json.load(open(f'{o}/{n}.json'))
    except Exception as e: return {'error': f'結果が無い {e}'}
def log(n):
    try: return [json.loads(x) for x in open(f'{o}/{n}-log.txt') if x.strip()]
    except Exception: return []
notes = open(f'{o}/notes.txt').read()
bad = 0
def check(name, ok, info=''):
    global bad
    bad += not ok
    print('ok:' if ok else 'NG:', name, '' if ok else json.dumps(info, ensure_ascii=False)[:1500])
digits = lambda s: re.fullmatch(r'\d{3} \d{3}', s or '') is not None

s, r = j('1-iphone-ui-send'), j('1-ipad-ui-recv')
print(json.dumps([s, r], ensure_ascii=False)[:3000])
check('1 iPhone → iPad：2 台に同じ 6 桁が出た', digits(s.get('digits')) and s.get('digits') == r.get('digits'), [s.get('digits'), r.get('digits')])
check('1 受け取る側に、届くもの（図面の名前・記録 3 件）を見せた', '計測の記録 3件' in r.get('offer', '') and '.jww' in r.get('offer', ''), r.get('offer'))
check('1 送る側「送れました」。受け取る側に図面が開き、同じ 3 件が入った（もう一度は聞かれない）', s.get('result') == '送れました' and [x['value'] for x in r.get('records', [])] == [x['value'] for x in s.get('mine', [])] and len(r.get('records', [])) == 3 and r.get('reconfirmed') is False, [s.get('result'), r.get('records'), s.get('mine'), r.get('reconfirmed')])
check('1 終わったあと、置き場に何も残らない', not (r.get('status') or {}).get('kept') and not (r.get('status') or {}).get('arrived'), r.get('status'))
print('  1 で見えた道：送る側', s.get('paths'), '受け取る側', r.get('paths'), '／状態：', s.get('states'), r.get('states'))

h, s, r = j('2-iphone-ui-recv-hold'), j('2-ipad-ui-send'), j('2-iphone-ui-recv')
print(json.dumps([h, s, r], ensure_ascii=False)[:3000])
check('2 iPad → iPhone：2 台に同じ 6 桁が出た。届くものを見せた所で、まだ何も入っていない', digits(h.get('digits')) and h.get('digits') == s.get('digits') and h.get('held') is True and h.get('records') == [] and h.get('scene') is False, h)
check('2 開き直した受け取る側に、もう一度「受け取る」を聞いた（6 桁は聞き直さない）', '計測の記録 3件' in r.get('offer', '') and r.get('digits') == '', [r.get('offer'), r.get('digits')])
check('2 送る側「送れました」。受け取る側に同じ 3 件が入った', s.get('result') == '送れました' and [x['value'] for x in r.get('records', [])] == [x['value'] for x in s.get('mine', [])] and len(r.get('records', [])) == 3, [s.get('result'), r.get('records'), s.get('mine'), s.get('states')])

def big(n, what, need):
    s, r = j(f'{n}-iphone-big-send'), j(f'{n}-ipad-big-recv')
    ls, lr = log(f'{n}-iphone'), log(f'{n}-ipad')
    part = notes.split(f'== {n} ')[1].split('== ')[0] if f'== {n} ' in notes else ''
    print(f'--- {n}'); print(part.strip())
    print('  送る側の流れ：', ' '.join(str(x.get('state') or x.get('type') or x.get('start') or x.get('say') or '') for x in ls if x.get('type') != 'progress')[:1200])
    print('  受け取る側の流れ：', ' '.join((str(x.get('type')) + (f":{x.get('got')}" if x.get('type') == 'receiving' else '')) if x.get('type') else str(x.get('start') or x.get('say') or '') for x in lr if x.get('type') != 'progress')[:1200])
    check(f'{n} {what}：送る側は「届いた」、受け取る側は受け取り済み', s.get('done') is True and r.get('arrived') is True, [s.get('error'), r.get('error'), s.get('log', [])[-6:], r.get('log', [])[-6:]])
    check(f'{n} 届いた 2 つのファイルが、送ったものと 1 バイトも違わない', 'SAME 1' in part, part)
    check(f'{n} 6 桁は 1 回だけ。同意も 1 回だけ', sum(x.get('type') == 'digits' for x in ls) == 1 and sum(x.get('type') == 'offer' for x in lr) == 1, [sum(x.get('type') == 'digits' for x in ls), sum(x.get('type') == 'offer' for x in lr)])
    check(f'{n} 送り終えたあと、送る側の置き場は空', not (s.get('status') or {}).get('pending'), (s.get('status') or {}).get('pending'))
    if need: check(f'{n} {need[0]}', need[1](s, r, ls, lr, part), [part, [x for x in lr if x.get('type') == 'receiving']])
    return s, r, ls, lr, part
mid = lambda part: '強制終了。届いている量' in part
cont = lambda lr: any(x.get('type') == 'receiving' and x.get('got', 0) > 0 for x in lr)
big(3, '受け取る側を強制終了', ('途中で強制終了でき、開き直したあとは届いた所から続きを受け取った（最初からではない）', lambda s, r, ls, lr, part: mid(part) and r.get('resumed') is True and cont(lr)))
big(4, '送る側を強制終了', ('途中で強制終了でき、開き直した送る側は送りかけを見つけて、届いた所から続きを送った', lambda s, r, ls, lr, part: mid(part) and s.get('resumed') is True and cont(lr)))
s, r, ls, lr, part = big(5, 'ほかのアプリに切り替えて戻す', None)
n = int((re.search(r'切り替えた回数 (\d+)', part) or [0, 0])[1])
print(f'  5：切り替えた回数 {n}、続きから受け取った回数 {sum(x.get("type") == "receiving" and x.get("got", 0) > 0 for x in lr)}、「休みます」が相手に届いた回数 送る側 {sum(x.get("type") == "peerPaused" for x in ls)}・受け取る側 {sum(x.get("type") == "peerPaused" for x in lr)}')
check('5 送っている途中で 1 回以上切り替えられ、戻ったあと続きから受け取った', n >= 1 and cont(lr), [n, [x for x in lr if x.get('type') in ('receiving', 'peerPaused', 'lost')]])
print('NG', bad) if bad else print('全部 OK')
sys.exit(1 if bad else 0)
PY
