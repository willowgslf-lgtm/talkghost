import Foundation

// ============================================================================
// 站点常量 / JSON 工具 / 远程转发 / 会话 / 增量同步
// 等价复刻 server.py（与 Android Kotlin 侧同构）
// ============================================================================

enum SiteConfig {
    static let site = "https://www.talkghost.com"
    static let rest = site + "/wp-json/"
    static let ua = "Mozilla/5.0 (compatible; TalkGhostLocalClient/1.0)"
}

enum Json {

    /// 解析响应；失败回退 {"raw": <截断原文>}（对齐 server.py parse_json）
    static func parse(_ data: Data) -> Any {
        if data.count > 0,
           let obj = try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]) {
            return obj
        }
        let raw = String(decoding: data.prefix(200000), as: UTF8.self)
        return ["raw": raw]
    }

    static func serialize(_ obj: Any) -> Data {
        if !JSONSerialization.isValidJSONObject(obj) {
            return Data("{\"ok\":false,\"message\":\"serialization error\"}".utf8)
        }
        return (try? JSONSerialization.data(withJSONObject: obj)) ?? Data()
    }

    static func string(_ obj: Any) -> String { String(data: serialize(obj), encoding: .utf8) ?? "" }

    static func stripTags(_ s: Any?) -> String {
        let raw = (s as? String) ?? (s == nil ? "" : String(describing: s!))
        let ns = NSMutableString(string: raw)
        tagStripRegex.replaceMatches(in: ns, range: NSRange(location: 0, length: ns.length), withTemplate: " ")
        return normalizeText(ns as String)
    }

    static func jsonValueToString(_ v: Any?) -> String {
        guard let v = v, !(v is NSNull) else { return "" }
        switch v {
        case let s as String: return s
        case let b as Bool: return b ? "true" : "false"
        case let n as NSNumber:
            if CFGetTypeID(n as CFTypeRef) == CFBooleanGetTypeID() { return n.boolValue ? "true" : "false" }
            return n.stringValue
        default: return String(describing: v)
        }
    }

    static func dictToMap(_ dict: [String: Any]) -> [String: String] {
        var out: [String: String] = [:]
        for (k, v) in dict { out[k] = jsonValueToString(v) }
        return out
    }

    /// 在 getUserInfo 返回结构中递归探测头像 URL（对齐 server.py find_avatar，深度 ≤ 4）
    static func findAvatar(_ node: Any?, depth: Int = 0) -> String {
        if depth > 4 { return "" }
        if let dict = node as? [String: Any] {
            let keys = ["avatar", "avatar_url", "user_avatar", "userAvatar", "avator",
                        "headimg", "head_img", "headimgurl", "face", "face_url", "photo",
                        "user_img", "thumb", "profile_image", "custom_avatar", "b2_avatar",
                        "avatar_small", "avatar_medium", "avatar_full"]
            for key in keys {
                guard dict[key] != nil else { continue }
                let v = dict[key]
                if looksLikeUrl(v) { return (v as! String).trimmingCharacters(in: .whitespaces) }
                if let sub = v as? [String: Any] {
                    for s in ["url", "src", "srcset", "original", "full"] {
                        if looksLikeUrl(sub[s]) { return (sub[s] as! String).trimmingCharacters(in: .whitespaces) }
                    }
                }
            }
            for (_, value) in dict {
                let found = findAvatar(value, depth: depth + 1)
                if !found.isEmpty { return found }
            }
        } else if let arr = node as? [Any] {
            for item in arr.prefix(10) {
                let found = findAvatar(item, depth: depth + 1)
                if !found.isEmpty { return found }
            }
        }
        return ""
    }

    private static func looksLikeUrl(_ v: Any?) -> Bool {
        guard let s = v as? String else { return false }
        let t = s.trimmingCharacters(in: .whitespaces)
        return t.hasPrefix("http://") || t.hasPrefix("https://") || t.hasPrefix("//") ||
            t.hasPrefix("/wp-content/") || t.hasPrefix("data:image/")
    }

    /// URL-safe Base64 无填充（对齐 secrets.token_urlsafe(24) → 32 字符）
    static func base64UrlEncode(_ bytes: [UInt8]) -> String {
        let alpha = Array("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_")
        var out = ""
        var i = 0
        while i + 2 < bytes.count {
            let v = (Int(bytes[i]) << 16) | (Int(bytes[i+1]) << 8) | Int(bytes[i+2])
            out.append(alpha[(v >> 18) & 63]); out.append(alpha[(v >> 12) & 63])
            out.append(alpha[(v >> 6) & 63]); out.append(alpha[v & 63])
            i += 3
        }
        let remaining = bytes.count - i
        if remaining == 1 {
            let v = Int(bytes[i]) << 16
            out.append(alpha[(v >> 18) & 63]); out.append(alpha[(v >> 12) & 63])
        } else if remaining == 2 {
            let v = (Int(bytes[i]) << 16) | (Int(bytes[i+1]) << 8)
            out.append(alpha[(v >> 18) & 63]); out.append(alpha[(v >> 12) & 63]); out.append(alpha[(v >> 6) & 63])
        }
        return out
    }

    static func formEncode(_ data: [String: String]) -> String {
        data.map { k, v in
            k.addingPercentEncoding(withAllowedCharacters: .formURLEncoded)! + "=" +
                v.addingPercentEncoding(withAllowedCharacters: .formURLEncoded)!
        }.joined(separator: "&")
    }
}

