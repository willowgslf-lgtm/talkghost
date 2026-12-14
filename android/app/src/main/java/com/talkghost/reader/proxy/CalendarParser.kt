package com.talkghost.reader.proxy

import org.json.JSONArray
import org.json.JSONObject
import java.util.Calendar
import java.util.Locale

/**
 * 日历签到 HTML 解析器（Q2：解析放代理，前端只拿 calendarVM）。
 *
 * 站点 SSR 的 `#b2-mysign-card` 结构（实测 2026-12，见调研笔记）：
 * ```
 * <div id="b2-mysign-card" data-sm="2026-12" data-nonce="..." data-ajax=".../admin-ajax.php">
 *   <div class="b2mys-cell is-miss is-cardable" data-d="2026-12-01">…</div>
 *   <div class="b2mys-cell is-sign"             data-d="2026-12-07">…</div>
 *   <div class="b2mys-cell is-sign is-today"    data-d="2026-12-14">…</div>
 *   <div class="b2mys-cell is-future"           data-d="2026-12-15">…</div>
 *   <div class="b2mys-cell is-empty">…</div>
 * </div>
 * ```
 *
 * 数据诚实：没有真实格子（`hasRealCells == false`）时 [parseCard] 返回 null，
 * Router 据此走 L3 `available:false`，前端绝不伪造已签 / 漏签。
 */
data class CalendarDay(
    val date: String,
    val status: String,
    val cardable: Boolean,
    val today: Boolean,
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("date", date)
        put("status", status)
        put("cardable", cardable)
        put("today", today)
    }

    companion object {
        fun empty(): CalendarDay = CalendarDay("", "empty", false, false)
    }
}

/** 与前端 §3.1 calendarVM 一一对应（fetchedAt/stale/expired 由 Router 补齐）。 */
data class CalendarData(
    val sm: String,
    val days: List<CalendarDay>,
    val cards: Int,
    val streak: Int,
    val nonce: String,
    val ajax: String,
) {
    /** 至少有一个真实签/漏格子才算拿到站点历史；只有 empty/future 不算。 */
    val hasRealCells: Boolean
        get() = days.any { it.date.isNotEmpty() && (it.status == "sign" || it.status == "miss") }
}

object CalendarParser {

    private const val STATUS_SIGN = "sign"
    private const val STATUS_MISS = "miss"
    private const val STATUS_FUTURE = "future"
    private const val STATUS_EMPTY = "empty"

    /** 兜底：解析不出 data-ajax 时用站点标准端点（与主页面内联 JS 一致）。 */
    const val DEFAULT_AJAX = "https://www.talkghost.com/wp-admin/admin-ajax.php"

