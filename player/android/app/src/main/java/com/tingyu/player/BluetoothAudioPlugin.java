package com.tingyu.player;

import android.Manifest;
import android.app.Activity;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothClass;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.media.AudioDeviceCallback;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.media.MediaRouter2;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import androidx.activity.result.ActivityResult;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.util.LinkedHashMap;
import java.util.Map;

@CapacitorPlugin(name = "BluetoothAudio", permissions = {
    @Permission(alias = "nearby", strings = { Manifest.permission.BLUETOOTH_SCAN, Manifest.permission.BLUETOOTH_CONNECT }),
    @Permission(alias = "legacy", strings = { Manifest.permission.ACCESS_FINE_LOCATION })
})
public class BluetoothAudioPlugin extends Plugin {
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Map<String, BluetoothDevice> devices = new LinkedHashMap<>();
    private final String permission = Build.VERSION.SDK_INT >= 31 ? "nearby" : "legacy";
    private BluetoothAdapter adapter;
    private AudioManager audio;
    private boolean watching, listening, scanning;
    private String pairing;
    private PluginCall pending;

    @Override public void load() {
        BluetoothManager manager = getContext().getSystemService(BluetoothManager.class);
        adapter = manager == null ? null : manager.getAdapter();
        audio = getContext().getSystemService(AudioManager.class);
    }

    private boolean granted() {
        return getPermissionState(permission) == PermissionState.GRANTED;
    }

    private void remember(BluetoothDevice device) {
        BluetoothClass kind = device.getBluetoothClass();
        if (kind != null && kind.getMajorDeviceClass() != BluetoothClass.Device.Major.AUDIO_VIDEO
                && kind.getMajorDeviceClass() != BluetoothClass.Device.Major.UNCATEGORIZED
                && !kind.hasService(BluetoothClass.Service.RENDER)) return;
        if (device.getName() != null) devices.put(device.getAddress(), device);
    }

    // Only an output reported by Android counts as audio-connected. A bond or ACL link isn't enough.
    private boolean connected(BluetoothDevice device, AudioDeviceInfo[] outputs) {
        for (AudioDeviceInfo output : outputs) {
            int type = output.getType();
            if (type != AudioDeviceInfo.TYPE_BLUETOOTH_A2DP && type != AudioDeviceInfo.TYPE_BLE_HEADSET
                    && type != AudioDeviceInfo.TYPE_BLE_SPEAKER && type != AudioDeviceInfo.TYPE_HEARING_AID) continue;
            if (Build.VERSION.SDK_INT >= 28 && device.getAddress().equalsIgnoreCase(output.getAddress())) return true;
        }
        return false;
    }

