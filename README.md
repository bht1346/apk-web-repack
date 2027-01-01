# APK 网页重打包

纯静态、纯浏览器本地运行的 APK 改包名 + 随机一日签名重打包工具。零依赖、无后端、不上传文件，适合部署到 GitHub Pages 后在手机浏览器直接打开。

## 功能

- 拖入或选择 APK，解析 `AndroidManifest.xml`（AXML）读取包名、版本、minSdk/targetSdk 与条目数
- 通过重建 AXML 字符串池修改 `manifest` 的 `package` 属性（支持新包名任意长度）
- 移除旧的 `META-INF` v1 签名文件，生成随机 RSA-2048 / SHA-256 自签名 X.509 证书（有效期 1 天）
- 按 [APK Signature Scheme v2](https://source.android.com/docs/security/features/apksigning/v2) 写入签名块（4096 字节对齐 + 1MB 分块摘要），未压缩条目 4 字节对齐
- 输出可直接下载安装的 `.apk`

## 原理

APK 本质是 ZIP。本工具在浏览器内存中：

1. 解析 ZIP 中央目录与本地头，保留未修改条目的原始压缩字节
2. 解压 `AndroidManifest.xml`，定位 `package` 属性在 AXML 字符串池中的索引，重建该字符串池并更新 XML 总长度
3. 用 WebCrypto 生成随机密钥与自签名证书，手写 DER 编码 X.509
4. 重建 ZIP 并插入 `APK Sig Block 42`（ID `0x7109871a`），按 v2 规范对「ZIP 条目 + 中央目录 + EOCD（其中 CD 偏移按规范替换为签名块偏移）」做分块 SHA-256 摘要并签名

全部逻辑位于 `zip.js`、`axml.js`、`crypto.js`、`v2signer.js`，可独立阅读与审计。

## 用法

直接访问本仓库的 GitHub Pages 页面，选择 APK，填写新包名（或留空保持原样），点击「重打包并生成签名」后下载。需要浏览器支持 WebCrypto（HTTPS 或 localhost）。

## 限制与注意

- 仅用于**自有应用调试、逆向学习与安全研究**；请勿篡改或重新分发他人应用，也不要用于绕过授权、付费或安全机制
- 改包名只改 `AndroidManifest.xml` 的 `package` 属性，不改 `classes.dex` 中的类包名和 `resources.arsc`；部分应用安装后可能运行异常
- 输出为 v2 签名（Android 7.0+ / 鸿蒙兼容），不含 v1 签名，Android 6.0 及以下不可安装
- Android 安装校验不会因为证书超过有效期而拒绝安装；「1 天有效期」是随机身份标识与过期时间标记，不是强制失效机制
- 带签名校验（签名比对 / 完整性校验 / 加固壳）的应用重签名后会失效
- 不支持 ZIP64 与 AXML 样式池；不处理 `AndroidManifest.xml` 为明文 XML 的特殊包

## 在线体验

- GitHub Pages：https://bht1346.github.io/apk-web-repack/
- Cloudflare Pages：https://apk-web-repack.pages.dev/
