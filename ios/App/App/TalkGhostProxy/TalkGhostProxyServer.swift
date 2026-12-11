import Foundation

// ============================================================================
// 进程内本地 HTTP 服务（等价 server.py ThreadingHTTPServer）
// - 监听 127.0.0.1 随机端口（仅回环，外部不可达）；
// - /api/* 与静态文件（App Bundle 内 public/）；
// - 每连接一个线程，支持 HTTP/1.1 keep-alive；
// - 日志只记「方法 + 路径 + 状态码」，绝不记录请求体 / Cookie / 鉴权头。
// ============================================================================

final class TalkGhostProxyServer {

    static let shared = TalkGhostProxyServer()

    private var listenFD: Int32 = -1
    private(set) var port: UInt16 = 0
    private let sessions = Sessions()
    private let remote = RemoteFetcher()

    private let maxHeader = 65536
    private let maxBody = 8 * 1024 * 1024

    private init() {}

    /// 启动（幂等）。返回实际绑定的端口；失败返回 0。
    @discardableResult
    func start() -> UInt16 {
        if port != 0 { return port }
        let fd = socket(AF_INET, Int32(SOCK_STREAM.rawValue), 0)
        guard fd >= 0 else { return 0 }
        var yes: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, socklen_t(MemoryLayout<Int32>.size))

        var addr = sockaddr_in()
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = UInt16(0).bigEndian // 随机端口
        addr.sin_addr = in_addr(s_addr: INADDR_LOOPBACK.bigEndian) // 仅 127.0.0.1

