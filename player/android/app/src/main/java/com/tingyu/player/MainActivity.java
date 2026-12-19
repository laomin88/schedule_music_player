package com.tingyu.player;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    protected void onCreate(android.os.Bundle state) {
        registerPlugin(ShareImportPlugin.class);
        if (state != null && android.content.Intent.ACTION_SEND.equals(getIntent().getAction())) {
            setIntent(new android.content.Intent());
        }
        super.onCreate(state);
    }
}
