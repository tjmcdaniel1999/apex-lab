// APEX LAB iPhone app: the HUD dashboard (bundled web files) in a WKWebView, talking to the native
// Bluetooth engine (Strap) and storage (Store) through a small message bridge named "apex".
import SwiftUI
import WebKit

@main
struct ApexLabApp: App {
    init() { _ = Strap.shared }   // start Bluetooth right away (and on background relaunch)
    var body: some Scene {
        WindowGroup {
            DashboardView().ignoresSafeArea().background(Color(red: 3/255, green: 6/255, blue: 15/255)).preferredColorScheme(.dark)
        }
    }
}

struct DashboardView: UIViewRepresentable {
    func makeCoordinator() -> Bridge { Bridge() }
    func makeUIView(context: Context) -> WKWebView {
        let cfg = WKWebViewConfiguration()
        cfg.userContentController.addScriptMessageHandler(context.coordinator, contentWorld: .page, name: "apex")
        let web = WKWebView(frame: .zero, configuration: cfg)
        web.isOpaque = false
        web.backgroundColor = UIColor(red: 3/255, green: 6/255, blue: 15/255, alpha: 1)
        web.scrollView.backgroundColor = web.backgroundColor
        web.scrollView.contentInsetAdjustmentBehavior = .never
        context.coordinator.web = web
        if let index = Bundle.main.url(forResource: "index", withExtension: "html", subdirectory: "Web") {
            web.loadFileURL(index, allowingReadAccessTo: index.deletingLastPathComponent())
        }
        return web
    }
    func updateUIView(_ uiView: WKWebView, context: Context) {}
}

final class Bridge: NSObject, WKScriptMessageHandlerWithReply {
    weak var web: WKWebView?
    override init() {
        super.init()
        Strap.shared.onEvent = { [weak self] ev in
            DispatchQueue.main.async { self?.web?.evaluateJavaScript("window.APEX_native && window.APEX_native('\(ev)')") }
        }
    }
    func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard let m = message.body as? [String: Any], let cmd = m["cmd"] as? String else { replyHandler(nil, "bad message"); return }
        switch cmd {
        case "status": replyHandler(Strap.shared.status(), nil)
        case "samples":
            let since = (m["since"] as? Double) ?? 0
            DispatchQueue.global(qos: .userInitiated).async { let s = Store.shared.samples(since: since); DispatchQueue.main.async { replyHandler(s, nil) } }
        case "clearMinNew": Store.shared.clearMinNew(upTo: (m["upto"] as? Double) ?? 0); replyHandler(true, nil)
        case "kvGet": replyHandler(Store.shared.kvGet((m["key"] as? String) ?? ""), nil)
        case "kvSet": Store.shared.kvSet((m["key"] as? String) ?? "", (m["value"] as? String) ?? "null"); replyHandler(true, nil)
        case "sync": Strap.shared.syncNow(); replyHandler(true, nil)
        case "forget": Strap.shared.forget(); replyHandler(true, nil)
        case "export":
            let urls = Store.shared.exportURLs()
            let vc = UIActivityViewController(activityItems: urls, applicationActivities: nil)
            if let root = UIApplication.shared.connectedScenes.compactMap({ ($0 as? UIWindowScene)?.keyWindow }).first?.rootViewController {
                vc.popoverPresentationController?.sourceView = root.view
                root.present(vc, animated: true)
            }
            replyHandler(urls.count, nil)
        default: replyHandler(nil, "unknown command")
        }
    }
}
