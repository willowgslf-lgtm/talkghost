package com.talkghost.reader.proxy

import org.json.JSONArray
import org.json.JSONObject

/**
 * 在线增量同步 / 作者资料 —— 等价复刻 server.py 的
 * do_sync / fetch_wp_users / fetch_wp_categories / normalize_wp_post / fetch_author_rest。
 * 全部为公开接口（无需登录），只直连 talkghost.com。
 */
object SiteSync {

    /** 增量同步回退 HTML 列表页时抓取的分类（与 server.py / scripts/fetch_data.py 保持一致）。 */
    val SYNC_CATEGORIES = listOf("lingyishijian", "minjianqitan", "qinshenjingli", "weijiezhimi")

    /**
     * 站点 App 首页接口给出的作者信息：user_avatar 是真实头像（thirdqq.qlogo.cn / cdn.talkghost.com），
     * 而 wp/v2/users 的 avatar_urls 几乎全是 default-avatar.png，列表页因此拿不到头像。
     */
    data class AppAuthor(
        val userId: String = "",
        val name: String = "",
        val avatar: String = "",
        val link: String = "",
    )

    /** app/getIndex 索引缓存：单次 POST 覆盖首页 20+ 篇文章，30 分钟内复用，避免每篇抓详情页。 */
    private const val APP_INDEX_TTL_MS = 30L * 60 * 1000
    private val appIndexLock = Any()
    private var appIndexAt = 0L
    private var appAuthorsByPost: Map<String, AppAuthor> = emptyMap()
    private var appAuthorsBySlug: Map<String, AppAuthor> = emptyMap()

    /**
     * 增量拉取文章列表（时间倒序）。优先 WP REST，失败回退 HTML 列表页解析。
     * 返回 (mode, posts)，posts 为已按 id 去重、截断到 limit 的元信息 JSON 列表。
     */
    fun doSync(remote: RemoteFetcher, after: String, limit: Int): Pair<String, List<JSONObject>> {
        var mode = "rest"
        val posts = mutableListOf<JSONObject>()
        val params = linkedMapOf(
            "per_page" to limit.toString(),
            "orderby" to "date",
            "order" to "desc",
        )
        if (after.isNotEmpty()) params["after"] = after.replace(" ", "T")
        val (status, data) = remote.requestRemote("wp/v2/posts?" + formEncode(params), null, null)
        // App 首页接口一次请求即可拿到首页文章的真实作者头像（REST avatar_urls 全是默认图）。
        val (appByPost, appBySlug) = appAuthorIndex(remote)
        if (status == 200 && data is JSONArray) {
            val users = try { fetchWpUsers(remote) } catch (_: Exception) { emptyMap<String, Map<String, String>>() }
            val cats = try { fetchWpCategories(remote) } catch (_: Exception) { emptyMap<String, String>() }
            for (i in 0 until data.length()) {
                val raw = data.optJSONObject(i) ?: continue
                if (raw.isNull("id")) continue
                posts.add(normalizeWpPost(raw, users, cats, appByPost to appBySlug))
            }
        } else {
            mode = "html"
            for (slug in SYNC_CATEGORIES) {
                val (st, html) = remote.httpGet(SiteConfig.SITE + "/" + slug)
                if (st != 200 || html.isEmpty()) continue
                val items = ListPageParser().parse(html)
                for (item in items) {
                    // HTML 列表页本身不含作者字段；用 app/getIndex 的同 id 作者索引补齐真实头像。
                    val appAuthor = appByPost[item.optString("id")]
                    item.put("author", appAuthor?.name.orEmpty())
                    item.put("author_id", appAuthor?.userId.orEmpty())
                    item.put("author_avatar", appAuthor?.avatar.orEmpty())
                    item.put("author_url", appAuthor?.link.orEmpty())
                    item.put("author_bio", "")
                    item.put("paragraphs", JSONArray())
                    item.put("images", JSONArray())
                    posts.add(item)
                }
                if (posts.size >= limit * 4) break
            }
            if (after.isNotEmpty()) {
                posts.removeAll { p ->
                    val d = p.optString("date")
                    !(d.isNotEmpty() && d >= after)
                }
            }
            posts.sortByDescending { it.optString("date") }
        }
        // 按 id 去重（保持顺序），截断到 limit
        val seen = HashSet<String>()
        val out = mutableListOf<JSONObject>()
        for (p in posts) {
            val id = p.optString("id")
            if (id.isEmpty() || !seen.add(id)) continue
            out.add(p)
            if (out.size >= limit) break
        }
        return mode to out
    }

