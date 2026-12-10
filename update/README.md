# update/ — 安装包分发目录

这个目录只放两样东西：

```
update/
├── version.json   # 版本元数据（本文件所在目录，需手工维护）
├── app.apk        # 真正的安装包（自行放入，仓库里不放）
└── README.md
```

## 1. `version.json` 字段

| 字段 | 说明 |
|---|---|
| `version` | 版本名，必须与 `android/app/build.gradle` 的 `versionName` 一致 |
| `versionCode` | 整数递增版本号，必须与 `build.gradle` 的 `versionCode` 一致（App 用它判断是否更新） |
| `releasedAt` | 发布日，`YYYY-MM-DD` |
| `size` | APK 字节数；填 `0` 时服务端会用 `update/app.apk` 的真实大小补齐 |
| `changelog` | 更新说明数组，一条一句中文，面板按顺序显示 |
| `apkUrl` | 下载地址。留 `"/update/app.apk"` 用本地分发；文件不存在时 `/api/app/version` 会自动返回空串（前端显示「安装包暂未上传」，不会给 404 链接） |
| `force` | `true` 时更新面板不可关闭（强更） |
| `minVersion` | 低于此版本的客户端应强制更新（当前前端只展示，不阻塞启动） |

## 2. 如何发一版

1. 改 `android/app/build.gradle`：`versionCode +1`、`versionName` 改成新版本号。
2. 同步改 `index.html` 的两个 meta（`tg-app-version` / `tg-app-version-code`），三处必须一致，否则更新判定会错。
3. 构建 APK：`cd android && ./gradlew assembleRelease`（或 Android Studio → Build APK）。
4. 把产物拷成 `update/app.apk`。
5. 改 `update/version.json`：`version` / `versionCode` / `releasedAt` / `changelog`。
6. 重启本地代理（或让静态服务刷新），手机端「我的 → 检查更新」即可看到新版本。

> 版本号只允许单调递增；`versionCode` 必须大于旧值，App 才认为有更新。

## 3. 签名提醒

- 发布给用户的 APK 必须用**同一个 keystore** 签名，否则 Android 会拒绝覆盖安装（提示「应用未安装」）。
- keystore 与密码不要提交到仓库；推荐在 `~/.gradle/gradle.properties` 或 CI secret 里配置。
- 调试用的 `assembleDebug` 产物签的是 debug key，只能自己装，不能用来覆盖已安装的正式版。

## 4. 服务端行为

- `GET /api/app/version`：优先读环境变量 `TG_UPDATE_URL` 指向的远端 JSON（失败回落本目录 `version.json`）。
- `GET /update/app.apk`：静态服务直接下发，`Content-Type: application/vnd.android.package-archive`。
- 不要伪造 apk 文件：没有真实产物时，`apkUrl` 会返回空串，前端显示「安装包暂未上传」。