extension CharacterSet {
    /// 对齐 urllib quote_plus（application/x-www-form-urlencoded）
    static let formURLEncoded = CharacterSet(charactersIn:
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.~")
}

// MARK: - 会话（JWT 仅存内存）

final class Sessions {

    final class Entry {
        let token: String
        let user: [String: Any]
        let ts: TimeInterval
        init(token: String, user: [String: Any], ts: TimeInterval) {
            self.token = token
            self.user = user
            self.ts = ts
        }
    }

    private var map: [String: Entry] = [:]
    private let lock = NSLock()
    private let clock: () -> TimeInterval

    init(clock: @escaping () -> TimeInterval = { Date().timeIntervalSince1970 }) {
        self.clock = clock
    }

    /// 清理超过 7 天的会话（对齐 server.py cleanup_sessions）
    func cleanup() {
        lock.lock()
        defer { lock.unlock() }
        let now = clock()
        map = map.filter { now - $0.value.ts <= 7 * 86400 }
    }

    func get(_ sid: String?) -> Entry? {
        guard let sid = sid else { return nil }
        cleanup()
        lock.lock()
        defer { lock.unlock() }
        return map[sid]
    }

    func put(_ sid: String, _ entry: Entry) {
        lock.lock()
        defer { lock.unlock() }
        map[sid] = entry
    }

    func remove(_ sid: String?) {
        guard let sid = sid else { return }
        lock.lock()
        defer { lock.unlock() }
        map.removeValue(forKey: sid)
    }

    func newSid() -> String {
        var bytes = [UInt8](repeating: 0, count: 24)
        _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        return Json.base64UrlEncode(bytes)
    }

    func cookieSid(_ cookieHeader: String?) -> String? {
        guard let header = cookieHeader, !header.isEmpty else { return nil }
        for part in header.components(separatedBy: ";") {
            guard let idx = part.firstIndex(of: "=") else { continue }
            let key = String(part[part.startIndex..<idx]).trimmingCharacters(in: .whitespaces)
            if key == "tg_session" {
                return String(part[part.index(after: idx)...]).trimmingCharacters(in: .whitespaces)
            }
        }
        return nil
    }
}

// MARK: - 远程转发（直连 talkghost.com，不经第三方）

final class RemoteFetcher {

    private func syncRequest(_ url: URL, method: String, body: Data?,
                             headers: [String: String]) -> (Int, Data) {
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.timeoutInterval = 25
        for (k, v) in headers { request.addValue(v, forHTTPHeaderField: k) }
        request.httpBody = body
        let semaphore = DispatchSemaphore(value: 0)
        var result: (Int, Data) = (502, Data())
        let task = URLSession.shared.dataTask(with: request) { data, response, error in
            if let http = response as? HTTPURLResponse {
                result = (http.statusCode, data ?? Data())
            } else if error != nil {
                result = (502, Data())
            }
            semaphore.signal()
        }
        task.resume()
        semaphore.wait()
        return result
    }