    /**
     * WP REST 拉取用户表（对齐最新 server.py）：
     * - 分页拉取最多 3 页（300 人）；
     * - 索引键同时含数字 id 与 B2 用户页 /users/<key>（或 /author/<key>）后缀；
     * - author_url 取 u.get("link")（站点真实用户页 URL）。
     */
    fun fetchWpUsers(remote: RemoteFetcher): Map<String, Map<String, String>> {
        val out = HashMap<String, Map<String, String>>()
        for (page in 1..3) {
            val (status, data) = remote.requestRemote("wp/v2/users?per_page=100&page=$page", null, null)
            if (status != 200 || data !is JSONArray || data.length() == 0) break
            for (i in 0 until data.length()) {
                val u = data.optJSONObject(i) ?: continue
                if (u.isNull("id")) continue
                val avatar = firstAvatarUrlSkipDefault(u)
                val info = mapOf(
                    "name" to u.optString("name").ifEmpty { u.optString("slug") },
                    "avatar" to avatar,
                    "bio" to u.optString("description"),
                    "author_url" to u.optString("link"),
                    "wp_id" to u.opt("id").toString(),
                )
                out[u.opt("id").toString()] = info
                val m = Regex("/(?:users|author)/([^/?#]+)$").find(info["author_url"] ?: "")
                if (m != null) out[m.groupValues[1]] = info
            }
        }
        return out
    }

    /**
     * 从 b2/v1/app/getIndex 构建 (postId → 作者) 与 (用户页 slug → 作者) 两张索引。
     *
     * 站点 wp/v2/users 的 avatar_urls 几乎全是 default-avatar.png，而 App 首页接口
     * 直接返回 user_avatar / user_avatar_webp 真实地址。一次 POST 覆盖首页 20+ 篇，
     * 进程内缓存 30 分钟，避免为每篇文章抓详情页造成卡顿。
     * 失败时返回空索引，列表降级为 REST 字段，不影响主流程。
     */
    private fun appAuthorIndex(remote: RemoteFetcher): Pair<Map<String, AppAuthor>, Map<String, AppAuthor>> {
        synchronized(appIndexLock) {
            val now = System.currentTimeMillis()
            if (appIndexAt > 0 && now - appIndexAt < APP_INDEX_TTL_MS && appAuthorsByPost.isNotEmpty()) {
                return appAuthorsByPost to appAuthorsBySlug
            }
            val (status, data) = try {
                remote.requestRemoteJson("b2/v1/app/getIndex", JSONObject(), null)
            } catch (_: Exception) {
                return emptyMap<String, AppAuthor>() to emptyMap()
            }
            if (status != 200) return emptyMap<String, AppAuthor>() to emptyMap()
            val byPost = HashMap<String, AppAuthor>()
            val bySlug = HashMap<String, AppAuthor>()
            val sections = when (data) {
                is JSONArray -> data
                is JSONObject -> data.optJSONArray("data") ?: data.optJSONArray("posts")
                else -> null
            }
            if (sections != null) {
                for (s in 0 until sections.length()) {
                    val section = sections.opt(s)
                    // 顶层可能是 [{data:[...]}] 分段，也可能直接是文章数组。
                    val items = when (section) {
                        is JSONObject -> section.optJSONArray("data") ?: section.optJSONArray("posts")
                        is JSONArray -> section
                        else -> null
                    } ?: continue
                    for (j in 0 until items.length()) {
                        val p = items.optJSONObject(j) ?: continue
                        val avatar = nonDefault(p.optString("user_avatar")).ifEmpty {
                            nonDefault(p.optString("user_avatar_webp"))
                        }
                        if (avatar.isEmpty()) continue
                        val link = p.optString("user_link")
                        val author = AppAuthor(
                            userId = p.opt("user_id")?.toString().orEmpty(),
                            name = p.optString("user_name"),
                            avatar = avatar,
                            link = link,
                        )
                        val postId = p.opt("id")?.toString().orEmpty()
                        if (postId.isNotEmpty()) byPost[postId] = author
                        val slug = slugFromLink(link)
                        if (slug.isNotEmpty()) bySlug[slug] = author
                    }
                }
            }
            if (byPost.isNotEmpty()) {
                appAuthorsByPost = byPost
                appAuthorsBySlug = bySlug
                appIndexAt = now
            }
            return byPost to bySlug
        }
    }

    /** 过滤站点占位图；空串与协议相对地址一并归一。 */
    private fun nonDefault(raw: String): String {
        var url = raw.trim()
        if (url.isEmpty() || url.startsWith(":")) return ""
        if (url.startsWith("//")) url = "https:" + url
        if (!url.startsWith("http")) return ""
        if (url.contains("default-avatar") || url.contains("default-img")) return ""
        return url
    }

