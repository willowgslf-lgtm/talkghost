package com.talkghost.reader.proxy

import android.content.Context
import android.content.SharedPreferences
import org.json.JSONArray
import org.json.JSONObject

/**
 * 内置 version.json 的 size/sha256 读取（与 ApkInstaller.bundledExpected 同源）。
 * ChunkedBgDownloader（拉起 Service 时传参）与 ChunkDownloadService（START_STICKY
 * 重建时 intent 为 null）共用同一份逻辑，杜绝两处实现漂移。
 */
internal object ChunkMeta {
    fun bundledExpected(ctx: Context): Pair<Long, String> = try {
        val raw = String(ctx.assets.open("public/update/version.json").readBytes(), Charsets.UTF_8)
        val json = JSONObject(raw)
        json.optLong("size", 0L) to json.optString("sha256", "")
    } catch (_: Exception) {
        0L to ""
    }
}

/**
 * 分块下载任务状态字符串。与 BgStates 不同，这些值只落盘在 SharedPreferences，
 * 不出现在 HTTP 契约里；Router 只认 BgStates 四态。
 */
object ChunkStates {
    const val PROBING = "probing"
    const val DOWNLOADING = "downloading"
    const val ASSEMBLING = "assembling"
    const val SUCCESS = "success"
    const val FAILED = "failed"
}

/** 单片状态：pending / downloading / done / failed。 */
object PieceStates {
    const val PENDING = "pending"
    const val DOWNLOADING = "downloading"
    const val DONE = "done"
    const val FAILED = "failed"
}

/**
 * 一个分片的可持久化状态。bytesDone 是「从 start 算起已写入的字节数」，
 * 与 NNNN.part 文件里的实际字节严格一一对应（用 RandomAccessFile 续写保证）。
 */
data class PieceState(
    val index: Int,
    val start: Long,
    val end: Long,
    val bytesDone: Long = 0L,
    val status: String = PieceStates.PENDING,
    /** 本片当前使用的镜像前缀；空串表示直接用 Router 传入的 source。 */
    val mirrorHost: String = "",
) {
    /** 片长（字节）；end 为闭区间。 */
    val length: Long get() = end - start + 1L

    /** 生成一个更新进度/状态的新副本（不可变数据类，便于跨线程传递）。 */
    fun progressed(bytes: Long, state: String = status, mirror: String = mirrorHost): PieceState =
        copy(bytesDone = bytes, status = state, mirrorHost = mirror)

    fun toJson(): JSONObject = JSONObject().apply {
        put("index", index)
        put("start", start)
        put("end", end)
        put("bytesDone", bytesDone)
        put("status", status)
        put("mirrorHost", mirrorHost)
    }

    companion object {
        fun fromJson(o: JSONObject): PieceState = PieceState(
            index = o.optInt("index", 0),
            start = o.optLong("start", 0L),
            end = o.optLong("end", 0L),
            bytesDone = o.optLong("bytesDone", 0L),
            status = o.optString("status", PieceStates.PENDING),
            mirrorHost = o.optString("mirrorHost", ""),
        )
    }
}

/**
 * 一个版本的完整下载任务状态。jobId 由 version.hashCode() 派生，稳定不透明，
 * Router / 前端只把它当 token，因此不需要 DownloadManager 的自增 id。
 */
data class ChunkJobState(
    val version: String,
    val sourceUrl: String,
    val mirrors: List<String> = emptyList(),
    val total: Long = -1L,
    val pieceSize: Long = 0L,
    val concurrency: Int = 1,
    val probeRateBps: Long = 0L,
    val jobId: Long = 0L,
    val status: String = ChunkStates.PROBING,
    val pieces: Map<Int, PieceState> = emptyMap(),
    val updatedAt: Long = 0L,
    /** 失败原因（仅 FAILED 有意义），直接映射为 BgStatus.reason。 */
    val reason: String = "",
    /** 本 job 是否发生过降级；一旦降级不再回升，防抖动。 */
    val downgraded: Boolean = false,
    /** 已降级次数，诊断用。 */
    val downs: Int = 0,
    /** 探测到的单线程基准是否可信（false 表示探测超时/无结论）。 */
    val probeReliable: Boolean = false,
) {
    /** 所有片已完成字节之和，即对外 bytes。 */
    val downloadedBytes: Long get() = pieces.values.sumOf { it.bytesDone }

    /** 是否处于在途状态（用于 activeVersion / activeIdForVersion 去重）。 */
    fun isActive(): Boolean = status == ChunkStates.PROBING ||
        status == ChunkStates.DOWNLOADING ||
        status == ChunkStates.ASSEMBLING

    /**
     * 在途但长时间没有落盘进度 → 视为卡死。用于三重去重与状态查询：
     * 旧实现只按 status 判在途，一个 worker 已全部退出 / 服务未拉起的僵尸 job
     * 会被 Router 永久复用并一直回报 running，用户看到的就是「一直下载中」。
     */
    fun isStale(now: Long = System.currentTimeMillis()): Boolean =
        updatedAt > 0L && now - updatedAt > STALE_MS

    fun toJson(): JSONObject = JSONObject().apply {
        put("version", version)
        put("sourceUrl", sourceUrl)
        put("mirrors", JSONArray().also { arr -> mirrors.forEach { arr.put(it) } })
        put("total", total)
        put("pieceSize", pieceSize)
        put("concurrency", concurrency)
        put("probeRateBps", probeRateBps)
        put("jobId", jobId)
        put("status", status)
        put("updatedAt", updatedAt)
        put("reason", reason)
        put("downgraded", downgraded)
        put("downs", downs)
        put("probeReliable", probeReliable)
        put("pieces", JSONArray().also { arr ->
            pieces.values.sortedBy { it.index }.forEach { arr.put(it.toJson()) }
        })
    }

    companion object {
        /** 超过 10 分钟没有任何进度落盘即判定卡死（137MB 即使 1MB/s 也只需 ~2.3 分钟）。 */
        const val STALE_MS: Long = 10L * 60L * 1000L

        fun fromJson(o: JSONObject): ChunkJobState? {
            val version = o.optString("version", "")
            if (version.isBlank()) return null
            val mirrors = mutableListOf<String>()
            val ma = o.optJSONArray("mirrors")
            if (ma != null) for (i in 0 until ma.length()) mirrors.add(ma.optString(i, ""))
            val pieces = mutableMapOf<Int, PieceState>()
            val pa = o.optJSONArray("pieces")
            if (pa != null) for (i in 0 until pa.length()) {
                val p = PieceState.fromJson(pa.optJSONObject(i) ?: continue)
                pieces[p.index] = p
            }
            return ChunkJobState(
                version = version,
                sourceUrl = o.optString("sourceUrl", ""),
                mirrors = mirrors.filter { it.isNotBlank() },
                total = o.optLong("total", -1L),
                pieceSize = o.optLong("pieceSize", 0L),
                concurrency = o.optInt("concurrency", 1).coerceIn(1, SpeedDecider.MAX_CONCURRENCY),
                probeRateBps = o.optLong("probeRateBps", 0L),
                jobId = o.optLong("jobId", 0L),
                status = o.optString("status", ChunkStates.PROBING),
                pieces = pieces,
                updatedAt = o.optLong("updatedAt", 0L),
                reason = o.optString("reason", ""),
                downgraded = o.optBoolean("downgraded", false),
                downs = o.optInt("downs", 0),
                probeReliable = o.optBoolean("probeReliable", false),
            )
        }
    }
}

