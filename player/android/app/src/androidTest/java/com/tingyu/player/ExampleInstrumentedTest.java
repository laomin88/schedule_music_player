package com.tingyu.player;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.assertFalse;

import android.content.Context;
import android.content.res.AssetManager;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;

import org.junit.Test;
import org.junit.runner.RunWith;

import java.io.IOException;
import java.io.InputStream;

/**
 * 原生包冒烟测试：确认 applicationId 与 Web 资源已正确打包，且不包含示例媒体。
 *
 * 在连接的设备或模拟器上通过 {@code ./gradlew connectedAndroidTest} 运行。
 */
@RunWith(AndroidJUnit4.class)
public class ExampleInstrumentedTest {

    @Test
    public void applicationIdIsConfigured() {
        Context appContext = InstrumentationRegistry.getInstrumentation().getTargetContext();
        assertEquals("com.tingyu.player", appContext.getPackageName());
    }

    @Test
    public void webEntryExists() throws Exception {
        assertTrue("assets/public/index.html 应存在", assetExists("public/index.html"));
    }

    @Test
    public void noBundledMedia() throws IOException {
        AssetManager assets = InstrumentationRegistry.getInstrumentation().getTargetContext().getAssets();
        for (String file : assets.list("public/assets/player")) {
            assertFalse(file, file.matches("(?i).*\\.(mp3|m4a|mp4|wav|webm|ogg|mov|flac)$"));
        }
    }

    private boolean assetExists(String assetPath) {
        AssetManager assets = InstrumentationRegistry.getInstrumentation().getTargetContext().getAssets();
        try (InputStream in = assets.open(assetPath)) {
            // 能读到至少一个字节即视为非空资源已打包。
            return in.read() != -1;
        } catch (IOException e) {
            return false;
        }
    }
}
