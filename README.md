# TalkGhost · 中国灵异网 App

一个 Capacitor + Android WebView 阅读类 App。前端是网页（HTML/CSS/JS），跑在 Android WebView 里；原生 Kotlin 层在本地起一个 HTTP 代理，前端所有网络请求都走这个代理去站点取数据。

- **包名**：`com.talkghost.reader`
- **当前版本**：3.0.10（versionCode 30010）
- **数据源**：https://www.talkghost.com （WordPress + b2 主题，提供 wp-json REST 接口）
- **功能**：文章阅读、朗读（TTS）、点赞、评论、签到、用户中心、应用内更新（OTA）

## 架构

网页负责界面与交互，Kotlin 代理负责「网络 + 原生能力（TTS/文件/安装 APK）」，两者通过本地 HTTP 通信。

```
index.html / styles.css / app.js / js/**   前端源码
web/                                      npm run sync:web 产物，会被打进 APK
android/.../proxy/                        原生本地代理（Kotlin）
server.py                                 桌面版代理（Python 参考实现）
cloudrun-tts/                             云端 TTS 合成服务
update/version.json                       应用内更新的版本真源
```

一句话理解：**网页负责界面，Kotlin 代理负责网络与原生能力，两者通过本地 HTTP 通信。**

## 关键机制

1. **改前端要同步**：改完 `index.html / styles.css / app.js / js/**` 后，必须 `npm run sync:web` 同步进 `web/`，否则 APK 还是旧页面。
2. **版本号两处一致**：`android/app/build.gradle` 的 `versionCode` 与 `update/version.json` 必须一致。
3. **签名即身份**：同包名 + 同签名才能覆盖安装，换签名需先卸载旧版。
4. **本地代理是数据入口**：前端不直连站点，所有 `/api/*` 由 `Router.kt` 处理，返回结构要和 `server.py` 对齐。

## 本地预览

```bash
npm install
npm run sync:web
# 用任意静态服务器预览 web/
```

## 出包与分发

打 tag（`v*`）会自动触发 GitHub Actions 云端出包并发布 Release，详见 `.github/workflows/android-apk.yml` 与 `docs/build-apk.md`。

出 Release 前需在仓库 Settings → Secrets and variables → Actions 配置：
`KEYSTORE_BASE64` / `KEYSTORE_PASSWORD` / `KEY_ALIAS` / `KEY_PASSWORD`。

## 文档

- `docs/build-apk.md` —— 出包指南
- `docs/architecture/` —— 架构设计
- `docs/prd-v2.md` —— 产品需求
- `docs/qa-report-v2.md` —— QA 报告
