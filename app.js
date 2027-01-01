/* app.js — 页面交互 */
(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const Z = window.ApkZip, A = window.ApkAxml, S = window.ApkV2Signer;
  let currentFile = null, currentBytes = null, currentInfo = null, lastResult = null;

  function fmtSize(n) {
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1024 / 1024).toFixed(2) + ' MB';
  }
  function setStatus(text, kind) {
    const el = $('status');
    el.textContent = text;
    el.className = 'status ' + (kind || '');
  }
  function randomPkg() {
    const hex = () => Array.from(crypto.getRandomValues(new Uint8Array(3))).map(b => b.toString(16).padStart(2, '0')).join('');
    return 'com.local.repack' + hex();
  }
  function renderInfo(info, zip) {
    currentInfo = info;
    $('info').hidden = false;
    $('f-package').textContent = info.packageName || '（未识别）';
    $('f-version').textContent = [info.versionName, info.versionCode != null ? '(' + info.versionCode + ')' : ''].filter(Boolean).join(' ') || '—';
    $('f-sdk').textContent = info.minSdk != null ? `min ${info.minSdk}` + (info.targetSdk != null ? ` / target ${info.targetSdk}` : '') : '—';
    $('f-entries').textContent = zip.entries.length + ' 个';
    $('f-v2').textContent = zip.signingBlockOffset !== null ? '已有签名块（将被替换）' : '无签名块';
    $('new-pkg').placeholder = info.packageName ? '留空则保持 ' + info.packageName : '例如 com.example.app';
  }

  async function loadFile(file) {
    if (!file) return;
    currentFile = file;
    lastResult = null;
    $('result').hidden = true;
    $('picked').hidden = true;
    $('info').hidden = true;
    $('run').disabled = true;
    setStatus('正在读取 ' + file.name + ' …');
    try {
      currentBytes = new Uint8Array(await file.arrayBuffer());
      const zip = Z.parse(currentBytes);
      const manifest = zip.entries.find(e => e.name === 'AndroidManifest.xml');
      if (!manifest) throw new Error('这不是有效的 APK：缺少 AndroidManifest.xml');
      const info = A.parse(await Z.entryData(manifest)).info;
        $('file-name').textContent = file.name;
      $('file-size').textContent = fmtSize(file.size);
      $('picked').hidden = false;
      renderInfo(info, zip);
      setStatus('已就绪。文件仅在浏览器内存中处理，不会上传。', 'ok');
      $('run').disabled = false;
    } catch (e) {
      currentBytes = null; currentInfo = null;
      $('info').hidden = true;
      setStatus('读取失败：' + e.message, 'err');
    }
  }

  async function run() {
    if (!currentBytes) return;
    const pkg = $('new-pkg').value.trim();
    if (pkg && !/^[A-Za-z_][A-Za-z0-9_.]*$/.test(pkg)) {
      setStatus('包名只能包含字母、数字、下划线和点，且不能以数字开头', 'err'); return;
    }
    $('run').disabled = true;
    $('result').hidden = true;
    try {
      const res = await S.repackAndSign(currentBytes, {
        newPackageName: pkg,
        days: 1,
        onProgress: t => setStatus(t)
      });
      lastResult = res;
      $('r-package').textContent = res.change ? `${res.change.from} → ${res.change.to}` : res.info.packageName;
      $('r-size').textContent = `${fmtSize(res.info.originalSize)} → ${fmtSize(res.info.outputSize)}`;
      $('r-cn').textContent = res.cert.cn;
      $('r-serial').textContent = res.cert.serialHex;
      $('r-valid').textContent = res.cert.notBefore.toISOString().slice(0, 19).replace('T', ' ') + ' ~ ' +
                                res.cert.notAfter.toISOString().slice(0, 19).replace('T', ' ') + ' UTC';
      $('r-sha').textContent = res.cert.fingerprintHex;
      $('r-note').textContent = '已移除 ' + res.info.removedSignatures + ' 个旧签名文件，写入 APK Signature Scheme v2 签名块。';
      $('result').hidden = false;
      setStatus('完成！可下载重签名后的 APK。', 'ok');
    } catch (e) {
      setStatus('处理失败：' + e.message + (e.stack ? '' : ''), 'err');
      console.error(e);
    } finally {
      $('run').disabled = false;
    }
  }

  function download() {
    if (!lastResult) return;
    const pkg = (lastResult.change ? lastResult.change.to : lastResult.info.packageName) || 'repacked';
    const blob = new Blob([lastResult.output], { type: 'application/vnd.android.package-archive' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = pkg + '-resigned.apk';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  const drop = $('drop');
  drop.addEventListener('click', () => $('file').click());
  drop.addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('drag'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('drag'));
  drop.addEventListener('drop', e => {
    e.preventDefault(); drop.classList.remove('drag');
    loadFile(e.dataTransfer.files[0]);
  });
  $('file').addEventListener('change', e => loadFile(e.target.files[0]));
  $('random').addEventListener('click', () => { $('new-pkg').value = randomPkg(); });
  $('clear').addEventListener('click', () => { $('new-pkg').value = ''; });
  $('run').addEventListener('click', run);
  $('download').addEventListener('click', download);

  if (!window.crypto || !window.crypto.subtle) {
    setStatus('当前环境不支持 WebCrypto，请通过 HTTPS 网页或 localhost 打开（直接双击本地文件可能不可用）。', 'err');
    $('run').disabled = true;
  }
})();
