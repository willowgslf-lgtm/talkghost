package com.talkghost.reader.proxy

import kotlin.math.max

/**
 * 定长分片规划（纯函数，无需 Android 环境，可 JVM 单测）。
 *
 * 策略：pieceSize = clamp(total / (concurrency * 4), 4MB, 16MB)，
 * 约 4×并发的分片数既够负载均衡，又不至于请求过碎。
 * 137MB / 4 并发 → 约 8.2MB/片 → 16 片。
 */
object ChunkPlanner {
    const val MIN_PIECE_SIZE: Long = 4L * 1024L * 1024L
    const val MAX_PIECE_SIZE: Long = 16L * 1024L * 1024L
    private const val PIECES_PER_THREAD = 4L

    /** 计算单片字节数；total<=0 或并发异常时返回保底值。 */
    fun pieceSize(total: Long, concurrency: Int): Long {
        val c = concurrency.coerceAtLeast(1).toLong()
        if (total <= 0L) return MIN_PIECE_SIZE
        val raw = total / (c * PIECES_PER_THREAD)
        return raw.coerceIn(MIN_PIECE_SIZE, MAX_PIECE_SIZE)
    }

    /** 规划 [0,total) 的定长分片；total<=0 返回空列表（未知长度走单块流式）。 */
    fun plan(total: Long, concurrency: Int): List<PieceState> {
        if (total <= 0L) return emptyList()
        val size = pieceSize(total, concurrency)
        val count = ((total + size - 1L) / size).toInt().coerceAtLeast(1)
        val out = ArrayList<PieceState>(count)
        var start = 0L
        for (i in 0 until count) {
            val end = minOf(total - 1L, start + size - 1L)
            out.add(PieceState(index = i, start = start, end = end))
            start = end + 1L
        }
        return out
    }

    /**
     * 进程重启恢复：新规划的分片与落盘状态合并。
     * - done 片原样保留（不再重下，bytesDone 与 .part 一一对应）；
     * - downloading 片回退为 pending 但保留 bytesDone（按 Range 续写）；
     * - pending / failed 片保留已写入字节（若有），重新入队。
     */
    fun mergeWithSaved(
        planned: List<PieceState>,
        saved: Map<Int, PieceState>,
    ): List<PieceState> = planned.map { fresh ->
        val old = saved[fresh.index] ?: return@map fresh
        when (old.status) {
            PieceStates.DONE -> old
            PieceStates.DOWNLOADING -> old.copy(status = PieceStates.PENDING)
            else -> old.copy(status = PieceStates.PENDING)
        }.let { merged ->
            // 起止区间永远以本次规划为准，避免镜像 total 变化后区间错位。
            merged.copy(start = fresh.start, end = fresh.end)
        }
    }

    /** 已完成片数（恢复时用于快速判断是否可以跳过探测）。 */
    fun completedCount(pieces: List<PieceState>): Int = pieces.count { it.status == PieceStates.DONE }

    /** 总字节数与规划总长是否一致（防御 total 变化导致的坏重组）。 */
    fun coversTotal(pieces: List<PieceState>, total: Long): Boolean {
        if (pieces.isEmpty() || total <= 0L) return false
        val sorted = pieces.sortedBy { it.index }
        var cursor = 0L
        for (p in sorted) {
            if (p.start != cursor) return false
            cursor = p.end + 1L
        }
        return cursor == total
    }

    /** 供诊断输出：规划片数上限保护，避免异常 total 造成超大 list。 */
    internal fun safeCount(total: Long, size: Long): Int =
        max(1, minOf(Int.MAX_VALUE, ((total + size - 1L) / size).toInt()))
}
