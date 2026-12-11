import Foundation

// ============================================================================
// HTML 解析 —— 等价复刻 server.py 的 _ListPageParser / _ArticleParser
// （Android 侧为同构的 Kotlin 实现，行为一致）
// ============================================================================

protocol HtmlListener: AnyObject {
    func onStartTag(_ tag: String, attrs: [String: String])
    func onEndTag(_ tag: String)
    func onData(_ text: String)
}

/// 极简 HTML 分词器，语义对齐 Python html.parser.HTMLParser(convert_charrefs=True)：
/// - script/style 内容按 CDATA 原样输出；
/// - 注释、DOCTYPE、处理指令跳过；
/// - `<x/>` 依次触发 starttag + endtag；void 元素不合成 endtag。
final class HtmlTokenizer {

    private let bytes: [UInt8]
    private let listener: HtmlListener
    private var pos = 0
    private let n: Int

    init(html: String, listener: HtmlListener) {
        self.bytes = Array(html.utf8)
        self.listener = listener
        self.n = bytes.count
    }

    func tokenize() {
        while pos < n {
            guard let lt = indexOf(UInt8(ascii: "<"), from: pos) else {
                emitDecoded(a: pos, b: n)
                pos = n
                break
            }
            if lt > pos { emitDecoded(a: pos, b: lt) }
            pos = lt
            if !parseMarkup() {
                listener.onData("<")
                pos += 1
            }
        }
    }

    private func parseMarkup() -> Bool {
        guard pos + 1 < n else { return false }
        let c2 = bytes[pos + 1]
        switch c2 {
        case UInt8(ascii: "!"):
            if pos + 3 < n, bytes[pos+1] == UInt8(ascii: "!"), bytes[pos+2] == UInt8(ascii: "-"),
               bytes[pos+3] == UInt8(ascii: "-") {
                skipComment()
            } else {
                skipUntilGt(from: pos)
            }
            return true
        case UInt8(ascii: "?"):
            skipUntilGt(from: pos)
            return true
        case UInt8(ascii: "/"):
            parseEndTag()
            return true
        default:
            guard isLetter(c2) else { return false }
            parseStartTag()
            return true
        }
    }

    private func skipComment() {
        if let end = find(bytes: Array("-->".utf8), from: pos + 4) {
            pos = end + 3
        } else {
            pos = n
        }
    }

    private func skipUntilGt(from: Int) {
        if let gt = indexOf(UInt8(ascii: ">"), from: from) { pos = gt + 1 } else { pos = n }
    }

    private func parseEndTag() {
        var i = pos + 2
        let start = i
        while i < n && isTagNameChar(bytes[i]) { i += 1 }
        let name = String(decoding: bytes[start..<i], as: UTF8.self).lowercased()
        skipUntilGt(from: i)
        if !name.isEmpty { listener.onEndTag(name) }
    }

