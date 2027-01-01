#!/usr/bin/env bash
# apktool-remote — 由 GitHub Actions workflow_dispatch 调用
# 作业分支 job-<id> 上的目录约定：
#   in/<id>/input.apk      上传的原始 APK（XAPK/APKS 由浏览器先解出 base.apk）
#   in/<id>/meta.json      前端提交的参数 JSON（decode / build 选项）
#   in/<id>/patch.zip      build 模式：delta 补丁（patch.json + files/*）
#   out/<id>/status.json   状态：running / done / error
#   out/<id>/log.txt       apktool / signer 原始输出
#   out/<id>/decoded.zip   decode 模式产物：反编译出的目录树
#   out/<id>/signed.apk    build 模式产物：已签名 APK
set -euo pipefail

ROOT="$GITHUB_WORKSPACE/job"
IN_DIR="$ROOT/in/$JOB_ID"
OUT_DIR="$ROOT/out/$JOB_ID"
WORK="$ROOT/_work/$JOB_ID"
TOOLS="${TOOLS_DIR:-$RUNNER_TEMP/apktools}"
APKTOOL_JAR="$TOOLS/apktool.jar"
SIGNER_JAR="$TOOLS/uber-apk-signer.jar"

mkdir -p "$OUT_DIR" "$WORK"
: > "$OUT_DIR/log.txt"

log() { printf '%s\n' "$*" | tee -a "$OUT_DIR/log.txt"; }

write_status() {
  python3 - "$OUT_DIR/status.json" "$1" "$2" "$3" <<'PY'
import json, sys, datetime
path, state, mode, msg = sys.argv[1:5]
with open(path, 'w', encoding='utf-8') as f:
    json.dump({'state': state, 'mode': mode, 'message': msg,
               'updated_at': datetime.datetime.now(datetime.timezone.utc).isoformat()},
              f, ensure_ascii=False, indent=2)
PY
}

commit_and_push() {
  local label="$1"
  git -C "$ROOT" config user.name "apktool-remote[bot]"
  git -C "$ROOT" config user.email "41898282+github-actions[bot]@users.noreply.github.com"
  git -C "$ROOT" add -A
  if git -C "$ROOT" diff --cached --quiet; then
    log "[git] 无变更需要提交"
    return 0
  fi
  git -C "$ROOT" commit -m "job ${JOB_ID}: ${label}" --quiet
  git -C "$ROOT" push --quiet origin "HEAD:${JOB_REF}"
}

on_error() {
  local code="$1" line="$2"
  log ""
  log "[ERROR] 作业在第 ${line} 行失败，退出码 ${code}"
  write_status error "$MODE" "执行失败（退出码 ${code}），请查看日志"
  commit_and_push "error" || true
  exit "$code"
}
trap 'on_error $? $LINENO' ERR

# 由 meta.json 的白名单选项生成 NUL 分隔的 argv，杜绝任意参数注入
build_argv() {
  python3 - "$IN_DIR/meta.json" "$MODE" > "$WORK/args.nul" <<'PY'
import json, sys

meta = json.load(open(sys.argv[1], encoding='utf-8'))
mode = sys.argv[2]
opts = (meta.get('decode') if mode == 'decode' else meta.get('build')) or {}
args = []

if mode == 'decode':
    flags = [
        ('force', '-f'), ('no_res', '-r'), ('no_src', '-s'),
        ('only_manifest', '--only-manifest'), ('all_src', '-a'),
        ('no_debug_info', '--no-debug-info'), ('keep_broken_res', '--keep-broken-res'),
        ('ignore_raw_values', '--ignore-raw-values'), ('no_assets', '--no-assets'),
        ('match_original', '--match-original'),
    ]
    for key, flag in flags:
        if opts.get(key): args.append(flag)
    jobs = int(opts.get('jobs') or 0)
    if 1 <= jobs <= 8: args += ['-j', str(jobs)]
    rm = opts.get('res_resolve_mode')
    if rm in ('default', 'greedy', 'lazy'): args += ['--res-resolve-mode', rm]
else:
    flags = [
        ('force', '-f'), ('debuggable', '--debuggable'),
        ('no_crunch', '--no-crunch'), ('net_sec_conf', '--net-sec-conf'),
        ('copy_original', '--copy-original'),
    ]
    for key, flag in flags:
        if opts.get(key): args.append(flag)
    jobs = int(opts.get('jobs') or 0)
    if 1 <= jobs <= 8: args += ['-j', str(jobs)]

sys.stdout.write('\0'.join(args) + ('\0' if args else ''))
PY
}

