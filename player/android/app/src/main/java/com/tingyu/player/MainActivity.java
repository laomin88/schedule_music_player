package com.tingyu.player;

import android.media.AudioManager;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    protected void onCreate(android.os.Bundle state) {
        registerPlugin(ShareImportPlugin.class);
        registerPlugin(BluetoothAudioPlugin.class);
        registerPlugin(SystemVolumePlugin.class);
        if (state != null && android.content.Intent.ACTION_SEND.equals(getIntent().getAction())) {
            setIntent(new android.content.Intent());
        }
        super.onCreate(state);
        setVolumeControlStream(AudioManager.STREAM_MUSIC);
    }
}