    private func parseStartTag() {
        var i = pos + 1
        let nameStart = i
        while i < n && isTagNameChar(bytes[i]) { i += 1 }
        let name = String(decoding: bytes[nameStart..<i], as: UTF8.self).lowercased()
        if name.isEmpty {
            listener.onData("<")
            pos += 1
            return
        }
        var attrs: [String: String] = [:]
        var selfClosing = false
        loop: while i < n {
            while i < n && isWhitespace(bytes[i]) { i += 1 }
            if i >= n { pos = n; break }
            let ch = bytes[i]
            if ch == UInt8(ascii: ">") { i += 1; break }
            if ch == UInt8(ascii: "/") {
                if i + 1 < n && bytes[i+1] == UInt8(ascii: ">") { selfClosing = true; i += 2; break loop }
                i += 1
                continue
            }
            let aStart = i
            while i < n && bytes[i] != UInt8(ascii: "=") && bytes[i] != UInt8(ascii: ">")
                    && bytes[i] != UInt8(ascii: "/") && !isWhitespace(bytes[i]) { i += 1 }
            let attrName = String(decoding: bytes[aStart..<i], as: UTF8.self).lowercased()
            while i < n && isWhitespace(bytes[i]) { i += 1 }
            var value: String?
            if i < n && bytes[i] == UInt8(ascii: "=") {
                i += 1
                while i < n && isWhitespace(bytes[i]) { i += 1 }
                if i < n && (bytes[i] == UInt8(ascii: "\"") || bytes[i] == UInt8(ascii: "'")) {
                    let quote = bytes[i]
                    i += 1
                    let vStart = i
                    while i < n && bytes[i] != quote { i += 1 }
                    value = String(decoding: bytes[vStart..<i], as: UTF8.self)
                    if i < n { i += 1 }
                } else {
                    let vStart = i
                    while i < n && bytes[i] != UInt8(ascii: ">") && !isWhitespace(bytes[i]) { i += 1 }
                    value = String(decoding: bytes[vStart..<i], as: UTF8.self)
                }
            }
            if !attrName.isEmpty {
                attrs[attrName] = (value != nil) ? HtmlTokenizer.unescapeEntities(value!) : ""
            }
        }
        pos = i
        listener.onStartTag(name, attrs: attrs)
        if selfClosing { listener.onEndTag(name) }
        if !selfClosing && (name == "script" || name == "style") { parseCdata(tag: name) }
    }

    private func parseCdata(tag: String) {
        let closer = Array("</\(tag)".utf8)
        if let idx = find(bytes: closer, from: pos, caseInsensitive: true) {
            emitRaw(a: pos, b: idx)
            pos = idx + closer.count
            skipUntilGt(from: pos)
            listener.onEndTag(tag)
        } else {
            emitRaw(a: pos, b: n)
            pos = n
        }
    }

    private func indexOf(_ byte: UInt8, from: Int) -> Int? {
        var i = from
        while i < n {
            if bytes[i] == byte { return i }
            i += 1
        }
        return nil
    }

    private func find(bytes needle: [UInt8], from: Int, caseInsensitive: Bool = false) -> Int? {
        guard !needle.isEmpty, needle.count <= n else { return nil }
        var i = from
        while i + needle.count <= n {
            var matched = true
            for j in 0..<needle.count {
                let a = bytes[i + j], b = needle[j]
                if a != b && (!caseInsensitive || lowerByte(a) != lowerByte(b)) { matched = false; break }
            }
            if matched { return i }
            i += 1
        }
        return nil
    }

    private func lowerByte(_ b: UInt8) -> UInt8 {
        (b >= UInt8(ascii: "A") && b <= UInt8(ascii: "Z")) ? b + 32 : b
    }

    private func isWhitespace(_ b: UInt8) -> Bool {
        b == 0x20 || (b >= 0x09 && b <= 0x0D)
    }

    private func isLetter(_ b: UInt8) -> Bool {
        (b >= UInt8(ascii: "a") && b <= UInt8(ascii: "z")) || (b >= UInt8(ascii: "A") && b <= UInt8(ascii: "Z"))
    }

    private func isTagNameChar(_ b: UInt8) -> Bool {
        isLetter(b) || (b >= UInt8(ascii: "0") && b <= UInt8(ascii: "9")) ||
            b == UInt8(ascii: "-") || b == UInt8(ascii: "_")
    }

    private func emitDecoded(a: Int, b: Int) {
        guard b > a else { return }
        let text = String(decoding: bytes[a..<b], as: UTF8.self)
        listener.onData(HtmlTokenizer.unescapeEntities(text))
    }

    private func emitRaw(a: Int, b: Int) {
        guard b > a else { return }
        listener.onData(String(decoding: bytes[a..<b], as: UTF8.self))
    }

    // MARK: 实体解码（常用命名实体 + 数字引用）

