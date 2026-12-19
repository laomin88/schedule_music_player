package com.tingyu.player;

import android.app.Application;
import android.util.Log;

import java.net.FileNameMap;
import java.net.URLConnection;
import java.util.Collections;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

/**
 * Debug-only Application for the apksim emulator.
 *
 * <p>apksim's system image cannot parse its bundled {@code debian.mime.types}, so
 * {@code DefaultMimeMapFactory.create()} fails. Capacitor's WebViewLocalServer calls
 * {@link URLConnection#guessContentTypeFromName(String)}, receives an empty MIME type and
 * refuses to load the app's JS modules (white screen). When that specific failure is
 * detected, install a small extension-to-MIME fallback for the current process only.
 * Real devices keep the platform behavior.</p>
 */
public class DebugApplication extends Application {
    private static final String TAG = "TingyuDebug";
    private static final Map<String, String> FALLBACK_MIME_TYPES;

    static {
        Map<String, String> types = new HashMap<>();
        types.put("js", "application/javascript");
        types.put("mjs", "application/javascript");
        types.put("css", "text/css");
        types.put("html", "text/html");
        types.put("svg", "image/svg+xml");
        types.put("png", "image/png");
        types.put("m4a", "audio/mp4");
        types.put("mp4", "video/mp4");
        types.put("json", "application/json");
        FALLBACK_MIME_TYPES = Collections.unmodifiableMap(types);
    }

    @Override
    public void onCreate() {
        super.onCreate();
        try {
            URLConnection.guessContentTypeFromName("probe.js");
        } catch (RuntimeException error) {
            if (!isBrokenSystemMimeMap(error)) {
                // Never swallow unrelated platform failures.
                throw error;
            }
            URLConnection.setFileNameMap(new FallbackFileNameMap());
            Log.i(TAG, "Broken system MIME map detected (DefaultMimeMapFactory/debian.mime.types); "
                    + "installed debug-only extension fallback for this process", error);
        }
    }

    private static boolean isBrokenSystemMimeMap(Throwable error) {
        Throwable cause = error;
        while (cause != null) {
            if (cause.getClass().getName().contains("DefaultMimeMapFactory")) {
                return true;
            }
            String message = cause.getMessage();
            if (message != null
                    && (message.contains("DefaultMimeMapFactory")
                            || message.contains("debian.mime.types"))) {
                return true;
            }
            Throwable next = cause.getCause();
            if (next == cause) {
                break;
            }
            cause = next;
        }
        return false;
    }

    private static final class FallbackFileNameMap implements FileNameMap {
        @Override
        public String getContentTypeFor(String fileName) {
            if (fileName == null) {
                return null;
            }
            int dot = fileName.lastIndexOf('.');
            if (dot < 0 || dot == fileName.length() - 1) {
                return null;
            }
            String extension = fileName.substring(dot + 1).toLowerCase(Locale.ROOT);
            return FALLBACK_MIME_TYPES.get(extension);
        }
    }
}
