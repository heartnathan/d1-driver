#!/bin/sh
# End-to-end smoke test for D1 Drive (local dev server on :8788, fresh local DB,
# no AUTH_* vars, APP_SECRET set in .dev.vars for the mount checks).
set -u
B=${B:-http://127.0.0.1:8788}
J='content-type: application/json'
jget() { python3 -c "import sys,json; d=json.load(sys.stdin); print($1)" 2>/dev/null; }
PASS=0; FAIL=0
check() { # name expected actual
  if [ "$2" = "$3" ]; then PASS=$((PASS+1)); echo "PASS: $1";
  else FAIL=$((FAIL+1)); echo "FAIL: $1 (expected [$2] got [$3])"; fi
}

# 1. root listing
R=$(curl -s "$B/api/list?path=/")
echo "$R" | grep -q '"path":"/"' && check "list root" ok ok || check "list root" ok "bad:$R"

# 2. mkdir
C=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$B/api/mkdir" -H 'content-type: application/json' -d '{"path":"/photos"}')
check "mkdir /photos" 200 "$C"
C=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$B/api/mkdir" -H 'content-type: application/json' -d '{"path":"/docs"}')
check "mkdir /docs" 200 "$C"
C=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$B/api/mkdir" -H 'content-type: application/json' -d '{"path":"/docs/notes"}')
check "mkdir nested /docs/notes" 200 "$C"
C=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$B/api/mkdir" -H 'content-type: application/json' -d '{"path":"/nonexistent-parent/kid"}')
check "mkdir missing parent -> 409" 409 "$C"
C=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$B/api/mkdir" -H 'content-type: application/json' -d '{"path":"/photos"}')
check "duplicate mkdir -> 409" 409 "$C"

# 3. chunked upload of a 3 MiB random file (6 chunks @512KiB)
head -c 3145728 /dev/urandom > /tmp/test.bin
INIT=$(curl -s -X POST "$B/api/upload-init" -H 'content-type: application/json' \
  -d '{"path":"/photos/big-test.bin","size":3145728,"mime":"application/octet-stream"}')
ID=$(echo "$INIT" | sed 's/.*"id":\([0-9]*\).*/\1/')
check "upload-init returns id" 1 "$(test "$ID" != "$INIT" && echo 1 || echo 0)"

POS=0; SEQ=0
while [ $POS -lt 3145728 ]; do
  dd if=/tmp/test.bin bs=524288 skip=$((SEQ)) count=1 of=/tmp/piece.bin status=none
  C=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$B/api/upload-piece?id=$ID&seq=$SEQ" --data-binary @/tmp/piece.bin)
  [ "$C" = "200" ] || { echo "piece $SEQ failed ($C)"; break; }
  POS=$((POS+524288)); SEQ=$((SEQ+1))
done
check "uploaded 6 pieces" 6 "$SEQ"

C=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$B/api/upload-finish" -H 'content-type: application/json' -d "{\"id\":$ID,\"size\":3145728}")
check "upload-finish" 200 "$C"

# 4. download and verify byte-for-byte
curl -s "$B/api/download?path=%2Fphotos%2Fbig-test.bin" -o /tmp/dl.bin
if cmp -s /tmp/test.bin /tmp/dl.bin; then check "download matches original" same same; else check "download matches original" same different; fi

# 4a. Range on a file stored in non-uniform 512 KiB pieces (fallback chunk map)
U="$B/api/download?path=%2Fphotos%2Fbig-test.bin"
curl -s -H "Range: bytes=524000-1600000" "$U" -o /tmp/r.bin
tail -c +524001 /tmp/test.bin | head -c 1076001 > /tmp/r.exp
cmp -s /tmp/r.bin /tmp/r.exp && check "range (non-uniform layout) bytes" same same || check "range (non-uniform layout) bytes" same different

# 4b. real browser path: server-sized pieces (pieceSize from init), sent out of order
head -c 5242880 /dev/urandom > /tmp/test5.bin
INIT=$(curl -s -X POST "$B/api/upload-init" -H 'content-type: application/json' \
  -d '{"path":"/photos/five.bin","size":5242880,"mime":"application/octet-stream"}')
ID5=$(echo "$INIT" | jget "d['id']"); PS=$(echo "$INIT" | jget "d['pieceSize']")
NP=$(( (5242880 + PS - 1) / PS )); OKP=0
for SEQ in $(seq $((NP-1)) -1 0); do
  dd if=/tmp/test5.bin bs=$PS skip=$SEQ count=1 of=/tmp/p.bin status=none
  C=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$B/api/upload-piece?id=$ID5&seq=$SEQ" --data-binary @/tmp/p.bin)
  [ "$C" = "200" ] && OKP=$((OKP+1))
done
check "server-size pieces uploaded out of order ($NP x $PS)" $NP $OKP
C=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$B/api/upload-finish" -H 'content-type: application/json' -d "{\"id\":$ID5,\"size\":5242880}")
check "server-size piece finish" 200 "$C"
curl -s "$B/api/download?path=%2Fphotos%2Ffive.bin" -o /tmp/dl5.bin
if cmp -s /tmp/test5.bin /tmp/dl5.bin; then check "server-size piece download matches" same same; else check "server-size piece download matches" same different; fi
C=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$B/api/upload-piece?id=$ID5&seq=0" --data-binary @/tmp/p.bin)
check "piece into a finished (non-staged) file -> 404" 404 "$C"
head -c $((PS+1)) /dev/zero > /tmp/toobig.bin
INIT=$(curl -s -X POST "$B/api/upload-init" -H "$J" -d '{"path":"/photos/tb.bin","size":9000000}')
IDT=$(echo "$INIT" | jget "d['id']")
C=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$B/api/upload-piece?id=$IDT&seq=0" --data-binary @/tmp/toobig.bin)
check "piece larger than pieceSize -> 413" 413 "$C"
curl -s -o /dev/null -X POST "$B/api/upload-abort" -H "$J" -d "{\"id\":$IDT}"
# Range / conditional requests on a uniform-layout file
U5="$B/api/download?path=%2Fphotos%2Ffive.bin"
C=$(curl -s -o /tmp/r.bin -w "%{http_code}" -H "Range: bytes=4194000-4195000" "$U5")
check "range -> 206" 206 "$C"
tail -c +4194001 /tmp/test5.bin | head -c 1001 > /tmp/r.exp
cmp -s /tmp/r.bin /tmp/r.exp && check "range (uniform layout) bytes" same same || check "range (uniform layout) bytes" same different
CR=$(curl -s -D - -o /dev/null -H "Range: bytes=-100" "$U5" | tr -d '\r' | grep -i '^content-range' | cut -d' ' -f2-)
check "suffix range content-range" "bytes 5242780-5242879/5242880" "$CR"
C=$(curl -s -o /dev/null -w "%{http_code}" -H "Range: bytes=6000000-" "$U5")
check "unsatisfiable range -> 416" 416 "$C"
ET=$(curl -s -I "$U5" | tr -d '\r' | grep -i '^etag' | cut -d' ' -f2)
C=$(curl -s -o /dev/null -w "%{http_code}" -H "If-None-Match: $ET" "$U5")
check "If-None-Match -> 304" 304 "$C"
C=$(curl -s -o /dev/null -w "%{http_code}" -H "Range: bytes=0-9" -H 'If-Range: "stale"' "$U5")
check "If-Range mismatch -> 200 full" 200 "$C"
C=$(curl -s -o /dev/null -w "%{http_code}" -H "Range: bytes=0-9" -H "If-Range: $ET" "$U5")
check "If-Range match -> 206" 206 "$C"
C=$(curl -s -o /dev/null -w "%{http_code}" -H "Range: bytes=100-199" "$B/dav/photos/five.bin")
check "WebDAV GET range -> 206" 206 "$C"
AR=$(curl -s -I "$B/dav/photos/five.bin" | tr -d '\r' | grep -i '^accept-ranges' | cut -d' ' -f2)
check "WebDAV accept-ranges" bytes "$AR"

C=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$B/api/delete" -H 'content-type: application/json' -d '{"path":"/photos/five.bin"}')
check "cleanup five.bin" 200 "$C"

# 4e. staged uploads: invisible until finish, abort cleans up, failed finish
#     leaves nothing, overwrite keeps the old file until finish
DBF=$(ls .wrangler/state/v3/d1/miniflare-D1DatabaseObject/*.sqlite 2>/dev/null | head -1)
sq() { python3 -c "import sqlite3,sys; c=sqlite3.connect('file:'+sys.argv[1]+'?mode=ro',uri=True); print(c.execute(sys.argv[2]).fetchone()[0])" "$DBF" "$1"; }
head -c 1500000 /dev/urandom > /tmp/st.bin
INIT=$(curl -s -X POST "$B/api/upload-init" -H "$J" -d '{"path":"/photos/staged.bin","size":1500000}')
SID=$(echo "$INIT" | jget "d['id']"); PS=$(echo "$INIT" | jget "d['pieceSize']")
dd if=/tmp/st.bin bs=$PS skip=0 count=1 of=/tmp/p.bin status=none
curl -s -o /dev/null -X POST "$B/api/upload-piece?id=$SID&seq=0" --data-binary @/tmp/p.bin
C=$(curl -s -o /dev/null -w "%{http_code}" "$B/api/stat?path=%2Fphotos%2Fstaged.bin")
check "staged upload: stat -> 404 before finish" 404 "$C"
curl -s "$B/api/list?path=/photos" | grep -q 'staged.bin' && check "staged upload not listed" ok listed || check "staged upload not listed" ok ok
C=$(curl -s -o /dev/null -w "%{http_code}" "$B/api/download?path=%2Fphotos%2Fstaged.bin")
check "staged upload: download -> 404" 404 "$C"
C=$(curl -s -o /dev/null -w "%{http_code}" -X PROPFIND -H "Depth: 0" "$B/dav/photos/staged.bin")
check "staged upload: WebDAV PROPFIND -> 404" 404 "$C"
C=$(curl -s -o /dev/null -w "%{http_code}" "$B/api/list?path=%2F.__stage__")
check "staging area not browsable" 404 "$C"
C=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$B/api/mkdir" -H "$J" -d '{"path":"/.__stage__/x"}')
check "staging area reserved" 400 "$C"
# finish with a missing piece -> 400, and nothing is left (node + chunks gone)
C=$(curl -s -o /tmp/fin.json -w "%{http_code}" -X POST "$B/api/upload-finish" -H "$J" -d "{\"id\":$SID,\"size\":1500000}")
check "finish with missing piece -> 400" 400 "$C"
grep -q 'incomplete' /tmp/fin.json && check "finish error names the problem" ok ok || check "finish error names the problem" ok "$(cat /tmp/fin.json)"
C=$(curl -s -o /dev/null -w "%{http_code}" "$B/api/stat?path=%2Fphotos%2Fstaged.bin")
check "failed finish leaves no node" 404 "$C"
if [ -n "$DBF" ]; then
  check "failed finish leaves no staged rows/chunks" "0 0" "$(sq "select count(*) from nodes where id=$SID") $(sq "select count(*) from chunks where node_id=$SID")"
fi
C=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$B/api/upload-piece?id=$SID&seq=1" --data-binary @/tmp/p.bin)
check "piece after failed finish -> 404" 404 "$C"
# abort cleans up
INIT=$(curl -s -X POST "$B/api/upload-init" -H "$J" -d '{"path":"/photos/staged.bin","size":1500000}')
AID=$(echo "$INIT" | jget "d['id']")
curl -s -o /dev/null -X POST "$B/api/upload-piece?id=$AID&seq=0" --data-binary @/tmp/p.bin
C=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$B/api/upload-abort" -H "$J" -d "{\"id\":$AID}")
check "upload-abort" 200 "$C"
C=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$B/api/upload-abort" -H "$J" -d "{\"id\":$AID}")
check "upload-abort is idempotent" 200 "$C"
if [ -n "$DBF" ]; then
  check "abort removes staged node + chunks" "0 0" "$(sq "select count(*) from nodes where id=$AID") $(sq "select count(*) from chunks where node_id=$AID")"
fi
C=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$B/api/upload-finish" -H "$J" -d "{\"id\":$AID,\"size\":1500000}")
check "finish after abort -> 404" 404 "$C"
C=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$B/api/upload-abort" -H "$J" -d '{"id":"x/../1"}')
check "upload-abort bad id -> 400" 400 "$C"
# overwrite keeps the old file intact until finish
OLD_UPD=$(curl -s "$B/api/stat?path=%2Fphotos%2Fbig-test.bin" | jget "d['updated_at']")
INIT=$(curl -s -X POST "$B/api/upload-init" -H "$J" -d '{"path":"/photos/big-test.bin","size":1500000}')
OID=$(echo "$INIT" | jget "d['id']")
for SEQ in 0 1; do
  dd if=/tmp/st.bin bs=$PS skip=$SEQ count=1 of=/tmp/p.bin status=none
  curl -s -o /dev/null -X POST "$B/api/upload-piece?id=$OID&seq=$SEQ" --data-binary @/tmp/p.bin
done
curl -s "$B/api/download?path=%2Fphotos%2Fbig-test.bin" -o /tmp/mid.bin
cmp -s /tmp/test.bin /tmp/mid.bin && check "overwrite: old file intact during upload" same same || check "overwrite: old file intact during upload" same different
SZ=$(curl -s "$B/api/stat?path=%2Fphotos%2Fbig-test.bin" | jget "d['size']")
check "overwrite: old size shown during upload" 3145728 "$SZ"
C=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$B/api/upload-finish" -H "$J" -d "{\"id\":$OID,\"size\":1500000}")
check "overwrite: finish" 200 "$C"
curl -s "$B/api/download?path=%2Fphotos%2Fbig-test.bin" -o /tmp/new.bin
cmp -s /tmp/st.bin /tmp/new.bin && check "overwrite: new content after finish" same same || check "overwrite: new content after finish" same different
check "overwrite: exactly one node at the path" 1 "$(curl -s "$B/api/list?path=/photos" | jget "len([i for i in d['items'] if i['name']=='big-test.bin'])")"
# put the original back for the later checks (overwrite via upload again)
INIT=$(curl -s -X POST "$B/api/upload-init" -H "$J" -d '{"path":"/photos/big-test.bin","size":3145728}')
RID=$(echo "$INIT" | jget "d['id']"); N=0
for SEQ in 0 1 2; do
  dd if=/tmp/test.bin bs=$PS skip=$SEQ count=1 of=/tmp/p.bin status=none
  curl -s -o /dev/null -X POST "$B/api/upload-piece?id=$RID&seq=$SEQ" --data-binary @/tmp/p.bin
done
C=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$B/api/upload-finish" -H "$J" -d "{\"id\":$RID,\"size\":3145728}")
check "overwrite back to original" 200 "$C"
# D1 range answers are capped (CPU budget); clients continue from Content-Range
CR=$(curl -s -D - -o /tmp/r.bin -H "Range: bytes=0-" "$B/api/download?path=%2Fphotos%2Fbig-test.bin" | tr -d '\r' | grep -i '^content-range' | cut -d' ' -f2-)
check "open-ended range capped to 2 MiB window" "bytes 0-2097151/3145728" "$CR"
head -c 2097152 /tmp/test.bin | cmp -s - /tmp/r.bin && check "capped range bytes" same same || check "capped range bytes" same different

# 4c. >50 MB rejected at init
C=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$B/api/upload-init" -H 'content-type: application/json' \
  -d '{"path":"/photos/huge.bin","size":52428801}')
check "upload-init >50MB -> 413" 413 "$C"

# 4d. WebDAV extras: HEAD, LOCK/UNLOCK, PROPPATCH
C=$(curl -s -o /dev/null -w "%{http_code}" -X LOCK "$B/dav/lock-test.txt" -H 'Timeout: Second-60' -d '<lockinfo/>')
check "WebDAV LOCK (creates empty file)" 201 "$C"
C=$(curl -s -o /dev/null -w "%{http_code}" -X UNLOCK "$B/dav/lock-test.txt" -H 'Lock-Token: <opaquelocktoken:x>')
check "WebDAV UNLOCK" 204 "$C"
C=$(curl -s -o /dev/null -w "%{http_code}" -X PROPPATCH "$B/dav/lock-test.txt" -d '<propertyupdate/>')
check "WebDAV PROPPATCH" 207 "$C"
C=$(curl -s -o /dev/null -w "%{http_code}" -X DELETE "$B/dav/lock-test.txt")
check "WebDAV cleanup lock-test" 204 "$C"

# 5. small file via single PUT through WebDAV
echo "hello from webdav" > /tmp/hello.txt
C=$(curl -s -o /dev/null -w "%{http_code}" -T /tmp/hello.txt "$B/dav/docs/hello.txt")
check "webdav PUT hello.txt (201)" 201 "$C"
B2=$(curl -s "$B/dav/docs/hello.txt")
check "webdav GET content roundtrip" "hello from webdav" "$B2"

# 6. PROPFIND root depth 1
P=$(curl -s -X PROPFIND -H "Depth: 1" "$B/dav/")
echo "$P" | grep -q 'multistatus' && check "PROPFIND multistatus" ok ok || check "PROPFIND multistatus" ok "no-multistatus"
echo "$P" | grep -q '/dav/photos/' && check "PROPFIND lists photos/" ok ok || check "PROPFIND lists photos/" ok missing

# 7. MKCOL via dav
C=$(curl -s -o /dev/null -w "%{http_code}" -X MKCOL "$B/dav/music")
check "MKCOL /music" 201 "$C"
C=$(curl -s -o /dev/null -w "%{http_code}" -X MKCOL "$B/dav/music")
check "MKCOL duplicate -> 405" 405 "$C"

# 8. MOVE (rename) — target is new → 201
C=$(curl -s -o /dev/null -w "%{http_code}" -X MOVE -H "Destination: $B/dav/docs/greet.txt" "$B/dav/docs/hello.txt")
check "MOVE rename -> 201 (new)" 201 "$C"
G=$(curl -s "$B/dav/docs/greet.txt")
check "moved file readable" "hello from webdav" "$G"

# 9. COPY file into another folder
C=$(curl -s -o /dev/null -w "%{http_code}" -X COPY -H "Destination: $B/dav/photos/hello-copy.txt" "$B/dav/docs/greet.txt")
check "COPY file" 201 "$C"

# 10. COPY whole folder recursively
C=$(curl -s -o /dev/null -w "%{http_code}" -X COPY -H "Destination: $B/dav/docs-backup" "$B/dav/docs")
check "COPY folder recursive" 201 "$C"
L=$(curl -s "$B/api/list?path=/docs-backup")
echo "$L" | grep -q 'greet.txt' && check "copied folder contents" ok ok || check "copied folder contents" ok "missing:$L"

# 11. MOVE folder — new target → 201
C=$(curl -s -o /dev/null -w "%{http_code}" -X MOVE -H "Destination: $B/dav/archive" "$B/dav/docs-backup")
check "MOVE folder -> 201 (new)" 201 "$C"

# 12. DELETE folder recursive
C=$(curl -s -o /dev/null -w "%{http_code}" -X DELETE "$B/dav/archive")
check "DELETE folder" 204 "$C"
C=$(curl -s -o /dev/null -w "%{http_code}" "$B/api/list?path=/archive")
check "deleted folder gone" 404 "$C"

# 13. usage endpoint
U=$(curl -s "$B/api/usage")
echo "$U" | grep -q '"bytes":3145764' && check "usage bytes exact" ok ok || check "usage bytes exact" "ok" "got:$U"

# 14. overwrite via PUT (should be 204)
echo "v2 content" > /tmp/v2.txt
C=$(curl -s -o /dev/null -w "%{http_code}" -T /tmp/v2.txt "$B/dav/docs/greet.txt")
check "PUT overwrite -> 204" 204 "$C"
G=$(curl -s "$B/dav/docs/greet.txt")
check "overwritten content" "v2 content" "$G"

# 15. Overwrite:F precondition
C=$(curl -s -o /dev/null -w "%{http_code}" -X COPY -H "Destination: $B/dav/docs/greet.txt" -H "Overwrite: F" "$B/dav/photos/hello-copy.txt")
check "COPY Overwrite:F -> 412" 412 "$C"

# 16. PROPFIND depth 0
P=$(curl -s -X PROPFIND -H "Depth: 0" "$B/dav/photos/big-test.bin")
echo "$P" | grep -q '<D:getcontentlength>3145728</D:getcontentlength>' && check "PROPFIND size prop" ok ok || check "PROPFIND size prop" ok "bad"

# 17. HEAD request
H=$(curl -s -I "$B/api/download?path=%2Fphotos%2Fbig-test.bin" | tr -d '\r' | grep -i "^content-length" | awk '{print $2}')
check "HEAD content-length" 3145728 "$H"

# 18. config endpoint
M=$(curl -s "$B/api/config" | jget "d['maxFileMB']")
check "config maxFileMB" 50 "$M"

# 19. online editor write + optimistic concurrency
C=$(curl -s -o /dev/null -w "%{http_code}" -X PUT "$B/api/write?path=%2Fdocs%2Fedit.md&create=1" --data-binary '# one')
check "write create" 200 "$C"
C=$(curl -s -o /dev/null -w "%{http_code}" -X PUT "$B/api/write?path=%2Fdocs%2Fedit.md&create=1" --data-binary 'x')
check "write create existing -> 409" 409 "$C"
UPD=$(curl -s "$B/api/stat?path=%2Fdocs%2Fedit.md" | jget "d['updated_at']")
C=$(curl -s -o /dev/null -w "%{http_code}" -X PUT "$B/api/write?path=%2Fdocs%2Fedit.md&expected=$UPD" --data-binary '# two')
check "write with current version" 200 "$C"
C=$(curl -s -o /dev/null -w "%{http_code}" -X PUT "$B/api/write?path=%2Fdocs%2Fedit.md&expected=$UPD" --data-binary '# stale')
check "write with stale version -> 409" 409 "$C"
check "write content" "# two" "$(curl -s "$B/api/download?path=%2Fdocs%2Fedit.md")"
MIME=$(curl -s "$B/api/stat?path=%2Fdocs%2Fedit.md" | jget "d['mime']")
check "write keeps text mime" "text/markdown" "$MIME"
C=$(head -c 6000000 /dev/zero | curl -s -o /dev/null -w "%{http_code}" -X PUT "$B/api/write?path=%2Fdocs%2Fbig.txt" --data-binary @-)
check "write > 5 MB -> 413" 413 "$C"

# 20. share links (direct links only, files only)
S=$(curl -s -X POST "$B/api/shares" -H "$J" -d '{"path":"/docs/edit.md","expires_in":3600}')
TK=$(echo "$S" | jget "d['share']['token']")
check "share token length >= 22" 1 "$(test ${#TK} -ge 22 && echo 1 || echo 0)"
check "share url is the direct link" "/d/$TK/edit.md" "$(echo "$S" | jget "d['share']['url']")"
check "direct link content" "# two" "$(curl -s "$B/d/$TK/edit.md")"
curl -s -I "$B/d/$TK/edit.md" | tr -d '\r' > /tmp/h2.txt
check "direct link content-type" "text/markdown" "$(grep -i '^content-type:' /tmp/h2.txt | cut -d' ' -f2)"
check "direct link inline disposition" inline "$(grep -i '^content-disposition:' /tmp/h2.txt | cut -d' ' -f2 | tr -d ';')"
check "direct link CORP cross-origin" cross-origin "$(grep -i '^cross-origin-resource-policy:' /tmp/h2.txt | cut -d' ' -f2)"
check "direct link no X-Frame-Options" 0 "$(grep -ci '^x-frame-options' /tmp/h2.txt)"
check "direct link CORS *" "*" "$(grep -i '^access-control-allow-origin:' /tmp/h2.txt | cut -d' ' -f2)"
check "open link cacheable 5 min" "public, max-age=300" "$(grep -i '^cache-control:' /tmp/h2.txt | cut -d' ' -f2-)"
C=$(curl -s -o /dev/null -w "%{http_code}" -H "Range: bytes=2-4" "$B/d/$TK")
check "direct link range -> 206" 206 "$C"
C=$(curl -s -o /dev/null -w "%{http_code}" "$B/d/$TK/other-name.md")
check "direct link wrong name -> 404" 404 "$C"
C=$(curl -s -o /dev/null -w "%{http_code}" "$B/d/AAAAAAAAAAAAAAAAAAAAAAAA/x")
check "unknown share -> 404" 404 "$C"
C=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$B/d/$TK/edit.md")
check "direct link POST -> 405" 405 "$C"
DL=$(curl -s "$B/api/shares?path=%2Fdocs%2Fedit.md" | jget "d['shares'][0]['downloads']")
check "range requests not counted (1 download)" 1 "$DL"
C=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$B/api/shares" -H "$J" -d '{"path":"/docs"}')
check "folder share rejected" 400 "$C"
test -e "functions/s" && check "no /s/ page route" absent present || check "no /s/ page route" absent absent
# password + max downloads (via ?pwd= on the direct link)
S=$(curl -s -X POST "$B/api/shares" -H "$J" -d '{"path":"/docs/edit.md","password":"s3cret","max_downloads":3}')
FT=$(echo "$S" | jget "d['share']['token']")
C=$(curl -s -o /dev/null -w "%{http_code}" "$B/d/$FT/edit.md")
check "password direct w/o pwd -> 401" 401 "$C"
C=$(curl -s -o /dev/null -w "%{http_code}" "$B/d/$FT/edit.md?pwd=wrong")
check "password direct wrong pwd -> 401" 401 "$C"
check "password direct ?pwd" "# two" "$(curl -s "$B/d/$FT/edit.md?pwd=s3cret")"
check "password link not publicly cached" "private, max-age=0, must-revalidate" "$(curl -s -D - -o /dev/null "$B/d/$FT/edit.md?pwd=s3cret" | tr -d '\r' | grep -i '^cache-control:' | cut -d' ' -f2-)"
C=$(curl -s -o /dev/null -w "%{http_code}" --path-as-is "$B/d/$FT/%2E%2E/photos/big-test.bin?pwd=s3cret")
check "traversal (%2E%2E) blocked" blocked "$(case $C in 400|403|404) echo blocked;; *) echo "served:$C";; esac)"
C=$(curl -s -o /dev/null -w "%{http_code}" --path-as-is "$B/d/$FT/notes%2F..%2F..%2Fphotos%2Fbig-test.bin?pwd=s3cret")
check "traversal (encoded slash) blocked" 400 "$C"
C=$(curl -s -o /dev/null -w "%{http_code}" "$B/d/$FT/edit.md?pwd=s3cret")
check "3rd download allowed" 200 "$C"
C=$(curl -s -o /dev/null -w "%{http_code}" "$B/d/$FT/edit.md?pwd=s3cret")
check "max downloads -> 410" 410 "$C"
# legacy folder share rows (created before this change) stop working
if [ -n "$DBF" ]; then
  npx wrangler d1 execute DB --local --command "INSERT INTO shares (token,path,is_folder,created_at,downloads,views) VALUES ('LegacyFolderShare0000000','/docs',1,0,0,0)" >/dev/null 2>&1
  C=$(curl -s -o /dev/null -w "%{http_code}" "$B/d/LegacyFolderShare0000000/edit.md")
  check "legacy folder share -> 410" 410 "$C"
  curl -s -o /dev/null -X DELETE "$B/api/shares/LegacyFolderShare0000000"
fi
# expiry
S=$(curl -s -X POST "$B/api/shares" -H "$J" -d '{"path":"/docs/edit.md","expires_in":1}')
ET2=$(echo "$S" | jget "d['share']['token']")
sleep 2
C=$(curl -s -o /dev/null -w "%{http_code}" "$B/d/$ET2")
check "expired share -> 410" 410 "$C"
# move keeps share pointing at the file
C=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$B/api/move" -H "$J" -d '{"from":"/docs/edit.md","to":"/docs/edited.md"}')
check "move shared file" 200 "$C"
check "share follows move" "# two" "$(curl -s "$B/d/$TK")"
# revoke
C=$(curl -s -o /dev/null -w "%{http_code}" -X DELETE "$B/api/shares/$TK")
check "revoke share" 200 "$C"
C=$(curl -s -o /dev/null -w "%{http_code}" "$B/d/$TK")
check "revoked share -> 404" 404 "$C"
for t in $FT $ET2; do curl -s -o /dev/null -X DELETE "$B/api/shares/$t"; done
curl -s -o /dev/null -X POST "$B/api/delete" -H "$J" -d '{"path":"/docs/edited.md"}'

# 21. mounts CRUD + encryption (config only; no remote server needed)
EN=$(curl -s "$B/api/mounts" | jget "d['enabled']")
check "mounts enabled (APP_SECRET set)" True "$EN"
R=$(curl -s -X POST "$B/api/mounts" -H "$J" -d '{"path":"/smoke-mount","type":"webdav","config":{"url":"http://127.0.0.1:9/dav/","username":"bob","password":"Pl41nT3xt-S3cr3t"}}')
MID=$(echo "$R" | jget "d['id']")
check "create mount" 1 "$(test -n "$MID" && echo 1 || echo 0)"
C=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$B/api/mounts" -H "$J" -d '{"path":"/docs","type":"webdav","config":{"url":"http://x/"}}')
check "mount over existing folder -> 409" 409 "$C"
C=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$B/api/mounts" -H "$J" -d '{"path":"/nope/m","type":"webdav","config":{"url":"http://x/"}}')
check "mount with missing parent -> 409" 409 "$C"
L=$(curl -s "$B/api/mounts")
echo "$L" | grep -q 'Pl41nT3xt' && check "secret not returned by API" ok leaked || check "secret not returned by API" ok ok
PS=$(echo "$L" | jget "[m for m in d['mounts'] if m['id']=='$MID'][0]['config']['passwordSet']")
check "secret masked as passwordSet" True "$PS"
if [ -n "$DBF" ]; then
  ENC=$(python3 -c "import sqlite3,sys; c=sqlite3.connect('file:'+sys.argv[1]+'?mode=ro',uri=True); print(c.execute('select config_enc from mounts where id=?',(sys.argv[2],)).fetchone()[0])" "$DBF" "$MID")
  echo "$ENC" | grep -q 'Pl41nT3xt\|bob\|127.0.0.1' && check "config_enc has no plaintext" ok leaked || check "config_enc has no plaintext" ok ok
  check "config_enc stored" 1 "$(test ${#ENC} -gt 40 && echo 1 || echo 0)"
else
  check "config_enc has no plaintext (local sqlite not found)" ok skipped
fi
L=$(curl -s "$B/api/list?path=/")
echo "$L" | grep -q '"mount":{' && check "mount listed as folder with badge" ok ok || check "mount listed as folder with badge" ok missing
C=$(curl -s -o /dev/null -w "%{http_code}" -X PUT "$B/api/mounts/$MID" -H "$J" -d '{"name":"Renamed","config":{"url":"http://127.0.0.1:9/dav2/","username":"bob","password":""}}')
check "update mount (blank secret keeps old)" 200 "$C"
if [ -n "$DBF" ]; then
  KEPT=$(curl -s "$B/api/mounts" | jget "[m for m in d['mounts'] if m['id']=='$MID'][0]['config']['passwordSet']")
  check "old secret kept" True "$KEPT"
fi
C=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$B/api/delete" -H "$J" -d '{"path":"/smoke-mount"}')
check "deleting a mount folder in file view refused" 400 "$C"
C=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$B/api/mounts/test" -H "$J" -d "{\"id\":\"$MID\"}")
check "test unreachable mount -> 502" 502 "$C"
C=$(curl -s -o /dev/null -w "%{http_code}" -X DELETE "$B/api/mounts/$MID")
check "delete mount" 200 "$C"

echo ""
echo "RESULT: $PASS passed, $FAIL failed"