    private static let named: [String: String] = [
        "amp": "&", "lt": "<", "gt": ">", "quot": "\"", "apos": "'",
        "nbsp": "\u{00A0}", "mdash": "\u{2014}", "ndash": "\u{2013}",
        "hellip": "\u{2026}", "ldquo": "\u{201C}", "rdquo": "\u{201D}",
        "lsquo": "\u{2018}", "rsquo": "\u{2019}", "copy": "\u{00A9}", "reg": "\u{00AE}",
        "trade": "\u{2122}", "laquo": "\u{00AB}", "raquo": "\u{00BB}",
        "middot": "\u{00B7}", "bull": "\u{2022}", "times": "\u{00D7}",
        "divide": "\u{00F7}", "deg": "\u{00B0}", "plusmn": "\u{00B1}",
        "micro": "\u{00B5}", "para": "\u{00B6}", "sect": "\u{00A7}",
        "uarr": "\u{2191}", "darr": "\u{2193}", "larr": "\u{2190}", "rarr": "\u{2192}",
        "harr": "\u{2194}", "shy": "\u{00AD}",
    ]

    static func unescapeEntities(_ s: String) -> String {
        guard s.contains("&") else { return s }
        var out = ""
        var i = s.startIndex
        while i < s.endIndex {
            let c = s[i]
            if c != "&" { out.append(c); i = s.index(after: i); continue }
            // 找 12 字符内的 ';'
            var semi: String.Index? = nil
            var j = s.index(after: i)
            var distance = 0
            while j < s.endIndex && distance <= 12 {
                if s[j] == ";" { semi = j; break }
                j = s.index(after: j)
                distance += 1
            }
            guard let sem = semi else { out.append("&"); i = s.index(after: i); continue }
            let ent = String(s[s.index(after: i)..<sem])
            var decoded: String? = nil
            if ent.count > 1, ent.first == "#" {
                let rest = String(ent.dropFirst())
                if rest.first == "x" || rest.first == "X" {
                    if let cp = UInt32(rest.dropFirst(), radix: 16) { decoded = scalarString(cp) }
                } else if let cp = UInt32(rest) {
                    decoded = scalarString(cp)
                }
            } else {
                decoded = named[ent]
            }
            if let d = decoded {
                out.append(d)
                i = s.index(after: sem)
            } else {
                out.append("&")
                i = s.index(after: i)
            }
        }
        return out
    }

    private static func scalarString(_ cp: UInt32) -> String? {
        guard let scalar = Unicode.Scalar(cp) else { return nil }
        return String(Character(scalar))
    }
}

// MARK: - 文本工具

let whitespaceRegex = try! NSRegularExpression(pattern: "[\\s\\u00A0\\u2007\\u202F]+")
let tagStripRegex = try! NSRegularExpression(pattern: "<[^>]+>")

/// 对齐 Python re.sub(r"\s+", " ", s).strip()
func normalizeText(_ s: String) -> String {
    let ns = NSMutableString(string: s)
    whitespaceRegex.replaceMatches(in: ns, range: NSRange(location: 0, length: ns.length), withTemplate: " ")
    return ns.trimmingCharacters(in: .whitespacesAndNewlines)
}

func classesOf(_ attrs: [String: String]) -> Set<String> {
    let raw = attrs["class"] ?? ""
    return Set(raw.split(whereSeparator: { $0 == " " }).map(String.init).filter { !$0.isEmpty })
}

// MARK: - B2 列表页解析器

final class ListPageParser: HtmlListener {

    private(set) var items: [[String: Any]] = []
    private var cur: [String: Any]? = nil
    private var liDepth = 0
    private var target: String? = nil
    private var regionDepth = 0
    private var buf = ""
    private var skip = 0
    private var inH2 = false

    func parse(_ html: String) -> [[String: Any]] {
        items = []
        HtmlTokenizer(html: html, listener: self).tokenize()
        return items
    }

    private func flush(_ field: String) {
        let text = normalizeText(buf)
        buf = ""
        let c = cur
        target = nil
        guard c != nil else { return }
        switch field {
        case "title": cur?["title"] = text
        case "excerpt": cur?["excerpt"] = text
        case "comments": cur?["comments"] = text
        case "cat":
            if !text.isEmpty {
                var cats = (cur?["cats"] as? [String]) ?? []
                if !cats.contains(text) {
                    cats.append(text)
                    cur?["cats"] = cats
                }
            }
        default: break
        }
    }