/**
 * 状态存储接口。内存实现（单测）与 SharedPreferences 实现（真机）都可注入。
 * 所有写操作由 Service 协调器串行调用；实现内部仍需保证一次 save 的原子性，
 * 避免两个 worker 同时更新不同片时互相覆盖整份 JSON。
 */
interface ChunkStateStore {
    fun load(version: String): ChunkJobState?
    fun save(state: ChunkJobState)
    fun updatePiece(version: String, piece: PieceState)
    fun clear(version: String)
    fun activeVersion(): String?

    /** 全部在途任务；findActive(sourceUrl) 用。内存 fake 默认空实现。 */
    fun activeJobs(): List<ChunkJobState> = emptyList()
}

/**
 * SharedPreferences 落盘实现：一个版本一个 JSON 键，另设 "activeVersion" 指针。
 *
 * 线程安全说明：SharedPreferences.edit().apply() 本身线程安全，但整份 state JSON 是
 * 读-改-写，必须 synchronized 串行化，否则并发 updatePiece 会丢片进度。
 */
class PrefsChunkStateStore(private val prefs: SharedPreferences) : ChunkStateStore {
    private val cache = LinkedHashMap<String, ChunkJobState>()

    constructor(ctx: Context) : this(
        ctx.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE),
    )

    @Synchronized
    override fun load(version: String): ChunkJobState? {
        cache[version]?.let { return it }
        val raw = prefs.getString(key(version), null) ?: return null
        val parsed = try {
            ChunkJobState.fromJson(JSONObject(raw))
        } catch (_: Exception) {
            null
        }
        if (parsed != null) cache[version] = parsed
        return parsed
    }

    @Synchronized
    override fun save(state: ChunkJobState) {
        // 每次落盘都刷新时间戳：updatePiece / save 都会走到这里，
        // 否则 updatedAt 永远停在 enqueue 时刻，正常慢速下载会被误判为卡死，
        // 而真正卡死的 job 又永远无法被识别。
        val normalized = state.copy(updatedAt = System.currentTimeMillis())
        cache[normalized.version] = normalized
        val editor = prefs.edit().putString(key(normalized.version), normalized.toJson().toString())
        val active = prefs.getString(ACTIVE_KEY, null)
        if (normalized.isActive()) {
            editor.putString(ACTIVE_KEY, normalized.version)
        } else if (active == normalized.version) {
            editor.remove(ACTIVE_KEY)
        }
        editor.apply()
    }

    @Synchronized
    override fun updatePiece(version: String, piece: PieceState) {
        val current = load(version) ?: return
        val merged = current.pieces.toMutableMap()
        merged[piece.index] = piece
        save(current.copy(pieces = merged))
    }

    @Synchronized
    override fun clear(version: String) {
        cache.remove(version)
        val editor = prefs.edit().remove(key(version))
        if (prefs.getString(ACTIVE_KEY, null) == version) editor.remove(ACTIVE_KEY)
        editor.apply()
    }

    @Synchronized
    override fun activeVersion(): String? {
        val v = prefs.getString(ACTIVE_KEY, null) ?: return null
        val job = load(v) ?: return null
        return if (job.isActive()) v else null
    }

    @Synchronized
    override fun activeJobs(): List<ChunkJobState> = cache.values.filter { it.isActive() }

    private fun key(version: String): String = "job:$version"

    companion object {
        const val PREFS_NAME = "tg_chunk_dl"
        private const val ACTIVE_KEY = "activeVersion"
    }
}