# ---------- 开始 ----------
log "[apktool-remote] job=${JOB_ID} mode=${MODE}"
log "[apktool-remote] apktool $(java -jar "$APKTOOL_JAR" v 2>&1 | head -n 1)"
write_status running "$MODE" "正在执行 ${MODE}..."
commit_and_push "start"

if [[ ! -f "$IN_DIR/input.apk" ]]; then
  log "[ERROR] 缺少输入文件 in/${JOB_ID}/input.apk"
  write_status error "$MODE" "缺少输入 APK"
  commit_and_push "error"
  exit 1
fi
if [[ ! -f "$IN_DIR/meta.json" ]]; then
  log "[ERROR] 缺少 in/${JOB_ID}/meta.json"
  write_status error "$MODE" "缺少作业参数"
  commit_and_push "error"
  exit 1
fi

build_argv
mapfile -d '' -t APKTOOL_ARGS < "$WORK/args.nul"
log "[apktool] 参数: ${APKTOOL_ARGS[*]:-<无>}"

# ---------- DECODE ----------
if [[ "$MODE" == "decode" ]]; then
  log "[apktool] 执行: apktool d ${APKTOOL_ARGS[*]:-} -o decoded input.apk"
  set +e
  java -jar "$APKTOOL_JAR" d "${APKTOOL_ARGS[@]}" -o "$WORK/decoded" "$IN_DIR/input.apk" 2>&1 | tee -a "$OUT_DIR/log.txt"
  RC=${PIPESTATUS[0]}
  set -e
  if [[ "$RC" -ne 0 ]]; then
    log "[ERROR] apktool d 退出码 ${RC}"
    write_status error "$MODE" "apktool decode 失败（退出码 ${RC}）"
    commit_and_push "error"
    exit "$RC"
  fi

  FILE_COUNT=$(find "$WORK/decoded" -type f | wc -l)
  log "[apktool] 反编译完成，共 ${FILE_COUNT} 个文件，正在打包结果..."
  (cd "$WORK/decoded" && zip -r -q -y "$OUT_DIR/decoded.zip" .)
  python3 - "$OUT_DIR/decode_meta.json" "$FILE_COUNT" "$IN_DIR/meta.json" <<'PY'
import json, sys, datetime
opts = json.load(open(sys.argv[3], encoding='utf-8')).get('decode', {})
with open(sys.argv[1], 'w', encoding='utf-8') as f:
    json.dump({'file_count': int(sys.argv[2]), 'decode_options': opts,
               'created_at': datetime.datetime.now(datetime.timezone.utc).isoformat()},
              f, ensure_ascii=False, indent=2)
PY
  write_status done "$MODE" "反编译完成，共 ${FILE_COUNT} 个文件"
  commit_and_push "decode done"
  log "[apktool-remote] DONE"
  exit 0
fi

# ---------- BUILD ----------
if [[ "$MODE" != "build" ]]; then
  log "[ERROR] 未知模式: $MODE"
  write_status error "$MODE" "未知模式"
  commit_and_push "error"
  exit 1
fi

# meta.json 中的 decode 参数用于重建基础目录
python3 - "$IN_DIR/meta.json" "$WORK/decode.nul" <<'PY'
import json, sys
opts = (json.load(open(sys.argv[1], encoding='utf-8')).get('decode') or {})
args = []
flags = [
    ('force', '-f'), ('no_res', '-r'), ('no_src', '-s'),
    ('only_manifest', '--only-manifest'), ('all_src', '-a'),
    ('no_debug_info', '--no-debug-info'), ('keep_broken_res', '--keep-broken-res'),
    ('ignore_raw_values', '--ignore-raw-values'), ('no_assets', '--no-assets'),
    ('match_original', '--match-original'),
]
for k, f in flags:
    if opts.get(k): args.append(f)
j = int(opts.get('jobs') or 0)
if 1 <= j <= 8: args += ['-j', str(j)]
rm = opts.get('res_resolve_mode')
if rm in ('default', 'greedy', 'lazy'): args += ['--res-resolve-mode', rm]
open(sys.argv[2], 'wb').write(b'\0'.join(a.encode() for a in args) + (b'\0' if args else b''))
PY
mapfile -d '' -t DECODE_ARGS < "$WORK/decode.nul"

log "[apktool] 重建原始目录: apktool d ${DECODE_ARGS[*]:-} -o decoded input.apk"
set +e
java -jar "$APKTOOL_JAR" d "${DECODE_ARGS[@]}" -o "$WORK/decoded" "$IN_DIR/input.apk" 2>&1 | tee -a "$OUT_DIR/log.txt"
RC=${PIPESTATUS[0]}
set -e
if [[ "$RC" -ne 0 ]]; then
  log "[ERROR] 重建目录失败，退出码 ${RC}"
  write_status error "$MODE" "decode 重建失败（退出码 ${RC}）"
  commit_and_push "error"
  exit "$RC"
