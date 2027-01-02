#!/bin/bash
# 「近くのミテハカールへ」を、シミュレーターの中の本体のアプリ（本物の橋渡しと通信の部品）と、
# Mac の上の相手役（tools/linkpeer。同じ通信の部品）との間で確かめる（.github/workflows/nearby.yml が動かす）。
# クラウドの Mac は、シミュレーターを 2 台同時に動かすと重すぎてアプリを入れる所で止まるので、シミュレーターは 1 台だけ使う。
# 先に、VITE_NEARSIM=on の Web を入れた App.app（シミュレーター向け）と、相手役 linkpeer を作っておくこと。
#   1 アプリが画面から送る → 相手役が受け取る：見本の図面と記録 3 件。6 桁が両方で同じか
#   2 相手役が送る（1 で受け取ったものをそのまま）→ アプリが画面から受け取る：同意・届いた中身
#   3 相手役が送る → アプリ：6 桁のあと・「受け取る」の前にアプリを強制終了。開き直すと、もう一度聞かれるか
#   4 大きなデータ：アプリが送る → 相手役。途中で相手役（受け取る側）を強制終了 → 続きから。つづけてアプリ（送る側）を強制終了 → 続きから（I-150 の順番）
#   5 大きなデータ：相手役が送る → アプリ。途中でアプリ（受け取る側）を強制終了 → 続きから。つづけて相手役（送る側）を強制終了 → 続きから
#   6 相手役が送る → アプリ。アプリをほかのアプリ（設定）に切り替えている間は近くから見えず、戻ると受け取る
#   7 アプリが送る → 相手役。相手役が「受け取る」を押す前に、アプリをほかのアプリに切り替えて戻す（「休みます」が届くか・同意をもう一度聞くか）
#   （大きなデータは同じ Mac の中では 5 秒ほどで届いてしまい、送っている最中の切り替えは間に合わない。実機で確かめる）
# 出力：nearsim/ に結果の JSON・起きたことの記録・画面の写し。同じ Mac の中なので、電波（直接の道）・許可の窓・速さは確かめられない
set -uo pipefail
BUNDLE=io.github.takejiyuuri.mitehakaru
APP=${SIM_APP:-build/derived/Build/Products/Debug-iphonesimulator/App.app}
PEER=${SIM_PEER:-tools/linkpeer/.build/release/linkpeer}
OUT=${SIM_OUT:-nearsim}
CHUNKS=${SIM_CHUNKS:-75}   # 品 1 つ＝4MB × この数。品は 2 つ
ITEM_MB=$((CHUNKS * 4))
W=$(mktemp -d)             # 相手役の置き場
mkdir -p "$OUT"
NOTES="$OUT/notes.txt"; : > "$NOTES"
T0=$(date +%s)
say() { echo "[$(( $(date +%s) - T0 ))秒] $*" | tee -a "$NOTES"; }