    func onStartTag(_ tag: String, attrs: [String: String]) {
        if skip > 0 {
            if tag == "script" || tag == "style" { skip += 1 }
            return
        }
        let voidTags: Set<String> = ["img", "br", "input", "meta", "hr", "source", "link", "wbr"]
        if target != nil && !voidTags.contains(tag) { regionDepth += 1 }
        if tag == "li" && classesOf(attrs).contains("post-list-item") {
            cur = ["id": "", "title": "", "url": "", "date": "",
                   "image": "", "comments": "", "excerpt": "", "cats": [String]()]
            liDepth = 1
            return
        }
        guard cur != nil else { return }
        if tag == "li" { liDepth += 1; return }
        if tag == "script" || tag == "style" { skip = 1; return }
        if tag == "img" {
            var src = (attrs["data-srcset"] ?? "").isEmpty ? (attrs["data-src"] ?? "") : (attrs["data-srcset"] ?? "")
            if !src.isEmpty, (cur?["image"] as? String ?? "").isEmpty {
                let first = src.components(separatedBy: " ").first ?? ""
                if !first.contains("default-img") { cur?["image"] = first }
            }
            return
        }
        let dt = attrs["datetime"]
        if tag == "time", let d = dt, !d.isEmpty {
            if (cur?["date"] as? String ?? "").isEmpty { cur?["date"] = d }
            return
        }
        if tag == "h2" { inH2 = true; return }
        if tag == "a" {
            let href = attrs["href"] ?? ""
            if inH2 && !href.isEmpty && href.range(of: "/\\d+\\.html$", options: .regularExpression) != nil {
                cur?["url"] = href
                if let m = href.range(of: "/(\\d+)\\.html", options: .regularExpression) {
                    // 提取捕获组：找 /数字.html 中的数字
                    let afterSlash = href.index(after: m.lowerBound)
                    let digits = href[afterSlash...].prefix(while: { $0.isNumber })
                    cur?["id"] = String(digits)
                }
                target = "title"
                regionDepth = 1
                buf = ""
                return
            }
            if classesOf(attrs).contains("post-list-cat-item") {
                target = "cat"
                regionDepth = 1
                buf = ""
            }
            return
        }
        if classesOf(attrs).contains("post-excerpt") {
            target = "excerpt"
            regionDepth = 1
            buf = ""
            return
        }
        if classesOf(attrs).contains("post-list-meta-comment") {
            target = "comments"
            regionDepth = 1
            buf = ""
        }
    }

    func onEndTag(_ tag: String) {
        if skip > 0 {
            if tag == "script" || tag == "style" { skip -= 1 }
            return
        }
        let voidTags: Set<String> = ["img", "br", "input", "meta", "hr", "source", "link", "wbr"]
        if target != nil {
            if !voidTags.contains(tag) { regionDepth -= 1 }
            if regionDepth <= 0 { flush(target!) }
        }
        if tag == "li" && cur != nil {
            liDepth -= 1
            if liDepth <= 0 {
                let cats = (cur?["cats"] as? [String]) ?? []
                cur?.removeValue(forKey: "cats")
                cur?["categories"] = cats
                let id = (cur?["id"] as? String) ?? ""
                if !id.isEmpty { items.append(cur!) }
                cur = nil
            }
        }
        if tag == "h2" { inH2 = false }
    }

    func onData(_ text: String) {
        if skip > 0 { return }
        if target != nil { buf += text }
    }
}

// MARK: - 文章详情页解析器

final class ArticleParser: HtmlListener {

    static let authorFields = ["author", "author_id", "author_avatar", "author_url", "author_bio"]
    private let skipTags: Set<String> = ["script", "style", "audio", "video", "iframe", "noscript"]

    private(set) var title = ""
    private(set) var date = ""
    private(set) var paragraphs: [String] = []
    private(set) var images: [String] = []
    private(set) var author: [String: String] = [
        "author": "", "author_id": "", "author_avatar": "", "author_url": "", "author_bio": "",
    ]

