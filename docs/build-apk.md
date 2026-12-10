# 出包指南 · 中国灵异网 App（Capacitor Android）

> 目标：把当前仓库的网页层（`web/`）+ 内嵌 Kotlin 代理打进一个可安装的 APK。
> 本仓库**不在** CI/本机自动构建 APK，此处给出三条可复现路径。

---

## 0. 先明确三件事

1. **App 的页面来自仓库里的 `web/`**。改完 `index.html / styles.css / app.js / js/**` 之后，必须先
   `npm run sync:web` 把它们同步进 `web/`，否则打出来的 APK 还是旧页面。
2. **签名即身份**。Android 只允许「同包名 + 同签名」的 APK 覆盖安装；
   换签名或换包名，用户必须先卸载旧版。详见 §4。
3. **版本号即更新依据**。`android/app/build.gradle` 的 `versionCode`（整数，必须递增）与
   `update/version.json` 的 `versionCode` 必须一致，App 内的「检查更新」才能正确判断。

---

## 1. 环境要求

| 组件 | 版本 | 说明 |
|---|---|---|
| Node.js | 20 / 22 LTS | 用来跑 `sync:web` 与 `cap copy` |
| JDK | **21** | `android/app/build.gradle` 里 `sourceCompatibility = VERSION_21` |
| Android SDK | Platform **36** + Build-Tools **36.0.x** + Platform-Tools | `compileSdk = 36` |
| 环境变量 | `JAVA_HOME`、`ANDROID_HOME` | `ANDROID_HOME` 指向 SDK 根目录（含 `platforms/`、`build-tools/`） |

检查：

```bash
java -version          # 应显示 21.x
echo %JAVA_HOME%       # 有值
echo %ANDROID_HOME%    # 有值
```

> 最快的装法：装 **Android Studio**（自带 SDK 管理器与 JDK），在 SDK Manager 里勾选
> `Android 16 (API 36)`、`Android SDK Build-Tools 36`、`Android SDK Platform-Tools`。

---

## 2. 路线 A：命令行出 Debug 包（最快能装上手机）

```bash
cd talkghost-app
npm install                 # 首次；装 @capacitor/cli 等
npm run android:build       # = sync:web → cap copy android → gradlew assembleDebug
```

产物：

```
android/app/build/outputs/apk/debug/app-debug.apk
```

装到手机：

```bash
adb install -r android/app/build/outputs/apk/debug/app-debug.apk
```

Debug 包用 Android 默认调试证书签名，**能装、能跑、能验证功能**，但不适合对外分发
（同机不同调试证书会冲突，且部分应用商店不收）。只在自己手机上验证时用它就够了。

也可以用 PowerShell 脚本，它会先检查环境再出包：

```powershell
powershell -ExecutionPolicy Bypass -File scripts/build-apk.ps1
```

---

## 3. 路线 B：Android Studio 出 Release 包（对外分发）

1. Android Studio → **Open** → 选择 `talkghost-app/android`（不是仓库根目录）。
2. 等待 Gradle Sync 完成（首次会下载 Gradle 与依赖，需要网络）。
3. **Build → Generate Signed App Bundle / APK → APK**。
4. 选择/新建 keystore（见 §4），选 `release`，勾选 `V1 + V2` 签名。
5. 产物：`android/app/build/outputs/apk/release/app-release.apk`。

命令行等价（先把签名配置写进 `android/app/build.gradle`，片段见 §4）：

```bash
cd android
./gradlew assembleRelease        # Windows: gradlew.bat assembleRelease
```

---

## 4. 签名与升级（关键）

### 4.1 生成自己的 keystore（只做一次，务必离线备份）

```bash
keytool -genkeypair -v -keystore talkghost-release.jks -alias talkghost \
  -keyalg RSA -keysize 2048 -validity 36500 \
  -storepass 你的密码 -keypass 你的密码 \
  -dname "CN=TalkGhost, OU=App, O=TalkGhost, L=Beijing, ST=Beijing, C=CN"
```

把 `talkghost-release.jks` 放在 `android/` 下并加入 `.gitignore`，**备份到别处**。
丢了 keystore = 以后所有老用户都无法覆盖升级，只能卸载重装。

### 4.2 让 Gradle 使用它（放在 `android/app/build.gradle` 的 `android { }` 内）