    /// 转发到站点 REST API（对齐 server.py request_remote：无请求体 GET，有请求体 POST + form 编码 + Bearer）
    func requestRemote(_ path: String, data: [String: String]?, token: String?) -> (Int, Any) {
        let url = path.hasPrefix("http") ? path : SiteConfig.rest + path.trimmingCharacters(in: ["/"])
        guard let u = URL(string: url) else { return (502, ["code": "local_proxy_error"]) }
        var headers = ["User-Agent": SiteConfig.ua, "Accept": "application/json"]
        var body: Data? = nil
        let method: String
        if let data = data {
            method = "POST"
            headers["Content-Type"] = "application/x-www-form-urlencoded; charset=UTF-8"
            body = Json.formEncode(data).data(using: .utf8)
        } else {
            method = "GET"
        }
        if let token = token { headers["Authorization"] = "Bearer " + token }
        let (status, respData) = syncRequest(u, method: method, body: body, headers: headers)
        return (status, Json.parse(respData))
    }

    /// GET 页面（对齐 server.py http_get）
    func httpGet(_ url: String) -> (Int, String) {
        guard let u = URL(string: url) else { return (502, "bad url") }
        let headers = [
            "User-Agent": SiteConfig.ua,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "zh-CN,zh;q=0.9",
        ]
        let (status, respData) = syncRequest(u, method: "GET", body: nil, headers: headers)
        return (status, String(decoding: respData, as: UTF8.self))
    }
}

// MARK: - 增量同步 / 作者（对齐 server.py do_sync 等）

enum SiteSync {

    static let syncCategories = ["lingyishijian", "minjianqitan", "qinshenjingli", "weijiezhimi"]

    static func doSync(_ remote: RemoteFetcher, _ after: String, _ limit: Int) -> (String, [[String: Any]]) {
        var mode = "rest"
        var posts: [[String: Any]] = []
        var params: [String: String] = ["per_page": String(limit), "orderby": "date", "order": "desc"]
        if !after.isEmpty { params["after"] = after.replacingOccurrences(of: " ", with: "T") }
        let (status, data) = remote.requestRemote("wp/v2/posts?" + Json.formEncode(params), data: nil, token: nil)
        if status == 200, let arr = data as? [Any] {
            let users = (try? fetchWpUsers(remote)) ?? [:]
            let cats = (try? fetchWpCategories(remote)) ?? [:]
            for raw in arr {
                guard let post = raw as? [String: Any], post["id"] != nil else { continue }
                posts.append(normalizeWpPost(post, users: users, cats: cats))
            }
        } else {
            mode = "html"
            for slug in syncCategories {
                let (st, html) = remote.httpGet(SiteConfig.site + "/" + slug)
                if st != 200 || html.isEmpty { continue }
                let items = ListPageParser().parse(html)
                for item in items {
                    // 与 WP REST 路径保持字段契约一致（作者字段留空，App 显示占位）
                    var it = item
                    it["author"] = ""; it["author_id"] = ""; it["author_avatar"] = ""
                    it["author_url"] = ""; it["author_bio"] = ""
                    it["paragraphs"] = [String](); it["images"] = [String]()
                    posts.append(it)
                }
                if posts.count >= limit * 4 { break }
            }
            if !after.isEmpty {
                posts.removeAll { p in
                    let d = p["date"] as? String ?? ""
                    return !(d >= after)
                }
            }
            posts.sort { ($0["date"] as? String ?? "") > ($1["date"] as? String ?? "") }
        }
        // 按 id 去重（保持顺序），截断到 limit
        var seen = Set<String>()
        var out: [[String: Any]] = []
        for p in posts {
            let id = p["id"] as? String ?? ""
            if id.isEmpty || !seen.insert(id).inserted { continue }
            out.append(p)
            if out.count >= limit { break }
        }
        return (mode, out)
    }