        let bindOK = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                bind(fd, sa, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard bindOK == 0, listen(fd, 64) == 0 else { close(fd); return 0 }

        var bound = sockaddr_in()
        var len = socklen_t(MemoryLayout<sockaddr_in>.size)
        withUnsafeMutablePointer(to: &bound) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                _ = getsockname(fd, sa, &len)
            }
        }
        port = UInt16(bigEndian: bound.sin_port)
        listenFD = fd

        let thread = Thread { [weak self] in self?.acceptLoop() }
        thread.name = "tg-proxy-accept"
        thread.start()
        NSLog("TalkGhostProxy: 内嵌代理已启动 http://127.0.0.1:%d", Int(port))
        return port
    }

    private func acceptLoop() {
        let fd = listenFD
        while fd >= 0 {
            let client = accept(fd, nil, nil)
            if client < 0 { break }
            let t = Thread { [weak self] in self?.handleConnection(fd: client) }
            t.name = "tg-proxy-worker"
            t.start()
        }
    }

    // MARK: - 连接处理

    private func handleConnection(fd: Int32) {
        // 30s 读超时
        var tv = timeval(tv_sec: 30, tv_usec: 0)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
        defer { close(fd) }
        while true {
            guard let req = readRequest(fd) else { break }
            let resp = route(req)
            NSLog("TalkGhostProxy: %@ %@ -> %d", req.method, req.path, resp.status)
            if !writeResponse(fd, req: req, resp: resp) { break }
            if (req.headers["connection"] ?? "").lowercased().contains("close") { break }
        }
    }

    private struct Req {
        let method: String
        let path: String
        let query: String
        let headers: [String: String]
        let body: Data
    }

    private struct Resp {
        let status: Int
        let headers: [(String, String)]
        let body: Data
    }

    private func readRequest(_ fd: Int32) -> Req? {
        // 1) 读到 \r\n\r\n
        var head = Data()
        var matched = 0
        let pattern: [UInt8] = [13, 10, 13, 10]
        while head.count < maxHeader {
            var byte: UInt8 = 0
            let n = recv(fd, &byte, 1, 0)
            if n <= 0 { return nil }
            head.append(byte)
            if byte == pattern[matched] {
                matched += 1
                if matched == pattern.count { break }
            } else {
                matched = (byte == pattern[0]) ? 1 : 0
            }
        }
        guard matched == pattern.count else { return nil }

        // 2) 解析请求行与头
        let headStr = String(decoding: head, as: UTF8.self)
        let lines = headStr.components(separatedBy: "\r\n")
        guard let requestLine = lines.first?.components(separatedBy: " "), requestLine.count >= 2 else { return nil }
        let method = requestLine[0].uppercased()
        let target = requestLine[1]
        var headers: [String: String] = [:]
        for line in lines.dropFirst() {
            guard let idx = line.firstIndex(of: ":") else { continue }
            let key = String(line[line.startIndex..<idx]).trimmingCharacters(in: .whitespaces).lowercased()
            let value = String(line[line.index(after: idx)...]).trimmingCharacters(in: .whitespaces)
            headers[key] = value
        }
        var path = target
        var query = ""
        if let qi = target.firstIndex(of: "?") {
            path = String(target[target.startIndex..<qi])
            query = String(target[target.index(after: qi)...])
        }

        // 3) 读请求体
        let contentLength = Int(headers["content-length"] ?? "0") ?? 0
        var body = Data()
        if contentLength > 0 {
            let want = min(contentLength, maxBody)
            var buf = [UInt8](repeating: 0, count: want)
            let readOK = buf.withUnsafeMutableBytes { (raw: UnsafeMutableRawBufferPointer) -> Int in
                guard let base = raw.baseAddress else { return 0 }
                var got = 0
                while got < want {
                    let n = recv(fd, base.advanced(by: got), want - got, 0)
                    if n <= 0 { break }
                    got += n
                }
                return got
            }
            if readOK > 0 { body = Data(buf[0..<readOK]) }
        }
        return Req(method: method, path: path, query: query, headers: headers, body: body)
    }

    private func writeResponse(_ fd: Int32, req: Req, resp: Resp) -> Bool {
        let reasons: [Int: String] = [200: "OK", 201: "Created", 204: "No Content",
            301: "Moved Permanently", 302: "Found", 304: "Not Modified",
            400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found",
            405: "Method Not Allowed", 500: "Internal Server Error", 501: "Not Implemented",
            502: "Bad Gateway", 503: "Service Unavailable", 504: "Gateway Timeout"]
        var head = "HTTP/1.1 \(resp.status) \(reasons[resp.status] ?? "Status")\r\n"
        var hasLength = false
        for (k, v) in resp.headers {
            head += "\(k): \(v)\r\n"
            if k.caseInsensitiveCompare("Content-Length") == .orderedSame { hasLength = true }
        }
        if !hasLength { head += "Content-Length: \(resp.body.count)\r\n" }
        let clientClose = (req.headers["connection"] ?? "").lowercased().contains("close")
        head += "Connection: \(clientClose ? "close" : "keep-alive")\r\n\r\n"
        var ok = sendAll(fd, Data(head.utf8))
        if ok { ok = sendAll(fd, resp.body) }
        return ok
    }

    private func sendAll(_ fd: Int32, _ data: Data) -> Bool {
        var sent = 0
        return data.withUnsafeBytes { (raw: UnsafeRawBufferPointer) -> Bool in
            guard let base = raw.baseAddress else { return true }
            while sent < data.count {
                let n = send(fd, base.advanced(by: sent), data.count - sent, 0)
                if n <= 0 { return false }
                sent += n
            }
            return true
        }
    }

    // MARK: - 路由（对齐 server.py）

    private func route(_ req: Req) -> Resp {
        do {
            let sid = sessions.cookieSid(req.headers["cookie"])
            if req.method == "GET" {
                if req.path == "/api/status" { return handleStatus(sid) }
                // TTS 为后迭代功能：MVP 用 stub 明确回报不可用，避免启动并行探测落 404。
                // 返回 200 + ok:false，前端 ttsStatus() 判定为 engine 降级，不视为传输错误。
                if req.path == "/api/tts/status" {
                    return json(["ok": false, "engine": "none", "reason": "unsupported"], 200)
                }
                if req.path == "/api/sync" { return handleSync(req.query) }
                if req.path.range(of: "^/api/article/(\\d+)$", options: .regularExpression) != nil {
                    let id = String(req.path.dropFirst("/api/article/".count))
                    return handleArticle(id)
                }
                if req.path.range(of: "^/api/author/([\\w-]+)$", options: .regularExpression) != nil {
                    let key = String(req.path.dropFirst("/api/author/".count))
                    return handleAuthor(key)
                }
                if req.path.hasPrefix("/api/") {
                    return json(["ok": false, "message": "不支持的 GET 接口"], 404)
                }
                return serveStatic(req.path)
            }
            if req.method == "POST" {
                switch req.path {
                case "/api/login": return handleLogin(req)
                case "/api/avatar": return handleAvatar(sid)
                case "/api/logout": return handleLogout(sid)
                case "/api/call": return handleCall(req, sid)
                default: return json(["ok": false, "message": "不支持的接口"], 404)
                }
            }
            return json(["ok": false, "message": "不支持的请求方法"], 501)
        } catch {
            return json(["ok": false, "message": "local proxy error: \(error.localizedDescription)"], 500)
        }
    }

    // MARK: helpers

    private func json(_ obj: Any, _ status: Int, extra: [(String, String)] = []) -> Resp {
        var headers: [(String, String)] = [("Content-Type", "application/json; charset=utf-8"),
                                           ("Cache-Control", "no-store")]
        headers.append(contentsOf: extra)
        return Resp(status: status, headers: headers, body: Json.serialize(obj))
    }

    private func errorJson(_ message: String, _ status: Int) -> Resp {
        json(["ok": false, "message": message], status)
    }

    /// 对齐 server.py read_body：JSON 优先，其余 form 解析（丢空值、重复键取首个）
    private func parseBody(_ req: Req) -> [String: Any] {
        guard !req.body.isEmpty else { return [:] }
        let ctype = req.headers["content-type"] ?? ""
        if ctype.contains("application/json") {
            guard let obj = try? JSONSerialization.jsonObject(with: req.body),
                  let dict = obj as? [String: Any] else { return [:] }
            return dict
        }
        let raw = String(decoding: req.body, as: UTF8.self)
        var out: [String: Any] = [:]
        for pair in raw.components(separatedBy: "&") {
            if pair.isEmpty { continue }
            let parts = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            let k = parts[0].removingPercentEncoding ?? String(parts[0])
            var v = ""
            if parts.count > 1 { v = parts[1].removingPercentEncoding ?? String(parts[1]) }
            if v.isEmpty { continue } // parse_qs 丢弃空值
            // '+' → 空格（form 编码）
            let kv = k.replacingOccurrences(of: "+", with: " ")
            let vv = v.replacingOccurrences(of: "+", with: " ")
            if out[kv] == nil { out[kv] = vv }
        }
        return out
    }

    private func parseQuery(_ query: String) -> [String: [String]] {
        var out: [String: [String]] = [:]
        for pair in query.components(separatedBy: "&") {
            if pair.isEmpty { continue }
            let parts = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            let k = (parts[0].removingPercentEncoding ?? String(parts[0])).replacingOccurrences(of: "+", with: " ")
            let v = parts.count > 1
                ? ((parts[1].removingPercentEncoding ?? String(parts[1])).replacingOccurrences(of: "+", with: " "))
                : ""
            out[k, default: []].append(v)
        }
        return out
    }

    private func serveStatic(_ path: String) -> Resp {
        var rel = path.hasPrefix("/") ? String(path.dropFirst()) : path
        if rel.isEmpty { rel = "index.html" }
        if rel.contains("..") { return Resp(status: 404, headers: [("Content-Type", "text/plain; charset=utf-8")],
                                            body: Data("Not found".utf8)) }
        let bundle = Bundle.main
        let dirs = ["public", ""]
        for dir in dirs {
            if let url = bundle.url(forResource: rel, withExtension: nil, subdirectory: dir.isEmpty ? nil : dir),
               let data = try? Data(contentsOf: url) {
                return Resp(status: 200, headers: [("Content-Type", mimeType(rel))], body: data)
            }
        }
        // 兜底：bundle 根目录直接找
        if let url = bundle.url(forResource: rel, withExtension: nil), let data = try? Data(contentsOf: url) {
            return Resp(status: 200, headers: [("Content-Type", mimeType(rel))], body: data)
        }
        return Resp(status: 404, headers: [("Content-Type", "text/plain; charset=utf-8")], body: Data("Not found".utf8))
    }

    private func mimeType(_ rel: String) -> String {
        let ext = (rel as NSString).pathExtension.lowercased()
        let base: String
        switch ext {
        case "html", "htm": base = "text/html"
        case "css": base = "text/css"
        case "js", "mjs": base = "application/javascript"
        case "json", "webmanifest": base = "application/json"
        case "png": base = "image/png"
        case "jpg", "jpeg": base = "image/jpeg"
        case "gif": base = "image/gif"
        case "svg": base = "image/svg+xml"
        case "ico": base = "image/x-icon"
        case "webp": base = "image/webp"
        case "woff": base = "font/woff"
        case "woff2": base = "font/woff2"
        case "txt": base = "text/plain"
        case "xml": base = "application/xml"
        default: base = "application/octet-stream"
        }
        let texty = base.hasPrefix("text/") || base == "application/javascript" ||
            base == "application/json" || base == "application/xml"
        return texty ? base + "; charset=utf-8" : base
    }

    // MARK: GET 路由

    private func handleStatus(_ sid: String?) -> Resp {
        let entry = sessions.get(sid)
        var out: [String: Any] = ["ok": entry != nil]
        if let u = entry?.user { out["user"] = u } else { out["user"] = NSNull() }
        return json(out, 200)
    }

    private func handleSync(_ query: String) -> Resp {
        let qs = parseQuery(query)
        let after = qs["after"]?.first?.trimmingCharacters(in: .whitespaces) ?? ""
        let limitRaw = Int(qs["limit"]?.first ?? "20") ?? 20
        let limit = max(1, min(50, limitRaw))
        let (mode, posts) = SiteSync.doSync(remote, after, limit)
        let formatter = DateFormatter()
        formatter.dateFormat = "yyyy-MM-dd HH:mm:ss"
        var out: [String: Any] = [
            "ok": true,
            "mode": mode,
            "updatedAt": formatter.string(from: Date()),
            "count": posts.count,
        ]
        if !JSONSerialization.isValidJSONObject(posts) {
            out["posts"] = [Any]()
        } else {
            out["posts"] = posts
        }
        return json(out, 200)
    }

    private func handleArticle(_ id: String) -> Resp {
        let (status, html) = remote.httpGet(SiteConfig.site + "/" + id + ".html")
        if status != 200 || html.isEmpty {
            return errorJson("文章抓取失败，请稍后重试", 502)
        }
        let p = ArticleParser()
        p.parse(html)
        let article: [String: Any] = [
            "id": id,
            "title": p.title,
            "url": SiteConfig.site + "/" + id + ".html",
            "date": p.date,
            "paragraphs": Array(p.paragraphs.prefix(400)),
            "images": Array(p.images.prefix(12)),
            "author": p.author["author"] ?? "",
            "author_id": p.author["author_id"] ?? "",
            "author_avatar": p.author["author_avatar"] ?? "",
            "author_url": p.author["author_url"] ?? "",
            "author_bio": p.author["author_bio"] ?? "",
        ]
        return json(["ok": true, "article": article], 200)
    }

    private func handleAuthor(_ key: String) -> Resp {
        var author = SiteSync.fetchAuthorRest(remote, key)
        var posts: [[String: Any]] = []
        if author != nil {
            let (st, html) = remote.httpGet(author!["author_url"] as? String ?? "")
            if st == 200 && !html.isEmpty {
                posts = ListPageParser().parse(html)
            }
        } else {
            let quoted = key.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? key
            let (st, html) = remote.httpGet(SiteConfig.site + "/author/" + quoted)
            if st != 200 || html.isEmpty {
                return errorJson("未找到该作者", 404)
            }
            let ap = ArticleParser()
            ap.parse(html)
            author = [:]
            for k in ArticleParser.authorFields { author![k] = ap.author[k] ?? "" }
            if (author!["author"] as? String ?? "").isEmpty { author!["author"] = key }
            if (author!["author_url"] as? String ?? "").isEmpty {
                author!["author_url"] = SiteConfig.site + "/author/" + quoted
            }
            posts = ListPageParser().parse(html)
        }
        let capped = Array(posts.prefix(50))
        return json(["ok": true, "author": author ?? NSNull(), "posts": capped], 200)
    }

    // MARK: POST 路由

    private func handleLogin(_ req: Req) -> Resp {
        let body = parseBody(req)
        let username = ((body["username"] as? String) ?? "").trimmingCharacters(in: .whitespaces)
        let password = (body["password"] as? String) ?? ""
        if username.isEmpty || password.isEmpty {
            return errorJson("请输入账号和密码", 400)
        }
        // 密码只出现在本次转发请求中，不落盘、不写日志
        let (status, res) = remote.requestRemote(
            "jwt-auth/v1/token",
            data: ["username": username, "password": password], token: nil)
        guard status == 200, let dict = res as? [String: Any],
              let token = dict["token"] as? String, !token.isEmpty else {
            let msg = (res as? [String: Any])?["message"] as? String ?? "登录失败"
            let code = (400...499).contains(status) ? status : 401
            return errorJson(msg, code)
        }
        let sid = sessions.newSid()
        var user: [String: Any] = [
            "id": (dict["user_id"] as? String) ?? (dict["user_nicename"] as? String) ?? "",
            "name": (dict["user_display_name"] as? String) ?? username,
            "email": (dict["user_email"] as? String) ?? "",
            "avatar": "",
        ]
        // 登录成功后拉取用户资料以同步头像（失败不影响登录）
        let (_, info) = remote.requestRemote("b2/v1/getUserInfo", data: [:], token: token)
        if let infoDict = info as? [String: Any] {
            let dataNode = infoDict["data"]
            let avatar = Json.findAvatar(infoDict).isEmpty ? Json.findAvatar(dataNode) : Json.findAvatar(infoDict)
            if !avatar.isEmpty { user["avatar"] = avatar }
            if let userData = (dataNode as? [String: Any])?["user_data"] as? [String: Any] {
                let name = (userData["display_name"] as? String) ?? (userData["nickname"] as? String)
                    ?? (userData["user_nicename"] as? String)
                if let n = name, !n.isEmpty { user["name"] = n }
                if let e = userData["user_email"] as? String, !e.isEmpty { user["email"] = e }
            }
        }
        sessions.put(sid, Sessions.Entry(token: token, user: user, ts: Date().timeIntervalSince1970))
        return json(["ok": true, "user": user], 200,
                    extra: [("Set-Cookie", "tg_session=\(sid); Path=/; HttpOnly; SameSite=Lax")])
    }

    private func handleAvatar(_ sid: String?) -> Resp {
        guard let entry = sessions.get(sid) else { return errorJson("请先登录", 401) }
        let (_, info) = remote.requestRemote("b2/v1/getUserInfo", data: [:], token: entry.token)
        var avatar = ""
        if let infoDict = info as? [String: Any] {
            avatar = Json.findAvatar(infoDict).isEmpty
                ? Json.findAvatar(infoDict["data"]) : Json.findAvatar(infoDict)
        }
        if sid != nil && !avatar.isEmpty {
            var user = entry.user
            user["avatar"] = avatar
            sessions.put(sid!, Sessions.Entry(token: entry.token, user: user, ts: entry.ts))
        }
        return json(["ok": !avatar.isEmpty, "avatar": avatar], 200)
    }

    private func handleLogout(_ sid: String?) -> Resp {
        sessions.remove(sid)
        return json(["ok": true], 200,
                    extra: [("Set-Cookie", "tg_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax")])
    }

    private func handleCall(_ req: Req, _ sid: String?) -> Resp {
        var body = parseBody(req)
        let endpoint = ((body.removeValue(forKey: "endpoint") as? String) ?? "").trimmingCharacters(in: .whitespaces)
        // anonymous=true：本次显式不带头。实测站点 b2/v1 公开只读接口（getAllCircleData /
        // getCurrentUserCircleData）在 token 失效时回 403 jwt_auth_invalid_token，匿名 POST 却 200；
        // 前端据此兜底重试。body 中必须剔除该标志，避免被当作业务参数转发给站点。
        // JSONSerialization 把 JSON true 解析为 NSNumber(__NSCFBoolean)，同时兼容 Bool/NSNumber 桥接。
        let anonVal = body.removeValue(forKey: "anonymous")
        let forceAnonymous: Bool
        if let b = anonVal as? Bool { forceAnonymous = b }
        else if let n = anonVal as? NSNumber { forceAnonymous = n.boolValue }
        else { forceAnonymous = false }
        let valid = !endpoint.isEmpty && endpoint.allSatisfy { $0.isLetterOrDigit || $0 == "_" || $0 == "/" || $0 == "-" }
        if !valid { return errorJson("接口名不合法", 400) }
        let entry = sessions.get(sid)
        // 与 server.py / Android Router.kt 一致：匿名或只读接口允许无会话；其余必须已登录。
        // MVP 阶段：anonymous=true 显式放行匿名；非匿名仍要求会话（公开只读白名单后迭代）。
        if !forceAnonymous && entry == nil { return errorJson("请先登录", 401) }
        // requestRemote 仅在 token 非 nil 时附加 Bearer；传 nil 即真正匿名（无 Authorization 头）。
        let token: String? = forceAnonymous ? nil : entry?.token
        let (status, res) = remote.requestRemote("b2/v1/" + endpoint, data: Json.dictToMap(body), token: token)
        return json(["ok": status == 200, "status": status, "data": res], status)
    }
}