```gradle
def ksProps = new Properties()
def ksFile = rootProject.file("keystore.properties")
if (ksFile.exists()) {
    ksProps.load(new FileInputStream(ksFile))
}
android {
    signingConfigs {
        release {
            if (ksFile.exists()) {
                storeFile file(ksProps['storeFile'])
                storePassword ksProps['storePassword']
                keyAlias ksProps['keyAlias']
                keyPassword ksProps['keyPassword']
            }
        }
    }
    buildTypes {
        release {
            signingConfig ksFile.exists() ? signingConfigs.release : signingConfigs.debug
            // …原有 minifyEnabled / proguardFiles 保留
        }
    }
}
```

`android/keystore.properties`（不进 git）：

```properties
storeFile=talkghost-release.jks
storePassword=你的密码
keyAlias=talkghost
keyPassword=你的密码
```

> 上面的 `build.gradle` 片段**没有预置到仓库里**——因为本仓库无法在本机编译验证 Gradle 脚本，
> 避免给出未验证的构建配置。请按需粘贴；不粘贴时 `assembleDebug` 依然可用。

### 4.3 覆盖安装的唯一条件

```
同 applicationId（com.talkghost.reader）+ 同签名 keystore + 更高 versionCode
```

任一不满足，Android 都会报 `INSTALL_FAILED_UPDATE_INCOMPATIBLE` /
`INSTALL_FAILED_APP_SIGNATURE_MISMATCH`，只能让用户先卸载。

---

## 5. 发布新版本 → 给已安装用户推送（App 内 OTA）

1. 改版本号，两处必须同时改：
   - `android/app/build.gradle`：`versionCode 3` / `versionName "2.0.1"`
   - `update/version.json`：`"version": "2.0.1"`, `"versionCode": 3`
2. 出包（§2 或 §3）。
3. 把 APK 放到服务器的 `update/app.apk`（覆盖同名文件）：
   ```
   talkghost-app/update/app.apk
   ```
4. 已安装用户打开 App：
   - 启动 5 秒后静默请求 `GET /api/app/version`；
   - 发现 `versionCode` 更大 → 顶部细条「发现新版本 v2.0.1」；
   - 点开更新面板 → 下载（带进度）→ 「安装」→ 系统安装器覆盖安装（仍是同一签名，无需卸载）。
5. `/api/app/version` 的来源优先级：环境变量 `TG_UPDATE_URL` 指向的远端 JSON >
   本地 `update/version.json`。远端模式下即使 App 不重装，也能随时改文案/强制更新开关。

`update/version.json` 字段：

```json
{
  "version": "2.0.0",
  "versionCode": 2,
  "releasedAt": "2026-12-07",
  "size": 0,
  "force": false,
  "minVersion": "1.0.0",
  "changelog": ["…"],
  "apkUrl": "/update/app.apk"
}
```

`apkUrl` 留空表示「安装包还没上传」，App 会显示「安装包暂未上传」而不是给一个 404 链接。

---

## 6. 关于参考包 `中国灵异网.apk`

对用户提供的参考 APK 做过拆包核对，结论如下（决定了「能不能覆盖升级」）：

| 项 | 参考 APK | 本仓库构建的 APK |
|---|---|---|
| 包名 | `cn.woobx.webapp`（第三方「网址转 App」生成器） | `com.talkghost.reader` |
| 内容 | 只有 `assets/config.json`，`launchUrl=https://www.talkghost.com`，页面全在线 | 本地网页层 + Kotlin 内嵌代理（离线可读） |
| 主题色 | `#0d1410` | `#0C0D0F`（已对齐） |
| 方向 | 竖屏锁定 | 竖屏锁定（本次已加 `screenOrientation="portrait"`） |
| 权限 | INTERNET / ACCESS_NETWORK_STATE / ACCESS_WIFI_STATE | 同左（本次已补齐） |
| 签名 | `CN=Android, O=Android, android@android.com` 通用自签名 | 需自建 keystore |

因此：**参考包与本仓库包名、签名都不同，无法互相覆盖安装**。老用户想换到本版本，
必须先卸载参考包；从此之后的升级才是无缝的。

---

## 7. 常见问题

| 现象 | 原因 / 处理 |
|---|---|
| `SDK location not found` | 没设 `ANDROID_HOME`，或没装 Platform 36 |
| `Unsupported class file major version` | JDK 版本不是 21 |
| 打出来的 APK 打开是旧界面 | 忘了 `npm run sync:web`（`android:build` 已包含） |
| 打开白屏 | 看 `adb logcat | grep -i proxy`：内嵌代理端口没起来；或 `web/` 里缺 `js/*` |
| 安装报 `APP_SIGNATURE_MISMATCH` | 旧版是别的签名（例如参考包），先卸载 |
| 检查更新没反应 | `versionCode` 没递增，或 `update/version.json` 与 `build.gradle` 不一致 |