    /** 从 /users/<slug> 或 /author/<slug> 取用户页 slug，作为作者索引的备用键。 */
    private fun slugFromLink(link: String): String =
        Regex("/(?:users|author)/([^/?#]+)").find(link)?.groupValues?.get(1).orEmpty()

    /**
     * 按作者 slug/id 取真实头像（供作者页等单条场景使用，命中缓存不发请求）。
     */
    fun findAppAuthorAvatar(remote: RemoteFetcher, key: String): String {
        if (key.isEmpty()) return ""
        val (_, bySlug) = appAuthorIndex(remote)
        bySlug[key]?.let { if (it.avatar.isNotEmpty()) return it.avatar }
        // 数字 id 与 user_id 对照
        bySlug.values.firstOrNull { it.userId == key }?.let { return it.avatar }
        return ""
    }

    fun fetchWpCategories(remote: RemoteFetcher): Map<String, String> {
        val (status, data) = remote.requestRemote("wp/v2/categories?per_page=100", null, null)
        val out = HashMap<String, String>()
        if (status == 200 && data is JSONArray) {
            for (i in 0 until data.length()) {
                val c = data.optJSONObject(i) ?: continue
                if (c.isNull("id")) continue
                out[c.opt("id").toString()] = c.optString("name")
            }
        }
        return out
    }

    fun normalizeWpPost(
        raw: JSONObject,
        users: Map<String, Map<String, String>>,
        cats: Map<String, String>,
        appAuthors: Pair<Map<String, AppAuthor>, Map<String, AppAuthor>> = emptyMap<String, AppAuthor>() to emptyMap(),
    ): JSONObject {
        val authorId = raw.opt("author")?.toString() ?: ""
        val u = users[authorId] ?: emptyMap()
        // 优先取 App 首页接口给出的真实头像；REST 默认图仅作为兜底。
        val postId = raw.opt("id")?.toString().orEmpty()
        val appAuthor = appAuthors.first[postId] ?: run {
            val slug = slugFromLink(u["author_url"].orEmpty())
            if (slug.isEmpty()) null else appAuthors.second[slug]
        }
        val restAvatar = u["avatar"].orEmpty()
        val realAvatar = appAuthor?.avatar?.takeIf { it.isNotEmpty() } ?: nonDefault(restAvatar)
        val catNames = mutableListOf<String>()
        val catArr = raw.optJSONArray("categories")
        if (catArr != null) {
            for (i in 0 until catArr.length()) {
                val name = cats[catArr.opt(i)?.toString() ?: ""]
                if (name != null) catNames.add(name)
            }
        }
        return JSONObject().apply {
            put("id", raw.opt("id")?.toString() ?: "")
            put("title", JsonUtil.stripTags(raw.optJSONObject("title")?.opt("rendered")))
            put("url", raw.optString("link"))
            put("date", raw.optString("date"))
            put("excerpt", JsonUtil.stripTags(raw.optJSONObject("excerpt")?.opt("rendered")))
            put("categories", JSONArray(catNames))
            put("comments", "")
            // WP REST 列表默认不带 _embed，带回时优先用特色图，避免相关故事只剩首字占位
            put("image", firstFeaturedImage(raw))
            put("author", appAuthor?.name?.takeIf { it.isNotEmpty() } ?: (u["name"] ?: ""))
            put("author_id", appAuthor?.userId?.takeIf { it.isNotEmpty() } ?: authorId)
            put("author_avatar", realAvatar)
            put("author_url", appAuthor?.link?.takeIf { it.isNotEmpty() } ?: (u["author_url"] ?: ""))
            put("author_bio", u["bio"] ?: "")
            put("paragraphs", JSONArray())
            put("images", JSONArray())
        }
    }