    private var target: String? = nil
    private var buf = ""
    private var skip = 0
    private var inEntry = false
    private var entryDepth = 0
    private var inAuthor = false
    private var authorDepth = 0

    func parse(_ html: String) {
        title = ""; date = ""; paragraphs = []; images = []
        author = ["author": "", "author_id": "", "author_avatar": "", "author_url": "", "author_bio": ""]
        target = nil; buf = ""; skip = 0; inEntry = false; entryDepth = 0
        inAuthor = false; authorDepth = 0
        HtmlTokenizer(html: html, listener: self).tokenize()
    }

    func onStartTag(_ tag: String, attrs: [String: String]) {
        let cls = classesOf(attrs)
        if skip > 0 {
            if skipTags.contains(tag) { skip += 1 }
            return
        }
        if skipTags.contains(tag) { skip = 1; return }
        // 作者区域（与 server.py 一致：post-author / b2-author-box / author-box）
        if tag == "div" && (cls.contains("post-author") || cls.contains("b2-author-box") || cls.contains("author-box")) {
            inAuthor = true
            authorDepth = 1
            return
        }
        if inAuthor {
            if tag == "div" { authorDepth += 1; return }
            if tag == "img" {
                var src = (attrs["data-src"] ?? "").isEmpty ? (attrs["src"] ?? "") : (attrs["data-src"] ?? "")
                if !src.isEmpty, author["author_avatar"]?.isEmpty ?? true {
                    if src.hasPrefix("//") { src = "https:" + src }
                    author["author_avatar"] = src
                }
                return
            }
            if tag == "a", (author["author"] ?? "").isEmpty {
                let href = attrs["href"] ?? ""
                if !href.isEmpty {
                    author["author_url"] = href
                    if let r = href.range(of: "/author/") {
                        let rest = href[r.upperBound...]
                        let key = rest.prefix(while: { ($0.isLetter || $0.isNumber) || $0 == "_" || $0 == "-" })
                        author["author_id"] = String(key)
                    }
                }
                target = "author_name"
                buf = ""
                return
            }
            if tag == "div" && (cls.contains("b2-author-desc") || cls.contains("author-bio") || cls.contains("author-desc")) {
                target = "author_bio"
                buf = ""
                return
            }
        }
        if tag == "h1" && !inEntry {
            target = "title"
            buf = ""
            return
        }
        let dt = attrs["datetime"]
        if tag == "time", let d = dt, !d.isEmpty, date.isEmpty {
            date = d
            return
        }
        if tag == "div" && cls.contains("entry-content") {
            inEntry = true
            entryDepth = 1
            return
        }
        if inEntry {
            if tag == "div" { entryDepth += 1; return }
            if tag == "img" {
                let src = (attrs["data-src"] ?? "").isEmpty ? (attrs["src"] ?? "") : (attrs["data-src"] ?? "")
                if !src.isEmpty && !src.contains("default-img") && src.hasPrefix("http") && !images.contains(src) {
                    images.append(src)
                }
                return
            }
            if tag == "p" || tag == "h2" || tag == "h3" || tag == "li" || tag == "blockquote" {
                target = tag
                buf = ""
                return
            }
        }
    }

    func onEndTag(_ tag: String) {
        if skip > 0 {
            if skipTags.contains(tag) { skip -= 1 }
            return
        }
        if target != nil {
            let text = normalizeText(buf)
            buf = ""
            switch target {
            case "author_name":
                if !text.isEmpty, (author["author"] ?? "").isEmpty { author["author"] = text }
            case "author_bio":
                if !text.isEmpty { author["author_bio"] = text }
            case "title":
                if !text.isEmpty { title = text }
            default:
                if !text.isEmpty { paragraphs.append(text) }
            }
            target = nil
        }
        if tag == "div" && inEntry {
            entryDepth -= 1
            if entryDepth <= 0 { inEntry = false }
        }
        if tag == "div" && inAuthor {
            authorDepth -= 1
            if authorDepth <= 0 { inAuthor = false }
        }
    }

    func onData(_ text: String) {
        if skip > 0 { return }
        if target != nil { buf += text }
    }
}