    private void publish(String message) {
        if (!watching) return;
        JSArray rows = new JSArray();
        try {
            if (adapter != null && granted() && adapter.isEnabled()) {
                AudioDeviceInfo[] outputs = audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS);
                for (BluetoothDevice device : devices.values()) {
                    int bond = device.getBondState();
                    String state = connected(device, outputs) ? "connected"
                        : bond == BluetoothDevice.BOND_BONDED ? "paired"
                        : bond == BluetoothDevice.BOND_BONDING || device.getAddress().equals(pairing) ? "pairing" : "nearby";
                    rows.put(new JSObject().put("id", device.getAddress()).put("name", device.getName()).put("state", state));
                }
            }
        } catch (SecurityException ignored) {
            message = "请允许听屿访问附近设备后重试。";
        }
        notifyListeners("devicesChanged", new JSObject().put("devices", rows).put("scanning", scanning)
            .put("canSwitch", Build.VERSION.SDK_INT >= 34).put("message", message));
    }

    private final AudioDeviceCallback audioChanges = new AudioDeviceCallback() {
        @Override public void onAudioDevicesAdded(AudioDeviceInfo[] added) { publish(""); }
        @Override public void onAudioDevicesRemoved(AudioDeviceInfo[] removed) { publish(""); }
    };
    private final Runnable scanTimeout = () -> { stopScan(); publish(""); };
    private final Runnable pairTimeout = () -> {
        pairing = null;
        publish("配对等待超时，请确认设备状态后重试。");
    };

    private final BroadcastReceiver changes = new BroadcastReceiver() {
        @Override public void onReceive(Context context, Intent intent) {
            if (!listening || !granted()) return;
            String action = intent.getAction();
            BluetoothDevice device = intent.getParcelableExtra(BluetoothDevice.EXTRA_DEVICE);
            try {
                if (BluetoothAdapter.ACTION_DISCOVERY_FINISHED.equals(action)) {
                    if (!scanning || adapter.isDiscovering()) return;
                    scanning = false;
                    main.removeCallbacks(scanTimeout);
                } else if (BluetoothAdapter.ACTION_STATE_CHANGED.equals(action)) {
                    if (!adapter.isEnabled()) {
                        stopScan();
                        devices.clear();
                        pairing = null;
                        main.removeCallbacks(pairTimeout);
                    } else loadPaired();
                } else if (BluetoothDevice.ACTION_FOUND.equals(action)) {
                    if (!scanning || device == null) return;
                    remember(device);
                } else if (BluetoothDevice.ACTION_BOND_STATE_CHANGED.equals(action)) {
                    if (device == null || !devices.containsKey(device.getAddress())) return;
                    int bond = device.getBondState();
                    if (device.getAddress().equals(pairing) && bond != BluetoothDevice.BOND_BONDING) {
                        main.removeCallbacks(pairTimeout);
                        pairing = null;
                        publish(bond == BluetoothDevice.BOND_BONDED ? "配对完成，正在等待音频连接。" : "未完成配对，请让设备进入配对模式后重试。");
                        return;
                    }
                }
                publish("");
            } catch (SecurityException ignored) { publish("请允许访问附近设备后重试。"); }
        }
    };

    private void loadPaired() {
        for (BluetoothDevice device : adapter.getBondedDevices()) remember(device);
    }

    private void listen() {
        if (listening) return;
        IntentFilter filter = new IntentFilter(BluetoothDevice.ACTION_FOUND);
        filter.addAction(BluetoothDevice.ACTION_BOND_STATE_CHANGED);
        filter.addAction(BluetoothAdapter.ACTION_DISCOVERY_FINISHED);
        filter.addAction(BluetoothAdapter.ACTION_STATE_CHANGED);
        ContextCompat.registerReceiver(getContext(), changes, filter, ContextCompat.RECEIVER_EXPORTED);
        audio.registerAudioDeviceCallback(audioChanges, main);
        listening = true;
    }

    @PluginMethod public void watch(PluginCall call) {
        main.post(() -> {
            watching = true;
            try {
                if (adapter != null && granted()) {
                    listen();
                    if (adapter.isEnabled()) loadPaired();
                }
                publish(adapter == null ? "此设备没有可用的蓝牙适配器。" : "");
                call.resolve();
            } catch (SecurityException error) {
                call.reject("请允许访问附近设备后重试。");
            }
        });
    }

    @PluginMethod public void search(PluginCall call) {
        main.post(() -> {
            if (adapter == null) { call.reject("此设备没有可用的蓝牙适配器。"); return; }
            if (!watching || pending != null || pairing != null || scanning) { call.reject("请先完成当前操作。"); return; }
            pending = call;
            if (!granted()) requestPermissionForAlias(permission, call, "permitted");
            else permitted(call);
        });
    }

    @PermissionCallback private void permitted(PluginCall call) {
        if (call == null || pending != call) return;
        if (!granted()) {
            pending = null;
            call.reject(Build.VERSION.SDK_INT >= 31 ? "请允许听屿访问附近设备后重试。" : "此版本的 Android 需要定位权限才能搜索蓝牙设备。");
            return;
        }
        try {
            if (adapter.isEnabled()) startScan(call);
            else startActivityForResult(call, new Intent(BluetoothAdapter.ACTION_REQUEST_ENABLE), "enabled");
        } catch (RuntimeException error) {
            pending = null;
            call.reject("无法开启蓝牙，请确认蓝牙已打开。");
        }
    }

    @ActivityCallback private void enabled(PluginCall call, ActivityResult result) {
        if (call == null || pending != call) return;
        if (result.getResultCode() == Activity.RESULT_OK) startScan(call);
        else { pending = null; call.reject("蓝牙未开启，可重新搜索。"); }
    }

    private void startScan(PluginCall call) {
        pending = null;
        try {
            listen();
            devices.clear();
            loadPaired();
            scanning = adapter.startDiscovery();
            if (scanning) main.postDelayed(scanTimeout, 25000);
            publish(scanning ? "" : "暂时无法搜索，请确认蓝牙已开启后重试。");
            call.resolve();
        } catch (SecurityException error) { call.reject("请允许访问附近设备后重试。"); }
    }

    private void stopScan() {
        main.removeCallbacks(scanTimeout);
        if (!scanning) return;
        scanning = false;
        try { adapter.cancelDiscovery(); } catch (SecurityException ignored) {}
    }

    @PluginMethod public void stopSearch(PluginCall call) {
        main.post(() -> { stopScan(); publish(""); call.resolve(); });
    }

    @PluginMethod public void pair(PluginCall call) {
        main.post(() -> {
            BluetoothDevice device = devices.get(call.getString("id"));
            if (!watching || device == null || !granted() || pairing != null) { call.reject("请重新搜索设备。"); return; }
            stopScan();
            try {
                if (device.getBondState() == BluetoothDevice.BOND_NONE) {
                    if (!device.createBond()) { publish(""); call.reject("无法配对，请确认设备已进入配对模式。"); return; }
                    pairing = device.getAddress();
                    main.postDelayed(pairTimeout, 60000);
                }
                publish("");
                call.resolve();
            } catch (SecurityException error) { call.reject("请允许访问附近设备后重试。"); }
        });
    }

    @PluginMethod public void switchOutput(PluginCall call) {
        main.post(() -> {
            stopScan();
            publish("");
            try {
                if (Build.VERSION.SDK_INT >= 34 && MediaRouter2.getInstance(getContext()).showSystemOutputSwitcher()) {
                    call.resolve();
                    return;
                }
            } catch (IllegalStateException | SecurityException ignored) {
                // Some system builds disable the output switcher for third-party apps.
            }
            call.reject("请从通知栏的媒体输出中选择已配对的设备。");
        });
    }

    @Override protected void handleOnStop() {
        if (scanning) { stopScan(); publish(""); }
    }

    private void cleanup() {
        watching = false;
        if (pending != null) { pending.reject("搜索已取消。"); pending = null; }
        stopScan();
        main.removeCallbacks(pairTimeout);
        pairing = null;
        if (listening) {
            getContext().unregisterReceiver(changes);
            audio.unregisterAudioDeviceCallback(audioChanges);
            listening = false;
        }
        devices.clear();
    }

    @PluginMethod public void close(PluginCall call) {
        main.post(() -> { cleanup(); call.resolve(); });
    }
    @Override protected void handleOnDestroy() { cleanup(); }
}
