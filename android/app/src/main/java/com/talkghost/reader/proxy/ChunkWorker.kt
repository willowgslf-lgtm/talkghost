package com.talkghost.reader.proxy

import java.io.EOFException
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.RandomAccessFile
import java.util.Locale
import java.util.concurrent.Semaphore
import java.util.concurrent.atomic.AtomicLong

/**
 * 200（服务器忽略 Range）时的续写策略（纯函数，供单测验证「单片从头覆盖」）。
 */
internal object ChunkResumePolicy {
    /** .part 文件的写入绝对偏移：206 从 start+bytesDone 续写；200 从本片 start 覆盖。 */
    fun partOffset(partial: Boolean, pieceStart: Long, bytesDone: Long): Long =
        if (partial) pieceStart + bytesDone else pieceStart

    /** 200 时响应流从文件 0 开始，需先跳过的字节数（本片起点）；206 不跳。 */
    fun streamSkip(partial: Boolean, pieceStart: Long): Long =
        if (partial) 0L else pieceStart

    /** 200 意味着该片之前记录的 bytesDone 失效，必须归零重计。 */
    fun effectiveBytesDone(partial: Boolean, bytesDone: Long): Long =
        if (partial) bytesDone else 0L
}

/**
 * 分片工作线程：共享 AtomicLong 游标领片，Semaphore 控制并发上限，
 * RandomAccessFile 按 bytesDone 续写 NNNN.part，单片最多重试 3 次并轮换镜像。
 *
 * 进度不直接写 SharedPreferences（避免多线程 edit 冲突）：只更新内存态并通过
 * onProgress / onPieceDone 回调投递给 Service 协调器，由协调器串行汇总与落盘。
 */
