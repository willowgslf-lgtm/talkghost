import type { CapacitorConfig } from '@capacitor/cli';

/**
 * 中国灵异网 · Capacitor 配置
 *
 * 内嵌代理架构（TASK-B3）：
 * - App 启动时由原生代码（Android Kotlin / iOS Swift）在 127.0.0.1 上拉起本地 HTTP 代理，
 *   端口为运行时随机分配，因此这里【不写死 server.url】；
 * - MainActivity 把实际端口动态注入 CapConfig.serverUrl，
 *   WebView 加载 http://127.0.0.1:<port>/ ，页面内相对路径 /api/* 即打到内嵌代理（同源）；
 * - webDir 指向 web/（构建前由 npm run sync:web 从项目根拷贝同步）。
 */
const config: CapacitorConfig = {
  appId: 'com.talkghost.reader',
  appName: '中国灵异网',
  webDir: 'web',
  server: {
    // 允许明文 http（本地代理 127.0.0.1 为 http）；Android 侧另有
    // res/xml/network_security_config.xml 仅放行回环地址
    cleartext: true,
    androidScheme: 'http',
  },
  android: {
    // WebView 混合内容放行（页面本身即 http://127.0.0.1，正常路径不会触发）
    allowMixedContent: true,
  },
  ios: {
    // ATS 豁免在原生 Info.plist 中配置（NSAllowsLocalNetworking），见 docs/architecture/app-embed-proxy.md
  },
};

export default config;
