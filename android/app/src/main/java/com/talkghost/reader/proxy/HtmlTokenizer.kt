package com.talkghost.reader.proxy

/**
 * 极简 HTML 分词器。
 *
 * 语义对齐 server.py 使用的 Python `html.parser.HTMLParser(convert_charrefs=True)`：
 * - 产出 starttag / endtag / data 三类事件；
 * - script/style 内容按 CDATA 原样输出（内部标签不再解析，且不做实体解码）；
 * - 注释、DOCTYPE、处理指令直接跳过；
 * - 自闭合标签 `<x/>` 依次触发 starttag + endtag（对齐 Python handle_startendtag 默认行为）；
 * - void 元素（img/br 等）只触发 starttag，不合成 endtag（与 Python 一致，由解析器自行处理）；
 * - 文本与属性值做 HTML 实体解码（常用命名实体 + 数字/十六进制引用）。
 *
 * 仅用于内嵌代理的列表页/详情页解析，不追求完整 HTML5 规范兼容。
 */
interface HtmlListener {
    fun onStartTag(tag: String, attrs: Map<String, String>)
    fun onEndTag(tag: String)
    fun onData(text: String)
}

class HtmlTokenizer(private val html: String, private val listener: HtmlListener) {

    private var pos = 0
    private val n = html.length

    fun tokenize() {
        while (pos < n) {
            val lt = html.indexOf('<', pos)
            if (lt < 0) {
                emitDecodedData(html.substring(pos))
                pos = n
                break
            }
            if (lt > pos) emitDecodedData(html.substring(pos, lt))
            pos = lt
            if (!parseMarkup()) {
                // 孤立的 '<' 按文本处理
                listener.onData("<")
                pos++
            }
        }
    }

    private fun parseMarkup(): Boolean {
        if (pos + 1 >= n) return false
        return when (val c2 = html[pos + 1]) {
            '!' -> {
                if (html.startsWith("<!--", pos)) skipComment() else skipUntilGt()
                true
            }
            '?' -> {
                skipUntilGt(); true
            }
            '/' -> {
                parseEndTag(); true
            }
            else -> {
                if (c2.isLetter()) { parseStartTag(); true } else false
            }
        }
    }

    private fun skipComment() {
        val end = html.indexOf("-->", pos + 4)
        pos = if (end < 0) n else end + 3
    }

    private fun skipUntilGt() {
        val gt = html.indexOf('>', pos)
        pos = if (gt < 0) n else gt + 1
    }

    private fun parseEndTag() {
        var i = pos + 2
        val start = i
        while (i < n && isTagNameChar(html[i])) i++
        val name = html.substring(start, i).lowercase()
        skipUntilGtAt(i)
        if (name.isNotEmpty()) listener.onEndTag(name)
    }

    private fun skipUntilGtAt(from: Int) {
        val gt = html.indexOf('>', from)
        pos = if (gt < 0) n else gt + 1
    }

    private fun parseStartTag() {
        var i = pos + 1
        val nameStart = i
        while (i < n && isTagNameChar(html[i])) i++
        val name = html.substring(nameStart, i).lowercase()
        if (name.isEmpty()) {
            listener.onData("<")
            pos++
            return
        }
        val attrs = HashMap<String, String>()
        var selfClosing = false
        while (i < n) {
            while (i < n && html[i].isWhitespace()) i++
            if (i >= n) { pos = n; break }
            val ch = html[i]
            if (ch == '>') { i++; break }
            if (ch == '/') {
                if (i + 1 < n && html[i + 1] == '>') { selfClosing = true; i += 2; break }
                i++
                continue
            }
            val aStart = i
            while (i < n && html[i] != '=' && html[i] != '>' && html[i] != '/' && !html[i].isWhitespace()) i++
            val attrName = html.substring(aStart, i).lowercase()
            while (i < n && html[i].isWhitespace()) i++
            var value: String? = null
            if (i < n && html[i] == '=') {
                i++
                while (i < n && html[i].isWhitespace()) i++
                if (i < n && (html[i] == '"' || html[i] == '\'')) {
                    val quote = html[i]
                    i++
                    val vStart = i
                    while (i < n && html[i] != quote) i++
                    value = html.substring(vStart, i)
                    if (i < n) i++
                } else {
                    val vStart = i
                    while (i < n && html[i] != '>' && !html[i].isWhitespace()) i++
                    value = html.substring(vStart, i)
                }
            }
            if (attrName.isNotEmpty()) {
                attrs[attrName] = if (value != null) unescapeEntities(value) else ""
            }
        }
        pos = i
        listener.onStartTag(name, attrs)
        if (selfClosing) listener.onEndTag(name)
        if (!selfClosing && (name == "script" || name == "style")) parseCdataContent(name)
    }

