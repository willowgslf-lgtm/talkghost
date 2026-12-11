package com.talkghost.reader.tts

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 云端配置解析的真实业务逻辑测试（不 mock TTS 逻辑，只注入 assets 文本与 prefs 读接口）。
 *
 * 覆盖真机升级场景：v3.1.4 的 SharedPreferences 里残留 provider=edge 时，
 * v3.1.5 随包下发的 mimo 配置必须仍然生效，否则 /api/tts/status 会返回
 * cloudAvailable=false、voices=[]，用户看到「云端和离线音色都不可用」。
 */
class CloudTtsConfigTest {

    /** 内存版 SharedPreferences 读接口，模拟真机上的旧数据。 */
    private class MemoryStore(
        private val values: Map<String, Any> = emptyMap(),
    ) : CloudConfigStore {
        override fun contains(key: String): Boolean = values.containsKey(key)
        override fun getString(key: String, defaultValue: String): String =
            values[key] as? String ?: defaultValue
        override fun getBoolean(key: String, defaultValue: Boolean): Boolean =
            values[key] as? Boolean ?: defaultValue
        override fun getInt(key: String, defaultValue: Int): Int =
            values[key] as? Int ?: defaultValue
    }

    companion object {
        /** 模拟 CI 注入后的 assets 内容；测试 Key 非真实凭据，绝不写进仓库。 */
        private const val CI_ASSETS = """
            {"enabled":true,"provider":"mimo","url":"","apiKey":"",
             "mimoApiKey":"sk-unit-test-placeholder-not-a-real-key",
             "mimoEndpoint":"https://api.xiaomimimo.com/v1/chat/completions",
             "mimoModel":"mimo-v2.5-tts"}
        """

        /** v3.1.4 老版本写进 SharedPreferences 的 edge 配置（没有 configVersion）。 */
        private val STALE_EDGE_PREFS = mapOf<String, Any>(
            "provider" to "edge",
            "enabled" to true,
            "url" to "https://old-edge-gateway.invalid",
            "apiKey" to "stale-edge-key",
        )
    }

    @Test
    fun freshInstallUsesBundledMimoConfig() {
        val config = CloudTtsClient.resolveConfig(CI_ASSETS, MemoryStore())

        assertTrue(config.enabled)
        assertTrue(config.isMimo())
        assertTrue(config.mimoApiKey.isNotBlank())
        assertTrue(config.isConfiguredForTest())
    }

    @Test
    fun staleV314EdgePrefsMustNotOverrideBundledMimoConfig() {
        val config = CloudTtsClient.resolveConfig(CI_ASSETS, MemoryStore(STALE_EDGE_PREFS))

        assertTrue("旧 edge 数据不能把 provider 改回 edge", config.isMimo())
        assertTrue("旧 edge 数据不能关掉云端", config.enabled)
        assertTrue(config.mimoApiKey.isNotBlank())
        assertTrue(config.isConfiguredForTest())
    }

    @Test
    fun versionedRuntimeConfigStillOverridesBundledConfig() {
        val runtime = STALE_EDGE_PREFS + mapOf<String, Any>(
            "configVersion" to 2,
            "provider" to "mimo",
            "mimoApiKey" to "sk-user-entered-placeholder",
            "url" to "",
        )
        val config = CloudTtsClient.resolveConfig(CI_ASSETS, MemoryStore(runtime))

        assertTrue(config.isMimo())
        assertEquals("sk-user-entered-placeholder", config.mimoApiKey)
    }

    @Test
    fun legacyPrefsStillWorkWhenBundledKeyIsAbsent() {
        val assetsWithoutKey = """
            {"enabled":false,"provider":"mimo","url":"","apiKey":"","mimoApiKey":""}
        """
        val config = CloudTtsClient.resolveConfig(assetsWithoutKey, MemoryStore(STALE_EDGE_PREFS))

        assertFalse(config.isMimo())
        assertEquals("https://old-edge-gateway.invalid", config.url)
        assertTrue(config.isConfiguredForTest())
    }

    @Test
    fun emptyAssetsAndNoPrefsKeepCloudDisabled() {
        val config = CloudTtsClient.resolveConfig("", null)

        assertFalse(config.enabled)
        assertFalse(config.isConfiguredForTest())
    }

    /** 与 CloudTtsClient.isConfigured() 同规则，便于本测试直接断言。 */
    private fun CloudTtsClient.Config.isConfiguredForTest(): Boolean {
        if (!enabled) return false
        return if (isMimo()) {
            mimoApiKey.isNotBlank()
        } else {
            url.startsWith("https://") || url.startsWith("http://")
        }
    }
}
