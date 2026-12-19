package com.tingyu.player;

import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.SystemClock;
import android.webkit.MimeTypeMap;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.*;
import java.net.*;
import java.util.*;
import java.util.concurrent.*;
import javax.net.ssl.HttpsURLConnection;

@CapacitorPlugin(name = "ShareImport")
public class ShareImportPlugin extends Plugin {
    private static final int MEDIA_LIMIT = 200 * 1024 * 1024;
    private static final String UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
    private volatile String cancelled = "";
    private volatile HttpsURLConnection active;
    private volatile String activeId = "";
    private final ExecutorService io = Executors.newSingleThreadExecutor();

    private File folder(String name) {
        File dir = new File(getContext().getFilesDir(), name);
        dir.mkdirs();
        return dir;
    }

    private SharedPreferences inbox() {
        return getContext().getSharedPreferences("share-inbox", Context.MODE_PRIVATE);
    }

    // BridgeActivity dispatches both the launch intent and new singleTask intents here.
    @Override protected void handleOnNewIntent(Intent intent) {
        if (!Intent.ACTION_SEND.equals(intent.getAction())) return;
        CharSequence text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT);
        Object extra = intent.getParcelableExtra(Intent.EXTRA_STREAM);
        Uri uri = extra instanceof Uri ? (Uri) extra : intent.getData();
        if (intent.getClipData() != null && intent.getClipData().getItemCount() > 0) {
            android.content.ClipData.Item clip = intent.getClipData().getItemAt(0);
            if (text == null) text = clip.getText();
            if (uri == null) uri = clip.getUri();
        }
        // Some apps put only a title in EXTRA_TEXT and the actual link in ClipData.
        if (uri != null && ("https".equals(uri.getScheme()) || "http".equals(uri.getScheme()))) {
            text = text == null ? uri.toString() : text + "\n" + uri;
        }
        final String value = text == null ? "" : text.toString();
        final Uri stream = uri;
        final String type = intent.getType();
        getActivity().setIntent(new Intent());
        io.execute(() -> {
            String id = UUID.randomUUID().toString();
            JSObject item = new JSObject().put("id", id).put("time", System.currentTimeMillis());
            File temp = new File(folder("inbox"), id);
            try {
                if (stream != null && "content".equals(stream.getScheme()) && type != null
                        && (type.startsWith("audio/") || type.startsWith("video/"))) {
                    if ((intent.getFlags() & Intent.FLAG_GRANT_READ_URI_PERMISSION) == 0
                            || (getContext().getPackageName() + ".fileprovider").equals(stream.getAuthority()))
                        throw new IOException();
                    try (InputStream in = getContext().getContentResolver().openInputStream(stream);
                         OutputStream out = new FileOutputStream(temp)) {
                        copy(in, out, MEDIA_LIMIT);
                    }
                    item.put("fileId", id).put("mime", type).put("name", type.startsWith("video") ? "分享视频" : "分享音频");
                } else {
                    item.put("text", value.substring(0, Math.min(value.length(), 16384)));
                }
            } catch (Exception e) {
                temp.delete();
                item.put("error", "无法读取分享文件，请检查文件权限及大小后重新分享。");
            }
            inbox().edit().putString(id, item.toString()).commit();
            notifyListeners("shareReady", new JSObject());
        });
    }

    @PluginMethod public void pending(PluginCall call) {
        try {
            List<JSONObject> items = new ArrayList<>();
            for (Object json : inbox().getAll().values()) items.add(new JSONObject(json.toString()));
            items.sort(Comparator.comparingLong(item -> item.optLong("time")));
            call.resolve(new JSObject().put("items", new JSONArray(items)));
        } catch (Exception e) { call.reject("读取分享失败"); }
    }

    @PluginMethod public void ack(PluginCall call) {
        String id = call.getString("id", "");
        if (!inbox().contains(id)) { call.resolve(); return; }
        new File(folder("inbox"), id).delete();
        inbox().edit().remove(id).apply();
        call.resolve();
    }

    @PluginMethod public void files(PluginCall call) {
        File dir = folder("imports");
        String[] names = dir.list();
        call.resolve(new JSObject().put("root", Uri.fromFile(dir).toString() + "/")
                .put("names", new JSONArray(Arrays.asList(names == null ? new String[0] : names))));
    }

    @PluginMethod public void drop(PluginCall call) {
        String name = call.getString("file", "");
        if (!name.matches("[a-f0-9-]{36}\\.[a-zA-Z0-9]+")) { call.reject("文件名无效"); return; }
        File file = new File(folder("imports"), name);
        if (file.exists() && !file.delete()) call.reject("无法删除下载");
        else call.resolve();
    }

    private static void copy(InputStream in, OutputStream out, int limit) throws IOException {
        byte[] buffer = new byte[65536];
        long start = SystemClock.elapsedRealtime();
        int count, total = 0;
        while ((count = in.read(buffer)) != -1) {
            total += count;
            if (total > limit || SystemClock.elapsedRealtime() - start > 120000)
                throw new IOException();
            out.write(buffer, 0, count);
        }
        if (total == 0) throw new IOException();
    }

    private JSObject save(InputStream in, String mime, long expected) throws IOException {
        String ext = MimeTypeMap.getSingleton().getExtensionFromMimeType(mime);
        if (ext == null || ext.equals("bin") || !ext.matches("[a-zA-Z0-9]+")) ext = "mp4";
        File file = new File(folder("imports"), UUID.randomUUID() + "." + ext);
        try (OutputStream out = new FileOutputStream(file)) {
            copy(in, out, MEDIA_LIMIT);
            if (expected > 0 && file.length() != expected) throw new IOException();
            return new JSObject().put("file", file.getName()).put("bytes", file.length());
        } catch (IOException e) {
            file.delete();
            throw e;
        }
    }

    @PluginMethod public void adopt(PluginCall call) {
        io.execute(() -> {
            String id = call.getString("id", "");
            if (!inbox().contains(id)) { call.reject("文件已过期"); return; }
            try (InputStream in = new FileInputStream(new File(folder("inbox"), id))) {
                String mime = new JSONObject(inbox().getString(id, "{}")).getString("mime");
                call.resolve(save(in, mime, -1));
            } catch (Exception e) { call.reject("保存分享文件失败"); }
        });
    }

    // Read only the allowlist packaged with the app. Never accept domains or headers from JS.
    private JSONObject platforms;

    private JSONObject platformFor(URL url, boolean media) throws Exception {
        if (!url.getProtocol().equals("https") || url.getUserInfo() != null || url.getPort() != -1) throw new IOException();
        if (platforms == null) {
            try (InputStream in = getContext().getAssets().open("public/share-platforms.json");
                 ByteArrayOutputStream data = new ByteArrayOutputStream()) {
                copy(in, data, 65536);
                platforms = new JSONObject(data.toString("UTF-8"));
            }
        }
        String host = url.getHost().toLowerCase(Locale.ROOT);
        for (Iterator<String> it = platforms.keys(); it.hasNext();) {
            JSONObject rule = platforms.getJSONObject(it.next());
            JSONArray domains = rule.getJSONArray(media ? "media" : "pages");
            for (int i = 0; i < domains.length(); i++) {
                String domain = domains.getString(i);
                if (host.equals(domain) || host.endsWith("." + domain)) return rule;
            }
            if (media && (host + url.getPath().replaceFirst("/$", "")).equals(rule.optString("gateway"))) return rule;
        }
        throw new IOException();
    }

    @PluginMethod public void cancel(PluginCall call) {
        cancelled = call.getString("id", "");
        HttpsURLConnection request = active;
        if (request != null && cancelled.equals(activeId)) request.disconnect();
        call.resolve();
    }

    @PluginMethod public void request(PluginCall call) {
        io.execute(() -> {
            boolean media = call.getBoolean("media", false);
            HttpsURLConnection connection = null;
            try {
                URL url = new URI(call.getString("url", "")).toURL();
                JSONObject rule = platformFor(url, media);
                connection = (HttpsURLConnection) url.openConnection();
                connection.setInstanceFollowRedirects(false);
                connection.setConnectTimeout(12000);
                connection.setReadTimeout(18000);
                connection.setUseCaches(false);
                connection.setRequestProperty("User-Agent", UA);
                connection.setRequestProperty("Accept-Encoding", "identity");
                if (media) connection.setRequestProperty("Referer", rule.getString("referer"));
                activeId = call.getString("id");
                active = connection;
                if (cancelled.equals(activeId)) throw new IOException();
                int status = connection.getResponseCode();
                if (status >= 300 && status < 400 && connection.getHeaderField("Location") != null) {
                    call.resolve(new JSObject().put("redirect", connection.getHeaderField("Location")));
                    return;
                }
                int limit = media ? MEDIA_LIMIT : 5 * 1024 * 1024;
                if (status != 200) throw new IOException();
                if (connection.getContentLengthLong() > limit) { call.reject("资源过大，无法导入。"); return; }
                try (InputStream in = connection.getInputStream()) {
                    if (media) {
                        String type = connection.getContentType().split(";")[0];
                        if (!type.matches("(audio|video)/.+|application/octet-stream")) throw new IOException();
                        call.resolve(save(in, type, connection.getContentLengthLong()));
                    } else {
                        ByteArrayOutputStream data = new ByteArrayOutputStream();
                        copy(in, data, limit);
                        call.resolve(new JSObject().put("html", data.toString("UTF-8")));
                    }
                }
            } catch (Exception e) { call.reject("无法访问公开作品，请检查网络或重新分享。"); }
            finally {
                active = null;
                if (connection != null) connection.disconnect();
            }
        });
    }

    @Override protected void handleOnDestroy() { io.shutdown(); }
}