fi

# 应用浏览器编辑的补丁
if [[ -f "$IN_DIR/patch.zip" ]]; then
  mkdir -p "$WORK/patch"
  python3 -m zipfile -e "$IN_DIR/patch.zip" "$WORK/patch"
  python3 - "$WORK/patch/patch.json" "$WORK/patch/files" "$WORK/decoded" <<'PY'
import json, os, shutil, sys
patch_json, files_dir, decoded = sys.argv[1:4]
if not os.path.exists(patch_json):
    sys.exit(0)
p = json.load(open(patch_json, encoding='utf-8'))
for rel in p.get('delete', []):
    target = os.path.normpath(os.path.join(decoded, rel))
    if os.path.isabs(rel) or rel.startswith('..') or not target.startswith(os.path.abspath(decoded) + os.sep):
        raise ValueError('非法删除路径: ' + rel)
    if os.path.isfile(target): os.remove(target)
for rel in p.get('files', []):
    src = os.path.normpath(os.path.join(files_dir, rel))
    dst = os.path.normpath(os.path.join(decoded, rel))
    if os.path.isabs(rel) or rel.startswith('..') or not dst.startswith(os.path.abspath(decoded) + os.sep):
        raise ValueError('非法写入路径: ' + rel)
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    shutil.copyfile(src, dst)
print('[patch] 写入 %d 个文件，删除 %d 个文件' % (len(p.get('files', [])), len(p.get('delete', []))))
PY
  tee -a "$OUT_DIR/log.txt" <<< "[patch] 已应用浏览器端编辑补丁"
fi

log "[apktool] 执行: apktool b ${APKTOOL_ARGS[*]:-} -o unsigned.apk decoded"
set +e
java -jar "$APKTOOL_JAR" b "${APKTOOL_ARGS[@]}" -o "$WORK/unsigned.apk" "$WORK/decoded" 2>&1 | tee -a "$OUT_DIR/log.txt"
RC=${PIPESTATUS[0]}
set -e
if [[ "$RC" -ne 0 ]]; then
  log "[ERROR] apktool b 退出码 ${RC}"
  write_status error "$MODE" "apktool build 失败（退出码 ${RC}）"
  commit_and_push "error"
  exit "$RC"
fi

# 每次生成随机 1 天有效期证书（天数由 meta.json 指定，默认 1）
CERT_DAYS=$(python3 -c "import json,sys; v=json.load(open(sys.argv[1])).get('build',{}).get('cert_days',1); print(int(v) if 1<=int(v)<=3650 else 1)" "$IN_DIR/meta.json")
CN="APKWeb-$(openssl rand -hex 3)"
KS_PASS="pw$(openssl rand -hex 12)"
log "[sign] 生成随机证书 CN=${CN} 有效期=${CERT_DAYS} 天"
keytool -genkeypair -keystore "$WORK/sign.jks" -storetype PKCS12 \
  -alias webkey -keyalg RSA -keysize 2048 -validity "$CERT_DAYS" \
  -storepass "$KS_PASS" -keypass "$KS_PASS" \
  -dname "CN=${CN}, OU=APKWeb, O=Local, C=CN" 2>&1 | tee -a "$OUT_DIR/log.txt"

mkdir -p "$WORK/signed"
log "[sign] zipalign + v1/v2/v3 签名"
set +e
java -jar "$SIGNER_JAR" -a "$WORK/unsigned.apk" -o "$WORK/signed" \
  --ks "$WORK/sign.jks" --ksAlias webkey --ksPass "$KS_PASS" --ksKeyPass "$KS_PASS" \
  --allowResign 2>&1 | tee -a "$OUT_DIR/log.txt"
RC=${PIPESTATUS[0]}
set -e
if [[ "$RC" -ne 0 ]]; then
  log "[ERROR] 签名失败，退出码 ${RC}"
  write_status error "$MODE" "签名失败（退出码 ${RC}）"
  commit_and_push "error"
  exit "$RC"
fi

SIGNED_APK=$(find "$WORK/signed" -maxdepth 1 -type f -name '*.apk' | head -n 1)
if [[ -z "$SIGNED_APK" ]]; then
  log "[ERROR] 未找到签名产物"
  write_status error "$MODE" "未找到签名产物"
  commit_and_push "error"
  exit 1
fi
cp "$SIGNED_APK" "$OUT_DIR/signed.apk"
SIZE=$(stat -c %s "$OUT_DIR/signed.apk")
write_status done "$MODE" "构建与签名完成（${SIZE} 字节，CN=${CN}）"
commit_and_push "build done"
log "[apktool-remote] DONE (${SIZE} bytes)"
