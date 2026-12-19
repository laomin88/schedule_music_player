package com.tingyu.player;

import android.media.AudioManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "SystemVolume")
public class SystemVolumePlugin extends Plugin {
    private static final int STREAM = AudioManager.STREAM_MUSIC;
    private final Handler main = new Handler(Looper.getMainLooper());
    private AudioManager audio;
    private boolean watching;
    private boolean resumed;
    private int lastIndex = -1;

    @Override public void load() {
        audio = getContext().getSystemService(AudioManager.class);
    }

    private int minimum() {
        return Build.VERSION.SDK_INT >= 28 ? audio.getStreamMinVolume(STREAM) : 0;
    }

    // Hardware keys and route changes need not produce a Settings notification.
    // Sample only while the sheet is visible and send changes across the bridge.
    private final Runnable sample = new Runnable() {
        @Override public void run() {
            if (!watching || !resumed) return;
            try {
                int index = audio.getStreamVolume(STREAM);
                if (index != lastIndex) {
                    lastIndex = index;
                    notifyListeners("volumeChanged", new JSObject().put("index", index)
                        .put("min", minimum()).put("max", audio.getStreamMaxVolume(STREAM))
                        .put("fixed", audio.isVolumeFixed()));
                }
                main.postDelayed(this, 200);
            } catch (RuntimeException error) {
                watching = false;
                notifyListeners("volumeChanged", new JSObject().put("unavailable", true));
            }
        }
    };

    private void refresh(int displayedIndex) {
        main.removeCallbacks(sample);
        lastIndex = displayedIndex;
        sample.run();
    }

    @PluginMethod public void watch(PluginCall call) {
        main.post(() -> {
            watching = true;
            refresh(-1);
            call.resolve();
        });
    }

    @PluginMethod public void setVolume(PluginCall call) {
        Integer index = call.getInt("index");
        main.post(() -> {
            try {
                if (index == null || audio.isVolumeFixed() || index < minimum()
                        || index > audio.getStreamMaxVolume(STREAM)) {
                    call.reject("无法设置此音量");
                    return;
                }
                audio.setStreamVolume(STREAM, index, 0);
                // The slider already shows the requested index. Only send a
                // correction if Android limited it, e.g. for headphones.
                refresh(index);
                call.resolve();
            } catch (RuntimeException error) {
                call.reject("无法调节系统媒体音量", error);
            }
        });
    }

    @PluginMethod public void hide(PluginCall call) {
        main.post(() -> {
            watching = false;
            main.removeCallbacks(sample);
            call.resolve();
        });
    }

    @Override protected void handleOnResume() { resumed = true; refresh(-1); }
    @Override protected void handleOnPause() { resumed = false; main.removeCallbacks(sample); }
    @Override protected void handleOnDestroy() { watching = false; main.removeCallbacks(sample); }
}