    private fun parseCdataContent(tag: String) {
        val closer = "</$tag"
        var idx = indexOfIgnoreCase(closer, pos)
        if (idx < 0) {
            emitRawData(html.substring(pos))
            pos = n
            return
        }
        emitRawData(html.substring(pos, idx))
        pos = idx + closer.length
        skipUntilGtAt(pos)
        listener.onEndTag(tag)
    }

    private fun indexOfIgnoreCase(needle: String, from: Int): Int {
        var i = from
        val limit = n - needle.length
        while (i <= limit) {
            if (html.regionMatches(i, needle, 0, needle.length, ignoreCase = true)) return i
            i++
        }
        return -1
    }

    private fun emitDecodedData(text: String) {
        if (text.isNotEmpty()) listener.onData(unescapeEntities(text))
    }

    private fun emitRawData(text: String) {
        if (text.isNotEmpty()) listener.onData(text)
    }

    private fun isTagNameChar(c: Char): Boolean =
        c.isLetterOrDigit() || c == '-' || c == '_'

    companion object {
        private val NAMED: Map<String, String> = mapOf(
            "amp" to "&", "lt" to "<", "gt" to ">", "quot" to "\"", "apos" to "'",
            "nbsp" to "\u00A0", "mdash" to "\u2014", "ndash" to "\u2013",
            "hellip" to "\u2026", "ldquo" to "\u201C", "rdquo" to "\u201D",
            "lsquo" to "\u2018", "rsquo" to "\u2019", "copy" to "\u00A9", "reg" to "\u00AE",
            "trade" to "\u2122", "laquo" to "\u00AB", "raquo" to "\u00BB",
            "middot" to "\u00B7", "bull" to "\u2022", "times" to "\u00D7",
            "divide" to "\u00F7", "deg" to "\u00B0", "plusmn" to "\u00B1",
            "micro" to "\u00B5", "para" to "\u00B6", "sect" to "\u00A7",
            "uarr" to "\u2191", "darr" to "\u2193", "larr" to "\u2190", "rarr" to "\u2192",
            "harr" to "\u2194", "shy" to "\u00AD", "iexcl" to "\u00A1", "iquest" to "\u00BF",
            "frac12" to "\u00BD", "frac14" to "\u00BC", "frac34" to "\u00BE",
            "sup2" to "\u00B2", "sup3" to "\u00B3", "eacute" to "\u00E9",
            "egrave" to "\u00E8", "agrave" to "\u00E0", "ccedil" to "\u00E7",
        )

        fun unescapeEntities(s: String): String {
            if (!s.contains('&')) return s
            val sb = StringBuilder(s.length)
            var i = 0
            while (i < s.length) {
                val c = s[i]
                if (c != '&') { sb.append(c); i++; continue }
                val semi = s.indexOf(';', i + 1)
                if (semi < 0 || semi - i > 12) { sb.append('&'); i++; continue }
                val ent = s.substring(i + 1, semi)
                val decoded: String? = when {
                    ent.length > 1 && (ent[0] == '#') && (ent[1] == 'x' || ent[1] == 'X') ->
                        codePointToString(ent.substring(2).toIntOrNull(16) ?: -1)
                    ent.length > 1 && ent[0] == '#' ->
                        codePointToString(ent.substring(1).toIntOrNull() ?: -1)
                    else -> NAMED[ent]
                }
                if (decoded != null) { sb.append(decoded); i = semi + 1 } else { sb.append('&'); i++ }
            }
            return sb.toString()
        }

        private fun codePointToString(cp: Int): String? {
            if (cp < 0 || cp > 0x10FFFF) return null
            return String(Character.toChars(cp))
        }
    }
}