class ChunkWorker(
    private val fetcher: ChunkHttpFetcher,
    private val store: ChunkStateStore,
    private val version: String,
    private val sourceUrl: String,
    private val mirrors: List<String>,
    private val pieces: List<PieceState>,
    private val cursor: AtomicLong,
    private val permits: Semaphore,
    private val partDir: File,
    /** (当前片快照, 本次新增字节)；协调器据此更新内存态并累计窗口流量。 */
    private val onProgress: (PieceState, Long) -> Unit,
    private val onPieceDone: (PieceState) -> Unit,
    private val onPieceFailed: (PieceState, String) -> Unit,
) : Runnable {
    /** 当前正在处理的片；Service 取消时据此让线程尽快退出。 */
    @Volatile
    private var piece: PieceState? = null

    @Volatile
    private var cancelled = false

    fun cancel() {
        cancelled = true
    }

    override fun run() {
        while (!cancelled && !Thread.currentThread().isInterrupted) {
            val idx = cursor.getAndIncrement()
            if (idx < 0L || idx >= pieces.size.toLong()) break
            val claimed = pieces[idx.toInt()]
            // 只领 pending 片：done 不重下，downloading 表示已被别的线程持有，
            // 防止失败重入队（cursor.set(0)）后两个 worker 同时写同一个 .part。
            if (claimed.status != PieceStates.PENDING) continue

            // 降级时协调器会收回 permit；拿不到就自然退出（正在跑的片不中断）。
            if (!permits.tryAcquire()) break
            try {
                piece = claimed
                processPiece(claimed)
            } finally {
                piece = null
                permits.release()
            }
        }
    }

    private fun processPiece(original: PieceState) {
        var current = original
        var attempts = 0
        var lastReason = "分片下载失败"

        while (attempts < MODE_RETRY && !cancelled) {
            val mirror = mirrorFor(current.mirrorHost, attempts)
            try {
                val done = downloadRange(current, mirror)
                onPieceDone(done)
                return
            } catch (e: IOException) {
                attempts += 1
                lastReason = e.message ?: e.javaClass.simpleName
                // 200 覆盖写会让旧 bytesDone 失效；downloadRange 内部已归零并写回内存。
                current = current.copy(mirrorHost = mirror)
            } catch (e: Exception) {
                attempts += 1
                lastReason = e.message ?: e.javaClass.simpleName
            }
        }
        if (!cancelled) {
            onPieceFailed(current.copy(status = PieceStates.FAILED), lastReason)
        }
    }

    /** 首次用记录的 mirror（通常为空 = source），重试逐次轮换到下一镜像。 */
    private fun mirrorFor(recorded: String, attempt: Int): String {
        if (attempt == 0) return recorded
        if (mirrors.isEmpty()) return ""
        val current = mirrors.indexOf(recorded)
        val next = if (current < 0) (attempt - 1) % mirrors.size else (current + attempt) % mirrors.size
        return mirrors[next]
    }

    /** 执行单 Range 下载；返回完成后的 PieceState。 */
    private fun downloadRange(piece: PieceState, mirror: String): PieceState {
        val part = File(partDir, String.format(Locale.ROOT, "%04d.part", piece.index))
        val stream = fetcher.openRange(
            sourceUrl,
            piece.start + piece.bytesDone,
            piece.end,
            mirror,
        ) ?: throw IOException("Range 请求失败（镜像 ${mirror.ifBlank { "source" }}）")

        stream.use { input ->
            val partial = (input as? ChunkHttpFetcher.RangeInputStream)?.partial ?: true
            val resumeBytes = ChunkResumePolicy.effectiveBytesDone(partial, piece.bytesDone)
            val writeOffset = ChunkResumePolicy.partOffset(partial, piece.start, resumeBytes)
            val skipBytes = ChunkResumePolicy.streamSkip(partial, piece.start)

            var written = resumeBytes
            var sinceSave = 0L
            var lastSaveAt = System.currentTimeMillis()
            val expected = piece.length
            var state = piece.copy(bytesDone = resumeBytes, status = PieceStates.DOWNLOADING, mirrorHost = mirror)

            RandomAccessFile(part, "rw").use { raf ->
                raf.seek(writeOffset)
                skipFully(input, skipBytes)

                val buf = ByteArray(BUFFER_SIZE)
                while (written < expected && !cancelled) {
                    val want = minOf(buf.size, (expected - written).toInt())
                    val n = input.read(buf, 0, want)
                    if (n < 0) break
                    raf.write(buf, 0, n)
                    written += n.toLong()
                    sinceSave += n.toLong()

                    // 每 512KB / 1s 落一次盘，避免频繁写 SharedPreferences 拖慢下载。
                    val now = System.currentTimeMillis()
                    if (sinceSave >= SAVE_EVERY_BYTES || now - lastSaveAt >= SAVE_EVERY_MS) {
                        state = state.progressed(written, PieceStates.DOWNLOADING, mirror)
                        store.updatePiece(version, state)
                        onProgress(state, sinceSave)
                        sinceSave = 0L
                        lastSaveAt = now
                    }
                }
                raf.fd.sync()
            }
            if (cancelled) throw IOException("下载已取消")
            if (written < expected) throw EOFException("分片数据不足：$written/$expected")

            state = state.progressed(written, PieceStates.DONE, mirror)
            store.updatePiece(version, state)
            if (sinceSave > 0L) onProgress(state, sinceSave)
            return state
        }
    }

    /** 精确跳过 n 字节（InputStream.skip 可能少跳，必须循环读）。 */
    private fun skipFully(input: InputStream, bytes: Long) {
        var remaining = bytes
        if (remaining <= 0L) return
        val buf = ByteArray(BUFFER_SIZE)
        while (remaining > 0L) {
            val want = minOf(buf.size.toLong(), remaining).toInt()
            val n = input.read(buf, 0, want)
            if (n < 0) throw EOFException("跳过 Range 前缀时流提前结束")
            remaining -= n.toLong()
        }
    }

    companion object {
        const val MODE_RETRY: Int = 3
        const val BUFFER_SIZE: Int = 8 * 1024
        const val SAVE_EVERY_BYTES: Long = 512L * 1024L
        const val SAVE_EVERY_MS: Long = 1000L
    }
}
