import UIKit
import Capacitor

/// 主界面：把 WebView 指向进程内嵌代理（http://127.0.0.1:<随机端口>/）。
///
/// 机制（基于 Capacitor 9 iOS 源码验证）：
/// - CAPBridgeViewController.loadView() 调用 instanceDescriptor() 构建配置，
///   该方法为 open 钩子，官方注明「可被子类覆写」；
/// - descriptor.serverURL 非空时，WKWebView 直接加载该 URL，
///   WebViewAssetHandler 不再本地接管该 origin，请求直达本进程 Socket 代理；
/// - 页面与 /api/* 同源（同一 host:port），无跨域、无混合内容问题。
///
/// 需在 Info.plist 配置 ATS 豁免（见 docs/architecture/app-embed-proxy.md）：
///   NSAppTransportSecurity → NSAllowsLocalNetworking = YES
class MainViewController: CAPBridgeViewController {

    override func instanceDescriptor() -> InstanceDescriptor {
        let descriptor = super.instanceDescriptor()
        let port = TalkGhostProxyServer.shared.start()
        if port > 0 {
            descriptor.serverURL = "http://127.0.0.1:\(port)/"
        }
        return descriptor
    }
}