    /**
     * WP REST 拉取作者资料；key 可为数字 id 或昵称/slug。找不到返回 null。
     *
     * 3.0.8 修复「用户头像点不开」：站点 wp/v2/users?search= 现返回空数组，REST 路径拿不到
     * 作者资料。当 REST 失败或头像为空时，回退抓取作者主页 HTML，用 ArticleParser 解析
     * 真实头像/作者名/作者链接，与 REST 结果合并（HTML 优先、REST 兜底）。
     */
    fun fetchAuthorRest(remote: RemoteFetcher, key: String): JSONObject? {
        val rest = fetchAuthorRestOnly(remote, key)
        // REST 拿到完整资料（含头像）直接返回
        if (rest != null && rest.optString("author_avatar").isNotEmpty()) {
            return rest
        }
        // REST 失败或无头像：HTML 回退
        val html = fetchAuthorHtmlRaw(remote, key)
        if (html.isEmpty()) return rest
        val ap = ArticleParser()
        ap.parse(html)
        val a = ap.author
        if (a.optString("author_avatar").isEmpty() && a.optString("author").isEmpty()) {
            return rest
        }
        // 合并：HTML 解析到的信息优先，缺失项用 REST 兜底
        return JSONObject().apply {
            put("author", a.optString("author").ifEmpty {
                rest?.optString("author")?.ifEmpty { key } ?: key
            })
            put("author_id", a.optString("author_id").ifEmpty {
                rest?.optString("author_id") ?: ""
            })
            put("author_avatar", a.optString("author_avatar").ifEmpty {
                rest?.optString("author_avatar") ?: ""
            })
            put("author_url", a.optString("author_url").ifEmpty {
                rest?.optString("author_url") ?: ""
            })
            put("author_bio", a.optString("author_bio").ifEmpty {
                rest?.optString("author_bio") ?: ""
            })
            // BUGFIX 3.3.4：HTML 合并路径必须带上 REST 的数字作者 id，
            // 否则 Router.handleAuthor 的 wpId 分支拿不到 id，"我的发布"文章恒空。
            put("wp_id", rest?.optString("wp_id") ?: "")
        }
    }

    /** 仅走 WP REST 拉取作者资料，不做 HTML 回退。找不到返回 null。 */
    private fun fetchAuthorRestOnly(remote: RemoteFetcher, key: String): JSONObject? {
        val data: JSONObject
        if (key.all { it.isDigit() }) {
            val (status, d) = remote.requestRemote("wp/v2/users/" + key, null, null)
            if (status != 200 || d !is JSONObject) return null
            data = d
        } else {
            val (status, d) = remote.requestRemote(
                "wp/v2/users?search=" + urlEncodeComponent(key) + "&per_page=5", null, null,
            )
            if (status != 200 || d !is JSONArray || d.length() == 0) return null
            data = d.optJSONObject(0) ?: return null
        }
        val avatar = firstAvatarUrl(data)
        val nice = data.optString("nicename").ifEmpty { data.optString("slug").ifEmpty { key } }
        return JSONObject().apply {
            put("author", data.optString("name").ifEmpty { nice })
            put("author_id", data.opt("id")?.toString() ?: "")
            put("author_avatar", avatar)
            put("author_url", SiteConfig.SITE + "/author/" + nice)
            put("author_bio", data.optString("description"))
            // BUGFIX 3.3.4：与 server.py 生效版 fetch_author_rest 对齐：
            // wp/v2/users/<id> 与 search 两分支的 data.id 即 WP 数字作者 id，
            // 供 Router.handleAuthor 拉 wp/v2/posts?author=<wp_id>（"我的发布"文章源）。
            put("wp_id", data.opt("id")?.toString() ?: "")
        }
    }

    /**
     * 抓取作者主页 HTML。先试 /users/<key>，再试 /author/<key>，
     * key 可能是 slug 或数字 id，哪个返回 200 用哪个；都失败返回空串。
     */
    private fun fetchAuthorHtmlRaw(remote: RemoteFetcher, key: String): String {
        for (path in listOf("/users/", "/author/")) {
            val (status, html) = remote.httpGet(SiteConfig.SITE + path + key)
            if (status == 200 && html.isNotEmpty()) return html
        }
        return ""
    }

    /** 从 WP REST 的 _embedded / yoast_head_json 中取真实封面 URL，没有则空串。 */
    private fun firstFeaturedImage(raw: JSONObject): String {
        val embedded = raw.optJSONObject("_embedded") ?: return ""
        val media = embedded.optJSONArray("wp:featuredmedia")?.optJSONObject(0) ?: return ""
        val url = media.optString("source_url").ifEmpty { media.optString("url") }
        return if (url.startsWith("http")) url else ""
    }

    /** avatar_urls 第一个非空 URL（对齐 server.py 的取值方式）。 */
    private fun firstAvatarUrl(u: JSONObject): String {
        val arr = u.optJSONObject("avatar_urls") ?: return ""
        val keys = mutableListOf<String>()
        val it = arr.keys()
        while (it.hasNext()) keys.add(it.next())
        for (k in keys) {
            val v = arr.optString(k)
            if (v.isNotEmpty()) return v
        }
        return ""
    }

    /** 同上，但跳过默认头像（fetch_wp_users 的新增过滤）。 */
    private fun firstAvatarUrlSkipDefault(u: JSONObject): String {
        val arr = u.optJSONObject("avatar_urls") ?: return ""
        val keys = mutableListOf<String>()
        val it = arr.keys()
        while (it.hasNext()) keys.add(it.next())
        for (k in keys) {
            val v = arr.optString(k)
            if (v.isNotEmpty() && !v.contains("default-avatar")) return v
        }
        return ""
    }
}