    /** 卡片容器开标签：属性顺序不固定，故用宽松正则。 */
    private val CARD_OPEN_RE = Regex(
        """<div\b[^>]*\bid\s*=\s*["']b2-mysign-card["'][^>]*>""",
        RegexOption.IGNORE_CASE,
    )
    private val DIV_OPEN_RE = Regex("""<div\b[^>]*>""", RegexOption.IGNORE_CASE)
    private val DIV_CLOSE_RE = Regex("""</div\s*>""", RegexOption.IGNORE_CASE)
    private val CELL_CLASS_RE = Regex(
        """(?:^|\s)class\s*=\s*(["'])(.*?)\1""",
        setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL),
    )
    private val NONCE_RE = Regex("""data-nonce\s*=\s*["']([^"']+)["']""", RegexOption.IGNORE_CASE)
    private val AJAX_RE = Regex("""data-ajax\s*=\s*["']([^"']+)["']""", RegexOption.IGNORE_CASE)
    private val SM_RE = Regex("""data-sm\s*=\s*["']([^"']*)["']""", RegexOption.IGNORE_CASE)
    private val MONTH_RE = Regex("""^(\d{4})-(\d{2})$""")
    private val CARDS_RE = Regex("""补签卡\s*(?:<[^>]+>\s*)*(\d+)""")
    private val CARDS_FALLBACK_RE = Regex("""cards?\s*[：:]?\s*(\d+)""", RegexOption.IGNORE_CASE)
    private val STREAK_RE = Regex("""(?:已)?连续签到\s*(?:<[^>]+>\s*)*(\d+)""")
    private val DATE_RE = Regex("""^(\d{4})-(\d{2})-(\d{2})$""")

    /** 截取 `#b2-mysign-card` 开标签 + 内部 HTML（按 div 深度配对，避免截到别的区块）。 */
    private fun cardFragment(html: String): String? {
        val open = CARD_OPEN_RE.find(html) ?: return null
        val from = open.range.first
        var depth = 0
        var end = open.range.last + 1
        val limit = minOf(html.length, from + 500_000)
        var pos = open.range.last + 1
        while (pos < limit) {
            val nextOpen = DIV_OPEN_RE.find(html, pos)
            val nextClose = DIV_CLOSE_RE.find(html, pos)
            // 没有更多开标签时仍可能有闭合标签（最后一个格子的 </div>）。
            // 旧实现在此直接 break，导致只截到开标签、丢掉全部格子（QA BUG-2）。
            if (nextClose == null) break
            if (nextOpen == null || nextOpen.range.first > nextClose.range.first) {
                if (depth == 0) {
                    end = nextClose.range.last + 1
                    break
                }
                depth--
                pos = nextClose.range.last + 1
            } else {
                depth++
                pos = nextOpen.range.last + 1
            }
        }
        return html.substring(from, end)
    }

    /** 从标签属性串里取指定属性（大小写不敏感）。 */
    private fun attr(tag: String, name: String): String {
        val re = Regex("""\b""" + Regex.escape(name) + """\s*=\s*["']([^"']*)["']""", RegexOption.IGNORE_CASE)
        return unescapeAttr(re.find(tag)?.groupValues?.get(1) ?: "")
    }

    private fun unescapeAttr(raw: String): String = raw
        .replace("&amp;", "&")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")

    /**
     * class → 状态。today 是独立布尔位，不改 status（今天已签仍是 sign）。
     * 未识别或无 data-d 的格子按 empty 处理，绝不猜状态。
     */
    internal fun cellStatus(classAttr: String): String {
        val c = " ${classAttr.lowercase(Locale.ROOT)} "
        return when {
            c.contains(" is-sign ") -> STATUS_SIGN
            c.contains(" is-miss ") -> STATUS_MISS
            c.contains(" is-future ") -> STATUS_FUTURE
            else -> STATUS_EMPTY
        }
    }

    private fun hasClass(classAttr: String, name: String): Boolean =
        " ${classAttr.lowercase(Locale.ROOT)} ".contains(" $name ")

    /** 从卡片里解析出 nonce（补签现取，不用缓存旧值）。 */
    fun findNonce(html: String): String {
        val frag = cardFragment(html) ?: html
        return NONCE_RE.find(frag)?.groupValues?.get(1)?.let { unescapeAttr(it) }
            ?: NONCE_RE.find(html)?.groupValues?.get(1)?.let { unescapeAttr(it) }
            ?: ""
    }

    /** 从卡片里解析出 admin-ajax 端点；解析不出用站点标准端点。 */
    fun findAjax(html: String): String {
        val frag = cardFragment(html) ?: html
        val raw = AJAX_RE.find(frag)?.groupValues?.get(1)?.let { unescapeAttr(it) }
            ?: AJAX_RE.find(html)?.groupValues?.get(1)?.let { unescapeAttr(it) }
            ?: ""
        return raw.ifEmpty { DEFAULT_AJAX }
    }

    /**
     * 解析卡片 → [CalendarData]；无真实格子返回 null（调用方走 L3 诚实降级）。
     */
    fun parseCard(html: String): CalendarData? {
        if (html.isEmpty()) return null
        val frag = cardFragment(html) ?: return null

        val smRaw = SM_RE.find(frag)?.groupValues?.get(1)?.let { unescapeAttr(it) }.orEmpty()
        val parsedCells = ArrayList<CalendarDay>()
        for (tag in DIV_OPEN_RE.findAll(frag)) {
            val raw = tag.value
            // group[1] 是引号，group[2] 才是 class 字符串（QA BUG-1）。
            val classAttr = CELL_CLASS_RE.find(raw)?.groupValues?.get(2) ?: continue
            if (!hasClass(classAttr, "b2mys-cell")) continue
            val date = attr(raw, "data-d")
            val status = cellStatus(classAttr)
            if (date.isEmpty()) {
                parsedCells.add(CalendarDay.empty())
            } else {
                parsedCells.add(CalendarDay(
                    date = date,
                    status = status,
                    cardable = hasClass(classAttr, "is-cardable"),
                    today = hasClass(classAttr, "is-today"),
                ))
            }
        }
        val realCells = parsedCells.filter { it.date.isNotEmpty() &&
            (it.status == STATUS_SIGN || it.status == STATUS_MISS) }
        if (realCells.isEmpty()) return null

        // 月份以卡片 data-sm 为准；缺失时从首个真实格子推断。
        val firstDate = DATE_RE.find(realCells.first().date)
        val sm = if (MONTH_RE.matches(smRaw)) {
            smRaw
        } else if (firstDate != null) {
            "${firstDate.groupValues[1]}-${firstDate.groupValues[2]}"
        } else {
            ""
        }
        if (sm.isEmpty()) return null

        // 月初空占位：按 1 号星期（周日=0）补齐；只补前导，不伪造任何日期状态。
        val m = MONTH_RE.find(sm) ?: return null
        val year = m.groupValues[1].toIntOrNull() ?: return null
        val month = m.groupValues[2].toIntOrNull() ?: return null
        val cal = Calendar.getInstance()
        cal.set(year, month - 1, 1)
        val lead = cal.get(Calendar.DAY_OF_WEEK) - Calendar.SUNDAY

        // 站点自身已渲染月初 is-empty 占位（fixture 已验证），只补差额，避免重复占位。
        val existingLead = parsedCells.takeWhile { it.status == STATUS_EMPTY && it.date.isEmpty() }.size
        val days = ArrayList<CalendarDay>()
        repeat(maxOf(0, lead - existingLead)) { days.add(CalendarDay.empty()) }
        days.addAll(parsedCells.sortedWith(compareBy { it.date }))

        val cards = CARDS_RE.find(frag)?.groupValues?.get(1)?.toIntOrNull()
            ?: CARDS_FALLBACK_RE.find(frag)?.groupValues?.get(1)?.toIntOrNull()
            ?: 0
        val streak = STREAK_RE.find(frag)?.groupValues?.get(1)?.toIntOrNull() ?: 0

        return CalendarData(
            sm = sm,
            days = days,
            cards = cards,
            streak = streak,
            nonce = findNonce(frag),
            ajax = findAjax(frag),
        )
    }

    /** 供 Router / JVM 单测直接构造 calendarVM.days 数组。 */
    fun daysToJson(days: List<CalendarDay>): JSONArray {
        val arr = JSONArray()
        days.forEach { arr.put(it.toJson()) }
        return arr
    }
}
