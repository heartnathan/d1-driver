#!/bin/sh
# Integration test for storage mounts against real local S3 + WebDAV servers.
#
# Prerequisites (example with Python tools):
#   pip install "moto[server]" boto3 wsgidav cheroot
#   # S3 with signature checking: IAM auth is enforced after N unauthenticated calls
#   INITIAL_NO_AUTH_ACTION_COUNT=5 moto_server -H 127.0.0.1 -p 5056 &
#   python3 - <<'EOF'   # create an IAM user/key and the bucket, print "KEY SECRET"
#   import boto3, json
#   kw=dict(endpoint_url='http://127.0.0.1:5056',aws_access_key_id='x',aws_secret_access_key='x',region_name='us-east-1')
#   iam=boto3.client('iam',**kw); iam.create_user(UserName='u')
#   iam.put_user_policy(UserName='u',PolicyName='all',PolicyDocument=json.dumps({"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":"*","Resource":"*"}]}))
#   k=iam.create_access_key(UserName='u')['AccessKey']
#   boto3.client('s3',**{**kw,'aws_access_key_id':k['AccessKeyId'],'aws_secret_access_key':k['SecretAccessKey']}).create_bucket(Bucket='mtest')
#   print(k['AccessKeyId'], k['SecretAccessKey'])
#   EOF
#   wsgidav --host 127.0.0.1 --port 8099 --root /tmp/davroot --auth anonymous   (or a config with Basic auth)
#   npx wrangler pages dev --port 8788      (.dev.vars must contain APP_SECRET)
#
# Usage: S3_KEY=... S3_SECRET=... sh scripts/mount-test.sh
set -u
B=${B:-http://127.0.0.1:8788}
S3_ENDPOINT=${S3_ENDPOINT:-http://127.0.0.1:5056}
S3_BUCKET=${S3_BUCKET:-mtest}
DAV_URL=${DAV_URL:-http://127.0.0.1:8099/remote/}
DAV_USER=${DAV_USER:-davuser}
DAV_PASS=${DAV_PASS:-davpass}
J='content-type: application/json'
PASS=0; FAIL=0
check() { if [ "$2" = "$3" ]; then PASS=$((PASS+1)); echo "PASS: $1"; else FAIL=$((FAIL+1)); echo "FAIL: $1 (expected [$2] got [$3])"; fi; }
jget() { python3 -c "import sys,json; d=json.load(sys.stdin); print($1)" 2>/dev/null; }
code() { curl -s -o /dev/null -w "%{http_code}" "$@"; }
post() { code -X POST "$B/api/$1" -H "$J" -d "$2"; }
same() { cmp -s "$1" "$2" && echo same || echo different; }

upload() { # local-file remote-path → prints final HTTP code of upload-finish
  SIZE=$(wc -c < "$1" | tr -d ' ')
  INIT=$(curl -s -X POST "$B/api/upload-init" -H "$J" -d "{\"path\":\"$2\",\"size\":$SIZE}")
  UID_=$(echo "$INIT" | jget "d['id']"); PIECE=$(echo "$INIT" | jget "d['pieceSize']"); MODE=$(echo "$INIT" | jget "d['mode']")
  if [ "$MODE" = "single" ]; then
    curl -s -o /dev/null -X POST "$B/api/upload-piece?id=$UID_&seq=0" --data-binary @"$1"
  else
    N=$(( (SIZE + PIECE - 1) / PIECE )); I=$((N-1))
    while [ $I -ge 0 ]; do   # reverse order on purpose
      dd if="$1" bs="$PIECE" skip=$I count=1 of=/tmp/mt.piece status=none
      curl -s -o /dev/null -X POST "$B/api/upload-piece?id=$UID_&seq=$I" --data-binary @/tmp/mt.piece
      I=$((I-1))
    done
  fi
  code -X POST "$B/api/upload-finish" -H "$J" -d "{\"id\":\"$UID_\",\"size\":$SIZE}"
}

head -c 20000000 /dev/urandom > /tmp/mt.big      # 20 MB → 3 multipart parts of 8 MiB
head -c 1500000 /dev/urandom > /tmp/mt.small

# ── mounts ─────────────────────────────────────────────────────────────────
R=$(curl -s -X POST "$B/api/mounts" -H "$J" -d "{\"path\":\"/mt-s3\",\"name\":\"Test S3\",\"type\":\"s3\",\"config\":{\"endpoint\":\"$S3_ENDPOINT\",\"region\":\"us-east-1\",\"bucket\":\"$S3_BUCKET\",\"prefix\":\"base/dir\",\"accessKeyId\":\"$S3_KEY\",\"secretAccessKey\":\"$S3_SECRET\",\"pathStyle\":true}}")
S3ID=$(echo "$R" | jget "d['id']"); check "create S3 mount" 1 "$(test -n "$S3ID" && echo 1 || echo 0)"
R=$(curl -s -X POST "$B/api/mounts" -H "$J" -d "{\"path\":\"/mt-dav\",\"type\":\"webdav\",\"config\":{\"url\":\"$DAV_URL\",\"username\":\"$DAV_USER\",\"password\":\"$DAV_PASS\"}}")
DVID=$(echo "$R" | jget "d['id']"); check "create WebDAV mount" 1 "$(test -n "$DVID" && echo 1 || echo 0)"
check "test S3 connection" 200 "$(post mounts/test "{\"id\":\"$S3ID\"}")"
check "test WebDAV connection" 200 "$(post mounts/test "{\"id\":\"$DVID\"}")"
check "bad S3 secret rejected (signature check)" 502 "$(post mounts/test "{\"type\":\"s3\",\"config\":{\"endpoint\":\"$S3_ENDPOINT\",\"bucket\":\"$S3_BUCKET\",\"accessKeyId\":\"$S3_KEY\",\"secretAccessKey\":\"wrong\",\"pathStyle\":true}}")"
check "bad WebDAV password rejected" 502 "$(post mounts/test "{\"type\":\"webdav\",\"config\":{\"url\":\"$DAV_URL\",\"username\":\"$DAV_USER\",\"password\":\"wrong\"}}")"

for M in mt-s3 mt-dav; do
  check "[$M] list root" 200 "$(code "$B/api/list?path=/$M")"
  check "[$M] mkdir" 200 "$(post mkdir "{\"path\":\"/$M/Ünï dir & co\"}")"
  check "[$M] mkdir again -> 409" 409 "$(post mkdir "{\"path\":\"/$M/Ünï dir & co\"}")"
  check "[$M] upload big" 200 "$(upload /tmp/mt.big "/$M/Ünï dir & co/big file.bin")"
  P="%2F$M%2F%C3%9Cn%C3%AF%20dir%20%26%20co%2Fbig%20file.bin"
  curl -s "$B/api/download?path=$P" -o /tmp/mt.dl
  check "[$M] full download matches" same "$(same /tmp/mt.big /tmp/mt.dl)"
  curl -s -H "Range: bytes=8388000-8389999" "$B/api/download?path=$P" -o /tmp/mt.r
  tail -c +8388001 /tmp/mt.big | head -c 2000 > /tmp/mt.re
  check "[$M] ranged download matches" same "$(same /tmp/mt.r /tmp/mt.re)"
  check "[$M] range status" 206 "$(code -H 'Range: bytes=0-0' "$B/api/download?path=$P")"
  check "[$M] rename file" 200 "$(post move "{\"from\":\"/$M/Ünï dir & co/big file.bin\",\"to\":\"/$M/Ünï dir & co/renamed.bin\"}")"
  check "[$M] rename folder" 200 "$(post move "{\"from\":\"/$M/Ünï dir & co\",\"to\":\"/$M/moved dir\"}")"
  L=$(curl -s "$B/api/list?path=/$M/moved%20dir" | jget "','.join(i['name'] for i in d['items'])")
  check "[$M] listing after renames" "renamed.bin" "$L"
  check "[$M] text write" 200 "$(code -X PUT "$B/api/write?path=%2F$M%2Fnote.md&create=1" --data-binary '# note')"
done

# cross-backend copy / move (streamed file by file)
check "upload to D1" 200 "$(upload /tmp/mt.small /mt-src.bin)"
check "copy D1 → S3" 200 "$(post copy '{"from":"/mt-src.bin","to":"/mt-s3/from-d1.bin"}')"
curl -s "$B/api/download?path=%2Fmt-s3%2Ffrom-d1.bin" -o /tmp/mt.dl
check "D1 → S3 content" same "$(same /tmp/mt.small /tmp/mt.dl)"
check "copy S3 folder → WebDAV" 200 "$(post copy '{"from":"/mt-s3/moved dir","to":"/mt-dav/from-s3"}')"
curl -s "$B/api/download?path=%2Fmt-dav%2Ffrom-s3%2Frenamed.bin" -o /tmp/mt.dl
check "S3 → WebDAV content" same "$(same /tmp/mt.big /tmp/mt.dl)"
check "move WebDAV → D1" 200 "$(post move '{"from":"/mt-dav/note.md","to":"/mt-note.md"}')"
check "WebDAV → D1 content" "# note" "$(curl -s "$B/api/download?path=%2Fmt-note.md")"
check "moved source gone" 404 "$(code "$B/api/stat?path=%2Fmt-dav%2Fnote.md")"

# shares of files on a mount (direct links; folders cannot be shared)
TK=$(curl -s -X POST "$B/api/shares" -H "$J" -d '{"path":"/mt-s3/from-d1.bin"}' | jget "d['share']['token']")
curl -s "$B/d/$TK/from-d1.bin" -o /tmp/mt.dl
check "share direct (S3 file)" same "$(same /tmp/mt.small /tmp/mt.dl)"
check "share direct range (S3 file)" 206 "$(code -H 'Range: bytes=100-200' "$B/d/$TK")"
DT=$(curl -s -X POST "$B/api/shares" -H "$J" -d '{"path":"/mt-dav/from-s3/renamed.bin"}' | jget "d['share']['token']")
check "share direct range (WebDAV file)" 206 "$(code -H 'Range: bytes=5-9' "$B/d/$DT/renamed.bin")"
check "folder share on a mount rejected" 400 "$(post shares '{"path":"/mt-dav/from-s3"}')"
curl -s -o /dev/null -X DELETE "$B/api/shares/$TK"; curl -s -o /dev/null -X DELETE "$B/api/shares/$DT"

# S3 multipart: abort and failed finish leave nothing behind (no object, no open upload)
s3mpu() { python3 - "$S3_ENDPOINT" "$S3_KEY" "$S3_SECRET" "$S3_BUCKET" <<'PY'
import sys, boto3
e, k, sec, b = sys.argv[1:5]
c = boto3.client('s3', endpoint_url=e, aws_access_key_id=k, aws_secret_access_key=sec, region_name='us-east-1')
print(len(c.list_multipart_uploads(Bucket=b).get('Uploads', [])))
PY
}
BASE_MPU=$(s3mpu)
INIT=$(curl -s -X POST "$B/api/upload-init" -H "$J" -d '{"path":"/mt-s3/aborted.bin","size":20000000}')
AU=$(echo "$INIT" | jget "d['id']"); PIECE=$(echo "$INIT" | jget "d['pieceSize']")
dd if=/tmp/mt.big bs="$PIECE" skip=0 count=1 of=/tmp/mt.piece status=none
check "S3 part upload" 200 "$(code -X POST "$B/api/upload-piece?id=$AU&seq=0" --data-binary @/tmp/mt.piece)"
check "S3 multipart open" $((BASE_MPU+1)) "$(s3mpu)"
check "S3 upload-abort" 200 "$(post upload-abort "{\"id\":\"$AU\"}")"
check "S3 abort → multipart aborted" "$BASE_MPU" "$(s3mpu)"
check "S3 abort → session gone" 404 "$(code -X POST "$B/api/upload-piece?id=$AU&seq=1" --data-binary @/tmp/mt.piece)"
check "S3 abort → no object" 404 "$(code "$B/api/stat?path=%2Fmt-s3%2Faborted.bin")"
INIT=$(curl -s -X POST "$B/api/upload-init" -H "$J" -d '{"path":"/mt-s3/incomplete.bin","size":20000000}')
FU=$(echo "$INIT" | jget "d['id']")
code -X POST "$B/api/upload-piece?id=$FU&seq=0" --data-binary @/tmp/mt.piece >/dev/null
check "S3 finish with missing parts -> 400" 400 "$(post upload-finish "{\"id\":\"$FU\",\"size\":20000000}")"
check "S3 failed finish → no object" 404 "$(code "$B/api/stat?path=%2Fmt-s3%2Fincomplete.bin")"
check "S3 failed finish → multipart aborted" "$BASE_MPU" "$(s3mpu)"

# direct (presigned) links
curl -s -o /dev/null -X PUT "$B/api/mounts/$S3ID" -H "$J" -d "{\"config\":{\"endpoint\":\"$S3_ENDPOINT\",\"region\":\"us-east-1\",\"bucket\":\"$S3_BUCKET\",\"prefix\":\"base/dir\",\"accessKeyId\":\"$S3_KEY\",\"pathStyle\":true,\"directLink\":true}}"
check "direct-link mount → 302" 302 "$(code "$B/api/download?path=%2Fmt-s3%2Ffrom-d1.bin")"
LOC=$(curl -s -o /dev/null -w "%{redirect_url}" "$B/api/download?path=%2Fmt-s3%2Ffrom-d1.bin")
echo "$LOC" | grep -q 'X-Amz-Signature=' && check "presigned URL" ok ok || check "presigned URL" ok "$LOC"
curl -s -o /dev/null -X PUT "$B/api/mounts/$S3ID" -H "$J" -d "{\"config\":{\"endpoint\":\"$S3_ENDPOINT\",\"region\":\"us-east-1\",\"bucket\":\"$S3_BUCKET\",\"prefix\":\"base/dir\",\"accessKeyId\":\"$S3_KEY\",\"pathStyle\":true,\"directLink\":false}}"
check "secret kept after edits (connection still works)" 200 "$(post mounts/test "{\"id\":\"$S3ID\"}")"

# built-in WebDAV server reaching into mounts
P=$(curl -s -X PROPFIND -H 'Depth: 1' "$B/dav/mt-s3/")
echo "$P" | grep -q '/dav/mt-s3/from-d1.bin' && check "PROPFIND into S3 mount" ok ok || check "PROPFIND into S3 mount" ok missing
check "dav PUT into WebDAV mount" 201 "$(echo 'via dav' | code -T - "$B/dav/mt-dav/via-dav.txt")"
check "dav GET from WebDAV mount" "via dav" "$(curl -s "$B/dav/mt-dav/via-dav.txt")"
check "dav MOVE WebDAV → S3" 201 "$(code -X MOVE -H "Destination: $B/dav/mt-s3/via-dav.txt" "$B/dav/mt-dav/via-dav.txt")"
check "dav GET range from S3 mount" "dav" "$(curl -s -H 'Range: bytes=4-6' "$B/dav/mt-s3/via-dav.txt")"
check "dav MKCOL in S3 mount" 201 "$(code -X MKCOL "$B/dav/mt-s3/dav-col")"
check "dav COPY inside S3 mount" 201 "$(code -X COPY -H "Destination: $B/dav/mt-s3/via-dav-copy.txt" "$B/dav/mt-s3/via-dav.txt")"
check "dav DELETE mount root refused" 403 "$(code -X DELETE "$B/dav/mt-s3")"

# mount folder rename re-points the mount (no remote change); delete refused in file view
check "rename mount folder" 200 "$(post move '{"from":"/mt-dav","to":"/mt-dav2"}')"
check "renamed mount lists" 200 "$(code "$B/api/list?path=/mt-dav2/from-s3")"
check "delete mount folder via file API refused" 400 "$(post delete '{"path":"/mt-dav2"}')"

# cleanup (remote data deleted explicitly, then mounts removed)
for P in "/mt-s3/moved dir" /mt-s3/note.md /mt-s3/from-d1.bin /mt-s3/via-dav.txt /mt-s3/via-dav-copy.txt /mt-s3/dav-col \
         "/mt-dav2/moved dir" /mt-dav2/from-s3 /mt-src.bin /mt-note.md; do
  check "cleanup $P" 200 "$(post delete "{\"path\":\"$P\"}")"
done
check "S3 mount empty after cleanup" "" "$(curl -s "$B/api/list?path=/mt-s3" | jget "','.join(i['name'] for i in d['items'])")"
check "remove S3 mount" 200 "$(code -X DELETE "$B/api/mounts/$S3ID")"
check "remove WebDAV mount" 200 "$(code -X DELETE "$B/api/mounts/$DVID")"

echo ""
echo "RESULT: $PASS passed, $FAIL failed"
