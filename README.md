# APK 本地工作台

纯浏览器端 APK / XAPK / APKS / APKM 解包、编辑与重签名工具。**不上传文件、不需要令牌、不需要后端、不需要联网。**

在线地址：

- Cloudflare Pages：https://apk-web-repack.pages.dev/
- GitHub Pages：https://bht1346.github.io/apk-web-repack/

## 功能

1. 打开页面先弹上传框，支持 APK / XAPK / APKS / APKM / ZIP，本地拆解容器并列出内嵌 `base.apk` 与 split
2. 解析二进制 `AndroidManifest.xml`，表单方式修改包名、versionCode、versionName、minSdk、targetSdk（重建 AXML 字符串池与整数属性写回，不受包名长度限制）
3. 左侧按 APK 内部路径构建可折叠的层级目录树（点目录展开/收起、支持路径筛选与全展开/全收起），单文件可预览或单独保存；PNG / JPG / GIF / WebP / BMP 按真实文件头与图像解码校验后预览，损坏或声明类型与内容不符时提示「该文件已损坏，无法打开」；DEX / `resources.arsc` / `.so` 等正常二进制文件则提示「无法预览此文件」并说明文件本身正常，可单文件导出；明文 XML / TXT 等可直接编辑
4. 移除旧 `META-INF` 签名，生成随机 CN / 序列号的 RSA-2048 自签名证书（有效期默认 1 天），按 AOSP APK Signature Scheme v2 写入签名块（4096 字节对齐、1MB 分块摘要、EOCD 偏移替换），未压缩条目 4 字节对齐
5. 一键下载成品 APK，已通过 Android 官方 `apksigner verify`（v2 scheme: true）

## 使用范围

仅用于自有应用调试、逆向学习与鸿蒙/安卓设备上的本地重打包需求。

## 限制

- 仅输出 v2 签名，适用于 Android 7.0+ 与鸿蒙；Android 6.0 及以下不支持
- 改包名只改 manifest 的 `package` 属性，不改 `classes.dex` 类包名与 `resources.arsc`
- 不含原版 aapt2 资源编译；`res/` 下的明文 XML 可直接编辑，但二进制 `resources.arsc`、9-patch、复杂样式继承未做完整回编译
- 带签名校验或加固壳的应用重签后会失效；Android 安装不因证书过期拒装，「1 天」是随机身份与过期标记