    /// WP REST 拉取用户表（对齐最新 server.py：分页 3 页、双键索引、author_url 取 link）
    static func fetchWpUsers(_ remote: RemoteFetcher) throws -> [String: [String: String]] {
        var out: [String: [String: String]] = [:]
        for page in 1...3 {
            let (status, data) = remote.requestRemote("wp/v2/users?per_page=100&page=\(page)", data: nil, token: nil)
            guard status == 200, let arr = data as? [Any], !arr.isEmpty else { break }
            for item in arr {
                guard let u = item as? [String: Any], let id = u["id"] else { continue }
                let info: [String: String] = [
                    "name": ((u["name"] as? String) ?? (u["slug"] as? String) ?? ""),
                    "avatar": firstAvatarUrlSkipDefault(u),
                    "bio": (u["description"] as? String) ?? "",
                    "author_url": (u["link"] as? String) ?? "",
                    "wp_id": String(describing: id),
                ]
                out[String(describing: id)] = info
                if let m = info["author_url"]?.range(of: "/(?:users|author)/([^/?#]+)$", options: .regularExpression) {
                    // 取后缀作为索引键
                    let rest = info["author_url"]![m.upperBound...]
                    if !rest.isEmpty { out[String(rest)] = info }
                }
            }
        }
        return out
    }

    static func fetchWpCategories(_ remote: RemoteFetcher) throws -> [String: String] {
        let (status, data) = remote.requestRemote("wp/v2/categories?per_page=100", data: nil, token: nil)
        guard status == 200, let arr = data as? [Any] else { return [:] }
        var out: [String: String] = [:]
        for item in arr {
            guard let c = item as? [String: Any], let id = c["id"] else { continue }
            out[String(describing: id)] = (c["name"] as? String) ?? ""
        }
        return out
    }

    static func normalizeWpPost(_ raw: [String: Any],
                                users: [String: [String: String]],
                                cats: [String: String]) -> [String: Any] {
        let authorId = Json.jsonValueToString(raw["author"])
        let u = users[authorId] ?? [:]
        let catIds = (raw["categories"] as? [Any]) ?? []
        let catNames = catIds.compactMap { cats[Json.jsonValueToString($0)] }
        let titleNode = raw["title"] as? [String: Any]
        let excerptNode = raw["excerpt"] as? [String: Any]
        return [
            "id": Json.jsonValueToString(raw["id"]),
            "title": Json.stripTags(titleNode?["rendered"]),
            "url": (raw["link"] as? String) ?? "",
            "date": (raw["date"] as? String) ?? "",
            "excerpt": Json.stripTags(excerptNode?["rendered"]),
            "categories": catNames,
            "comments": "",
            "image": "",
            "author": u["name"] ?? "",
            "author_id": authorId,
            "author_avatar": u["avatar"] ?? "",
            "author_url": u["author_url"] ?? "",
            "author_bio": u["bio"] ?? "",
            "paragraphs": [String](),
            "images": [String](),
        ]
    }

    /// WP REST 拉取作者资料；key 可为数字 id 或昵称/slug
    static func fetchAuthorRest(_ remote: RemoteFetcher, _ key: String) -> [String: Any]? {
        var data: [String: Any]
        if key.allSatisfy({ $0.isNumber }) {
            let (status, d) = remote.requestRemote("wp/v2/users/" + key, data: nil, token: nil)
            guard status == 200, let obj = d as? [String: Any] else { return nil }
            data = obj
        } else {
            let (status, d) = remote.requestRemote(
                "wp/v2/users?search=" + (key.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? key) + "&per_page=5",
                data: nil, token: nil)
            guard status == 200, let arr = d as? [Any], let first = arr.first as? [String: Any] else { return nil }
            data = first
        }
        let nice = (data["nicename"] as? String) ?? ((data["slug"] as? String) ?? key)
        return [
            "author": ((data["name"] as? String) ?? nice),
            "author_id": Json.jsonValueToString(data["id"]),
            "author_avatar": firstAvatarUrl(data),
            "author_url": SiteConfig.site + "/author/" + nice,
            "author_bio": (data["description"] as? String) ?? "",
        ]
    }

    private static func firstAvatarUrl(_ u: [String: Any]) -> String {
        guard let avatarUrls = u["avatar_urls"] as? [String: Any] else { return "" }
        for (_, v) in avatarUrls {
            if let s = v as? String, !s.isEmpty { return s }
        }
        return ""
    }

    private static func firstAvatarUrlSkipDefault(_ u: [String: Any]) -> String {
        guard let avatarUrls = u["avatar_urls"] as? [String: Any] else { return "" }
        for (_, v) in avatarUrls {
            if let s = v as? String, !s.isEmpty && !s.contains("default-avatar") { return s }
        }
        return ""
    }
}