# 決まった秒数で終わらない simctl は止める（1 つが止まって、全体が待ち続けないように）
sim() { local sec=$1; shift; perl -e 'alarm shift; exec @ARGV' "$sec" xcrun simctl "$@"; }
A=$(xcrun simctl list devices available -j | python3 -c '
import json, re, sys
best = None
for rt, devs in json.load(sys.stdin)["devices"].items():
    m = re.search(r"\.iOS-(\d+)-(\d+)$", rt)   # 機種専用の特別な版は使わない
    if not m: continue
    ver = (int(m.group(1)), int(m.group(2)))
    for d in devs:
        if not d["name"].startswith("iPhone"): continue
        rank = (re.fullmatch(r"iPhone \d+ Pro", d["name"]) is not None, ver)
        if best is None or rank > best[0]: best = (rank, d["udid"], d["name"], rt)
if best: print(best[1]); print(best[2:], file=sys.stderr)')
[ -z "$A" ] && { echo "シミュレーターがありません"; exit 1; }
[ -x "$PEER" ] || { echo "相手役がありません $PEER"; exit 1; }
echo "Mac の芯の数とメモリ：$(sysctl -n hw.ncpu hw.memsize 2>/dev/null | tr '\n' ' ')"
trap 'kill -9 $(jobs -p) 2>/dev/null; xcrun simctl shutdown "$A" >/dev/null 2>&1' EXIT
sim 900 boot "$A" 2>/dev/null || true
sim 900 bootstatus "$A" -b | tail -2
say "起動した"
sim 600 install "$A" "$APP" || { echo "アプリを入れられない"; exit 1; }
DA=$(sim 120 get_app_container "$A" "$BUNDLE" data)
[ -n "$DA" ] || { echo "アプリの置き場が分からない"; exit 1; }
say "アプリを入れた"

PA=
wipe() { # アプリを止めて、前の回の図面・記録・送りかけ・受け取りかけを消す（入れ直すより軽い）
  [ -n "$PA" ] && kill -9 "$PA" 2>/dev/null
  sim 60 terminate "$A" "$BUNDLE" >/dev/null 2>&1
  sleep 1
  local d
  for d in Documents tmp Library/Nearby Library/WebKit Library/Caches Library/NoCloud "Library/Application Support"; do rm -rf "${DA:?}/$d"; done
  mkdir -p "${DA:?}/Documents"
}
launch() { printf '%s' "$1" > "$DA/Documents/nearsim-mode.txt"; PA=$(sim 120 launch "$A" "$BUNDLE" | awk '{print $NF}'); [ -n "$PA" ] || say "  アプリを開けなかった（$1）"; }
stop() { [ -n "$PA" ] && kill -9 "$PA" 2>/dev/null; PA=; sleep 0.6; }
result() { # $1 名前 $2 秒
  for _ in $(seq "$2"); do [ -s "$DA/Documents/nearsim-$1.json" ] && return 0; sleep 1; done
  say "  $1 の結果が来ません。アプリの記録の終わり："; tail -5 "$DA/Documents/nearsim-log.txt" 2>/dev/null | cut -c1-400 | tee -a "$NOTES"; return 1
}
shot() { sim 60 io "$A" screenshot "$OUT/$1.png" >/dev/null 2>&1; }
keep() { # $1 番号。アプリの結果と記録を残して、次の回のために消す
  local f
  for f in "${DA:?}"/Documents/nearsim-*.json; do [ -e "$f" ] && cp "$f" "$OUT/$1-app-$(basename "$f" | sed 's/^nearsim-//')"; done
  [ -e "$DA/Documents/nearsim-log.txt" ] && cat "$DA/Documents/nearsim-log.txt" >> "$OUT/$1-app-log.txt"
  for f in "${DA:?}"/Documents/nearsim-*.json "${DA:?}/Documents/nearsim-log.txt"; do [ -e "$f" ] && rm -f "$f"; done
}
# 相手役。$1 記録の名前、残りは linkpeer に渡す。PP に番号
PP=
peer() { local log=$1; shift; "$PEER" "$@" >> "$OUT/$log.log" 2>> "$OUT/$log.err" & PP=$!; }
peer_stop() { [ -n "$PP" ] && kill -9 "$PP" 2>/dev/null; wait "$PP" 2>/dev/null; PP=; }
peer_wait() { # $1 秒。相手役が終わるのを待つ。0 で終わったら 0
  local c
  for _ in $(seq $(( $1 * 5 ))); do
    if ! kill -0 "$PP" 2>/dev/null; then wait "$PP"; c=$?; [ "$c" = 0 ] || say "  相手役が $c で終わった"; PP=; return "$c"; fi
    sleep 0.2
  done
  say "  相手役が終わらない"; peer_stop; return 1
}
seen() { # $1 記録の名前 $2 探す文字 $3 秒
  for _ in $(seq $(( $3 * 5 ))); do grep -q "$2" "$OUT/$1.log" 2>/dev/null && return 0; sleep 0.2; done
  say "  相手役の記録に $2 が出ない"; tail -3 "$OUT/$1.log" "$OUT/$1.err" 2>/dev/null | cut -c1-300 | tee -a "$NOTES"; return 1
}
mb() { local v; v=$(du -sk "$1" 2>/dev/null | awk '{print int($1/1024)}'); echo "${v:-0}"; }
# $1 の大きさが $2 MB を超えるまで待つ（$3 秒まで）
grown() { for _ in $(seq $(( $3 * 50 ))); do [ "$(mb "$1")" -ge "$2" ] 2>/dev/null && return 0; sleep 0.02; done; return 1; }
SMALL=8                    # 6・7 で使う小さいほう（32MB × 2）
pattern_sha() { python3 - "$1" <<'PY'
import hashlib, sys
one = bytes(((i * 31 + (i >> 8) * 17 + 7) & 0xff) for i in range(4 << 20))
h = hashlib.sha256()
for _ in range(int(sys.argv[1])): h.update(one)
print(h.hexdigest())
PY
}
WANT=$(pattern_sha "$CHUNKS"); WANT_S=$(pattern_sha "$SMALL")
app_same() { # アプリに届いた 2 つのファイルが、決まった模様（$1。無ければ大きいほう）と同じか
  local root="$DA/Library/Nearby/in/done" ok=1 n=0 d f got WANT=${1:-$WANT}
  for d in "$root"/*/; do
    [ -d "$d" ] || continue; n=$((n + 1))
    for f in 0 1; do
      got=$(shasum -a 256 "$d$f" 2>/dev/null | awk '{print $1}')
      [ "$got" = "$WANT" ] || ok=0
      echo "  アプリに届いたファイル $f $(stat -f %z "$d$f" 2>/dev/null) $([ "$got" = "$WANT" ] && echo 同じ || echo 違う)"
    done
  done
  if [ "$ok" = 1 ] && [ "$n" = 1 ]; then echo "APP_SAME"; else echo "APP_DIFFERENT $n"; fi
}

say "== 1 アプリが画面から送る → 相手役が受け取る"
wipe
peer 1-mac recv "$W/m1" --name 田中
seen 1-mac '"opened"' 30
launch ui-send
result ui-send 240 && peer_wait 30; shot 1
stop; keep 1
DONE=$(ls -d "$W"/m1/in/done/*/ 2>/dev/null | head -1)
GO=true
if ! [ -s "$OUT/1-app-ui-send.json" ] || [ -z "$DONE" ]; then
  GO=false
  say "  1 が終わらなかったので、2〜7 は流さない（アプリの記録の終わりを残す）"
  sim 180 spawn "$A" log show --last 8m --style compact --predicate 'process == "App"' 2>/dev/null | tail -300 > "$OUT/1-app-oslog.txt"
fi
peer_stop

if $GO; then
say "== 2 相手役が送る（1 で受け取った図面と記録）→ アプリが画面から受け取る"
wipe
launch ui-recv; sleep 8
peer 2-mac send "$W/m2" --from "$DONE" --name 佐藤
result ui-recv 240 && peer_wait 60; shot 2
stop; keep 2; peer_stop

say "== 3 相手役が送る → アプリ。6 桁のあと・「受け取る」の前に、アプリを強制終了"
wipe
launch ui-recv-hold; sleep 8
peer 3-mac send "$W/m3" --from "$DONE" --name 佐藤
if result ui-recv-hold 240; then
  shot 3a
  say "  アプリ（受け取る側）を強制終了。届いている量 $(mb "$DA/Library/Nearby/in")MB"
  stop; sleep 2
  launch ui-recv
  result ui-recv 240 && peer_wait 120; shot 3b
fi
stop; keep 3; peer_stop

say "== 4 大きなデータ ${ITEM_MB}MB × 2：アプリが送る → 相手役。受け取る側・送る側の順に強制終了"
wipe
peer 4-mac recv "$W/m4" --name 田中
seen 4-mac '"opened"' 30
launch "big-send:$CHUNKS"
if result big-send-digits 400; then
  if grown "$W/m4/in" 80 180; then
    say "  相手役（受け取る側）を強制終了。届いている量 $(mb "$W/m4/in")MB／$((ITEM_MB * 2))MB"
    peer_stop; sleep 2
    peer 4-mac recv "$W/m4" --name 田中
    AT=$(mb "$W/m4/in")
    if grown "$W/m4/in" $((AT + 80)) 240; then
      say "  アプリ（送る側）を強制終了。届いている量 $(mb "$W/m4/in")MB／$((ITEM_MB * 2))MB"
      stop; sleep 2
      launch "big-send:$CHUNKS"
    else say "  2 回目は途中で止められなかった（届いている量 $(mb "$W/m4/in")MB）"; fi
  else say "  途中で止められなかった（届いている量 $(mb "$W/m4/in")MB）"; fi
  result big-send 600 && peer_wait 120
fi
shot 4
say "  アプリの送りかけ $(mb "$DA/Library/Nearby/out")MB／相手役の受け取りかけ $(mb "$W/m4/in/transfers")MB"
stop; keep 4; peer_stop

say "== 5 大きなデータ ${ITEM_MB}MB × 2：相手役が送る → アプリ。受け取る側・送る側の順に強制終了"
wipe
launch big-recv; sleep 8
peer 5-mac send "$W/m5" --pattern "$CHUNKS" --name 佐藤
if result big-recv-digits 400; then
  if grown "$DA/Library/Nearby/in" 80 180; then
    say "  アプリ（受け取る側）を強制終了。届いている量 $(mb "$DA/Library/Nearby/in")MB／$((ITEM_MB * 2))MB"
    stop; sleep 2
    launch big-recv
    AT=$(mb "$DA/Library/Nearby/in")
    if grown "$DA/Library/Nearby/in" $((AT + 80)) 240; then
      say "  相手役（送る側）を強制終了。届いている量 $(mb "$DA/Library/Nearby/in")MB／$((ITEM_MB * 2))MB"
      peer_stop; sleep 2
      peer 5-mac send "$W/m5" --name 佐藤
    else say "  2 回目は途中で止められなかった（届いている量 $(mb "$DA/Library/Nearby/in")MB）"; fi
  else say "  途中で止められなかった（届いている量 $(mb "$DA/Library/Nearby/in")MB）"; fi
  result big-recv 600 && peer_wait 120
fi
shot 5
say "$(app_same)"
say "  アプリの受け取りかけ $(mb "$DA/Library/Nearby/in/transfers")MB／相手役の送りかけ $(mb "$W/m5/out")MB"
stop; keep 5; peer_stop

say "== 6 相手役が送る → アプリ。アプリをほかのアプリ（設定）に切り替えている間は受け取らず、戻ると受け取る"
wipe
launch big-recv
# 見張り役：近くに見えている相手の数を書き続ける。アプリの窓口が見えてから切り替え、見えなくなるまでの秒数を測る
"$PEER" look "$W/m6look" --secs 150 >> "$OUT/6-look.log" 2>> "$OUT/6-look.err" & PL=$!
nowseen() { tail -1 "$OUT/6-look.log" 2>/dev/null | grep -q "\"n\":$1[,}]"; }
for _ in $(seq 150); do nowseen 1 && break; sleep 0.2; done
nowseen 1 && say "  アプリの窓口が、近くから見えた" || say "  アプリの窓口が、近くから見えない"
sleep 2
T0=$(date +%s)
sim 60 launch "$A" com.apple.Preferences >/dev/null
GONE=no
for _ in $(seq 300); do nowseen 0 && { GONE=yes; break; }; sleep 0.2; done
say "  ほかのアプリに切り替えたあと、窓口が近くから見えなくなった：${GONE}（$(( $(date +%s) - T0 )) 秒）"
kill -9 "$PL" 2>/dev/null; wait "$PL" 2>/dev/null
peer 6-mac send "$W/m6" --pattern "$SMALL" --name 佐藤
sleep 10
say "  切り替えている間：相手役が相手を見つけた回数 $(grep -c '"startTo"' "$OUT/6-mac.log" 2>/dev/null)、アプリに届いている量 $(mb "$DA/Library/Nearby/in")MB"
sim 60 launch "$A" "$BUNDLE" >/dev/null
say "  アプリに戻した"
result big-recv 240 && peer_wait 60
shot 6
say "$(app_same "$WANT_S")"
stop; keep 6; peer_stop

say "== 7 アプリが送る → 相手役。相手役が「受け取る」を押す前に、アプリ（送る側）をほかのアプリに切り替えて戻す"
wipe
peer 7-mac recv "$W/m7" --name 田中 --hold 25
seen 7-mac '"opened"' 30
launch "big-send:$SMALL"
if result big-send-digits 240 && seen 7-mac '"offer"' 30; then
  sim 60 launch "$A" com.apple.Preferences >/dev/null; sleep 5
  say "  切り替えている間：相手役に「相手が休んだ」が届いた回数 $(grep -c '"peerPaused"' "$OUT/7-mac.log" 2>/dev/null)、「途切れた」$(grep -c '"lost"' "$OUT/7-mac.log" 2>/dev/null)、届いている量 $(mb "$W/m7/in")MB"
  sim 60 launch "$A" "$BUNDLE" >/dev/null
  say "  アプリに戻した"
  result big-send 240 && peer_wait 60
fi
shot 7
stop; keep 7; peer_stop
fi

sim 120 shutdown "$A" >/dev/null 2>&1 || true

python3 - "$OUT" "$WANT" "$WANT_S" <<'PY'
import json, os, re, sys
o, want, want_s = sys.argv[1], sys.argv[2], sys.argv[3]
def j(n):
    try: return json.load(open(f'{o}/{n}.json'))
    except Exception as e: return {'error': f'結果が無い {e}'}
def rows(n):
    try: return [json.loads(x) for x in open(f'{o}/{n}') if x.strip().startswith('{')]
    except Exception: return []
mac = lambda n: rows(f'{n}-mac.log')
app = lambda n: rows(f'{n}-app-log.txt')
notes = open(f'{o}/notes.txt').read()
part = lambda n: notes.split(f'== {n} ')[1].split('== ')[0] if f'== {n} ' in notes else ''
bad = 0
def check(name, ok, info=''):
    global bad
    bad += not ok
    print('ok:' if ok else 'NG:', name, '' if ok else json.dumps(info, ensure_ascii=False)[:1500])
num = lambda s: re.sub(r'\D', '', s or '')
first = lambda l, t: next((x for x in l if x.get('type') == t), {})
count = lambda l, t: sum(x.get('type') == t for x in l)
cont = lambda l: sum(x.get('type') == 'receiving' and x.get('got', 0) > 0 for x in l)

s, m = j('1-app-ui-send'), mac(1)
print(json.dumps(s, ensure_ascii=False)[:2000]); print(json.dumps(m, ensure_ascii=False)[:2500])
arr, offer = first(m, 'arrived'), first(m, 'offer')
check('1 アプリ → 相手役：両方に同じ 6 桁が出た', len(num(s.get('digits'))) == 6 and num(s.get('digits')) == num(first(m, 'digits').get('digits')), [s.get('digits'), first(m, 'digits')])
check('1 相手役に届くものは、図面そのものと記録の包みの 2 つ（別々の品）', [x.get('kind') for x in offer.get('items', [])] == ['drawing', 'records'] and offer.get('peer') == '佐藤', offer)
check('1 アプリ「送れました」。相手役に 2 つとも届いた（大きさが目録と同じ）', s.get('result') == '送れました' and len(arr.get('files', [])) == 2 and [f.get('size') for f in arr.get('files', [])] == [int(x.get('size')) for x in offer.get('items', [])], [s.get('result'), s.get('body'), arr, s.get('states')])
print('  1 で見えた道：', s.get('paths'), '／状態：', s.get('states'), '／相手役から見た道（直接か）：', [x.get('direct') for x in m if x.get('type') == 'receiving'])

r, m2 = j('2-app-ui-recv'), mac(2)
print(json.dumps(r, ensure_ascii=False)[:2500]); print(json.dumps(m2, ensure_ascii=False)[:2000])
check('2 相手役 → アプリ：両方に同じ 6 桁が出た', len(num(r.get('digits'))) == 6 and num(r.get('digits')) == num(first(m2, 'digits').get('digits')), [r.get('digits'), first(m2, 'digits')])
check('2 アプリに、届くもの（図面の名前・記録 3 件）を見せた', '計測の記録 3件' in r.get('offer', '') and '.jww' in r.get('offer', ''), r.get('offer'))
check('2 アプリに図面が開き、1 で送ったのと同じ 3 件が入った（もう一度は聞かれない）。相手役「届いた」', len(r.get('records', [])) == 3 and [x['value'] for x in r.get('records', [])] == [x['value'] for x in s.get('mine', [])] and r.get('reconfirmed') is False and count(m2, 'done') == 1, [r.get('records'), s.get('mine'), r.get('reconfirmed'), m2[-3:]])
check('2 終わったあと、アプリの置き場に何も残らない', not (r.get('status') or {}).get('kept') and not (r.get('status') or {}).get('arrived'), r.get('status'))

h, r, m3 = j('3-app-ui-recv-hold'), j('3-app-ui-recv'), mac(3)
print(json.dumps([h, r], ensure_ascii=False)[:3000]); print(json.dumps(m3, ensure_ascii=False)[:2000])
check('3 6 桁は同じ。届くものを見せた所で、アプリにはまだ何も入っていない', len(num(h.get('digits'))) == 6 and num(h.get('digits')) == num(first(m3, 'digits').get('digits')) and h.get('held') is True and h.get('records') == [] and h.get('scene') is False, h)
check('3 開き直したアプリに、もう一度「受け取る」を聞いた（6 桁は聞き直さない）', '計測の記録 3件' in r.get('offer', '') and r.get('digits') == '' and count(m3, 'digits') == 1, [r.get('offer'), r.get('digits'), count(m3, 'digits')])
check('3 アプリに同じ 3 件が入った。相手役「届いた」', len(r.get('records', [])) == 3 and [x['value'] for x in r.get('records', [])] == [x['value'] for x in s.get('mine', [])] and count(m3, 'done') == 1, [r.get('records'), m3[-4:]])

s4, m4, a4, p4 = j('4-app-big-send'), mac(4), app(4), part(4)
print('--- 4'); print(p4.strip()); print(json.dumps({k: v for k, v in s4.items() if k != 'log'}, ensure_ascii=False)[:1500])
arr = first(m4, 'arrived')
check('4 アプリ「届いた」。相手役に届いた 2 つのファイルが、送ったものと 1 バイトも違わない', s4.get('done') is True and [f.get('sha') for f in arr.get('files', [])] == [want, want], [s4.get('done'), s4.get('error'), arr, m4[-4:]])
check('4 受け取る側を強制終了 → 開き直したあと、届いた所から続きを受け取った', '相手役（受け取る側）を強制終了' in p4 and cont(m4) >= 1, [p4, [x for x in m4 if x.get('type') in ('receiving', 'start', 'lost')]])
check('4 送る側を強制終了 → 開き直したアプリは送りかけを見つけて、続きから送った（I-150 の順番）', 'アプリ（送る側）を強制終了' in p4 and s4.get('resumed') is True and cont(m4) >= 2, [p4, s4.get('resumed'), [x for x in m4 if x.get('type') in ('receiving', 'lost', 'ended')], [x for x in a4 if x.get('type') in ('state', 'stopped', 'needRestart', 'lost') or 'start' in x][-12:]])
check('4 6 桁は 1 回だけ。同意も 1 回だけ', count(m4, 'digits') == 1 and count(m4, 'offer') == 1, [count(m4, 'digits'), count(m4, 'offer')])
check('4 送り終えたあと、アプリの送りかけは空', not (s4.get('status') or {}).get('pending'), (s4.get('status') or {}).get('pending'))

r, m5, a5, p5 = j('5-app-big-recv'), mac(5), app(5), part(5)
print('--- 5'); print(p5.strip()); print(json.dumps({k: v for k, v in r.items() if k != 'log'}, ensure_ascii=False)[:1500])
check('5 アプリに届いた 2 つのファイルが、送ったものと 1 バイトも違わない。相手役「届いた」', r.get('arrived') is True and 'APP_SAME' in p5 and count(m5, 'done') == 1, [r.get('arrived'), r.get('error'), p5, m5[-4:]])
check('5 アプリ（受け取る側）を強制終了 → 開き直したあと、届いた所から続きを受け取った', 'アプリ（受け取る側）を強制終了' in p5 and r.get('resumed') is True and cont(a5) >= 1, [p5, r.get('resumed'), [x for x in a5 if x.get('type') in ('receiving', 'lost', 'ended', 'wantsResume') or 'start' in x]])
check('5 相手役（送る側）を強制終了 → 開き直した相手役が、続きから送った', '相手役（送る側）を強制終了' in p5 and count(m5, 'resume') == 1 and cont(a5) >= 2, [p5, [x for x in m5 if x.get('type') in ('resume', 'start', 'stopped', 'needRestart')], [x for x in a5 if x.get('type') == 'receiving']])
check('5 6 桁は 1 回だけ。同意も 1 回だけ', count(m5, 'digits') == 1 and count(a5, 'offer') == 1, [count(m5, 'digits'), count(a5, 'offer')])

r, m6, a6, p6 = j('6-app-big-recv'), mac(6), app(6), part(6)
print('--- 6'); print(p6.strip()); print(json.dumps({k: v for k, v in r.items() if k != 'log'}, ensure_ascii=False)[:1500])
check('6 アプリをほかのアプリに切り替えると、窓口が近くから見えなくなる', '窓口が、近くから見えた' in p6 and '見えなくなった：yes' in p6, [p6, rows('6-look.log')[-6:]])
check('6 切り替わっている間は、あとから探しに来た相手にも見えず、何も受け取らない', '相手を見つけた回数 0、アプリに届いている量 0MB' in p6 and count(m6, 'startTo') == 1, [p6, [x for x in m6 if x.get('type') in ('peers', 'startTo')]])
check('6 アプリに戻すと窓口が開き直り、届いた 2 つのファイルが送ったものと 1 バイトも違わない', r.get('arrived') is True and 'APP_SAME' in p6 and count(m6, 'done') == 1 and [x.get('type') for x in a6 if x.get('side') == 'app'][:2] == ['rest', 'back'], [r.get('arrived'), r.get('error'), p6, [x for x in a6 if x.get('side') == 'app'], m6[-4:]])

s7, m7, a7, p7 = j('7-app-big-send'), mac(7), app(7), part(7)
print('--- 7'); print(p7.strip()); print(json.dumps({k: v for k, v in s7.items() if k != 'log'}, ensure_ascii=False)[:1500])
arr = first(m7, 'arrived')
print(f'  7：相手役に「相手が休んだ」{count(m7, "peerPaused")} 回、「途切れた」{count(m7, "lost")} 回、問いを下げた {count(m7, "withdrawn")} 回、「受け取る」を聞いた {count(m7, "offer")} 回、6 桁 {count(m7, "digits")} 回')
check('7 アプリ（送る側）が休んだことが、相手役に「相手が休んだ」として届いた（「途切れた」ではなく）', '「相手が休んだ」が届いた回数 1、「途切れた」0、届いている量 0MB' in p7, [p7, [x for x in m7 if x.get('type') in ('peerPaused', 'lost', 'withdrawn', 'offer', 'consent', 'receiving')]])
check('7 戻ると何も押さずにつなぎ直し、同意をもう一度聞いてから届いた（6 桁は 1 回だけ）。1 バイトも違わない', s7.get('done') is True and count(m7, 'digits') == 1 and count(m7, 'offer') == 2 and [f.get('sha') for f in arr.get('files', [])] == [want_s, want_s], [s7.get('done'), s7.get('error'), count(m7, 'digits'), count(m7, 'offer'), arr, [x for x in a7 if x.get('type') in ('state', 'stopped', 'lost', 'peerPaused') or x.get('side') == 'app'][-14:]])
print('NG', bad) if bad else print('全部 OK')
sys.exit(1 if bad else 0)
PY
