package com.hankun.paylist;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.print.PrintAttributes;
import android.print.PrintDocumentAdapter;
import android.print.PrintManager;
import android.provider.MediaStore;
import android.provider.Settings;
import android.util.Base64;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsetsController;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.Toast;
import android.window.OnBackInvokedCallback;
import android.window.OnBackInvokedDispatcher;

import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * หารกัน (HanKun) — Offline Android WebView Host Activity.
 * Serves local web assets from a virtual HTTPS origin so localStorage and IndexedDB
 * (slip images) persist reliably across restarts without file:// origin restrictions.
 */
public class MainActivity extends Activity {

    private static final String VIRTUAL_HOST = "appassets.androidplatform.net";
    private static final String VIRTUAL_ORIGIN = "https://" + VIRTUAL_HOST;
    private static final String START_URL = VIRTUAL_ORIGIN + "/index.html";
    private static final String APP_SUBFOLDER = "HanKun";

    private static final int REQ_FILE_CHOOSER = 1001;
    private static final int REQ_LEGACY_STORAGE = 1002;

    private static final int COLOR_LIGHT_BAR = Color.parseColor("#F4F6F3");
    private static final int COLOR_DARK_BAR = Color.parseColor("#0C110F");

    private WebView webView;
    private ValueCallback<Uri[]> filePathCallback;
    private long lastBackPressMs = 0L;
    private OnBackInvokedCallback backInvokedCallback;

    @SuppressLint({"SetJavaScriptEnabled", "JavascriptInterface"})
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        FrameLayout root = new FrameLayout(this);
        root.setFitsSystemWindows(true);
        root.setBackgroundColor(COLOR_LIGHT_BAR);

        webView = new WebView(this);
        webView.setLayoutParams(new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT
        ));
        webView.setOverScrollMode(View.OVER_SCROLL_NEVER);
        webView.setBackgroundColor(COLOR_LIGHT_BAR);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowContentAccess(true);
        settings.setAllowFileAccess(false);
        settings.setUseWideViewPort(true);
        settings.setLoadWithOverviewMode(true);
        settings.setSupportZoom(false);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);
        settings.setMediaPlaybackRequiresUserGesture(true);

        webView.addJavascriptInterface(new AndroidBridge(), "AndroidBridge");
        webView.setWebViewClient(new LocalAssetWebViewClient());
        webView.setWebChromeClient(new AppWebChromeClient());

        root.addView(webView);
        setContentView(root);
        applySystemBarTheme(false);

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            backInvokedCallback = this::handleBackAction;
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                OnBackInvokedDispatcher.PRIORITY_DEFAULT,
                backInvokedCallback
            );
        }

        if (savedInstanceState != null) {
            webView.restoreState(savedInstanceState);
        } else {
            webView.loadUrl(START_URL);
        }

        KPlusNotificationListener.setLiveCallback(this::deliverNativeTransfer);
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (webView != null) {
            webView.evaluateJavascript(
                "window.__hankunOnAndroidResume && window.__hankunOnAndroidResume();",
                null
            );
        }
    }

    private void deliverNativeTransfer(String eventJson) {
        runOnUiThread(() -> {
            if (webView != null && eventJson != null) {
                webView.evaluateJavascript(
                    "window.__hankunOnNativeTransfer && window.__hankunOnNativeTransfer(" + JSONObject.quote(eventJson) + ");",
                    null
                );
            }
        });
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        if (webView != null) {
            webView.saveState(outState);
        }
    }

    @Override
    protected void onDestroy() {
        KPlusNotificationListener.setLiveCallback(null);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && backInvokedCallback != null) {
            getOnBackInvokedDispatcher().unregisterOnBackInvokedCallback(backInvokedCallback);
            backInvokedCallback = null;
        }
        cancelPendingFileChooser();
        if (webView != null) {
            webView.removeJavascriptInterface("AndroidBridge");
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }

    @SuppressWarnings("deprecation")
    @Override
    public void onBackPressed() {
        handleBackAction();
    }

    private void handleBackAction() {
        if (webView == null) {
            finish();
            return;
        }
        webView.evaluateJavascript(
            "(function(){return typeof window.__hankunHandleBack==='function'?window.__hankunHandleBack():false;})()",
            value -> {
                if ("true".equals(value)) {
                    return;
                }
                long now = System.currentTimeMillis();
                if (now - lastBackPressMs < 2000L) {
                    finish();
                } else {
                    lastBackPressMs = now;
                    Toast.makeText(this, "กดย้อนกลับอีกครั้งเพื่อออกจากแอป", Toast.LENGTH_SHORT).show();
                }
            }
        );
    }

    private void cancelPendingFileChooser() {
        if (filePathCallback != null) {
            filePathCallback.onReceiveValue(null);
            filePathCallback = null;
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != REQ_FILE_CHOOSER) return;

        ValueCallback<Uri[]> cb = filePathCallback;
        filePathCallback = null;
        if (cb == null) return;

        if (resultCode != RESULT_OK || data == null) {
            cb.onReceiveValue(null);
            return;
        }

        List<Uri> uris = new ArrayList<>();
        ClipData clip = data.getClipData();
        if (clip != null && clip.getItemCount() > 0) {
            for (int i = 0; i < clip.getItemCount(); i++) {
                Uri u = clip.getItemAt(i).getUri();
                if (u != null) uris.add(u);
            }
        } else if (data.getData() != null) {
            uris.add(data.getData());
        }

        cb.onReceiveValue(uris.isEmpty() ? null : uris.toArray(new Uri[0]));
    }

    @SuppressWarnings("deprecation")
    private void applySystemBarTheme(boolean isDark) {
        Window window = getWindow();
        int bgColor = isDark ? COLOR_DARK_BAR : COLOR_LIGHT_BAR;
        window.setStatusBarColor(bgColor);
        window.setNavigationBarColor(bgColor);

        View decor = window.getDecorView();
        decor.setBackgroundColor(bgColor);
        if (webView != null) {
            webView.setBackgroundColor(bgColor);
            View parent = (View) webView.getParent();
            if (parent != null) parent.setBackgroundColor(bgColor);
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            WindowInsetsController ctrl = window.getInsetsController();
            if (ctrl != null) {
                int mask = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                    | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                ctrl.setSystemBarsAppearance(isDark ? 0 : mask, mask);
            }
        } else {
            int flags = decor.getSystemUiVisibility();
            if (isDark) {
                flags &= ~View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    flags &= ~View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
                }
            } else {
                flags |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    flags |= View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
                }
            }
            decor.setSystemUiVisibility(flags);
        }
    }

    private final class LocalAssetWebViewClient extends WebViewClient {
        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            if (uri == null || !"https".equalsIgnoreCase(uri.getScheme())
                || !VIRTUAL_HOST.equalsIgnoreCase(uri.getHost())) {
                return null;
            }

            String path = uri.getPath();
            if (path == null || path.isEmpty() || "/".equals(path)) {
                path = "index.html";
            } else if (path.startsWith("/")) {
                path = path.substring(1);
            }

            if (path.contains("..") || path.contains("\\")) {
                return emptyResponse(403, "Forbidden");
            }

            try {
                InputStream stream = getAssets().open("www/" + path);
                String mime = guessMimeType(path);
                String encoding = isTextMime(mime) ? "UTF-8" : null;
                Map<String, String> headers = new HashMap<>();
                headers.put("Cache-Control", "no-cache");
                headers.put("Access-Control-Allow-Origin", VIRTUAL_ORIGIN);
                return new WebResourceResponse(mime, encoding, 200, "OK", headers, stream);
            } catch (IOException e) {
                return emptyResponse(404, "Not Found");
            }
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            if (uri == null) return false;
            if (VIRTUAL_HOST.equalsIgnoreCase(uri.getHost())) {
                return false;
            }
            String scheme = uri.getScheme();
            if ("http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme)) {
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, uri));
                } catch (ActivityNotFoundException ignored) {
                }
                return true;
            }
            return false;
        }

        private WebResourceResponse emptyResponse(int code, String reason) {
            return new WebResourceResponse(
                "text/plain", "UTF-8", code, reason, null,
                new ByteArrayInputStream(new byte[0])
            );
        }
    }

    private final class AppWebChromeClient extends WebChromeClient {
        @Override
        public boolean onShowFileChooser(WebView webView, ValueCallback<Uri[]> callback, FileChooserParams params) {
            cancelPendingFileChooser();
            filePathCallback = callback;

            String[] acceptTypes = params != null ? params.getAcceptTypes() : null;
            boolean allowMultiple = params != null && params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE;

            boolean wantsImage = false;
            boolean wantsJson = false;
            if (acceptTypes != null) {
                for (String t : acceptTypes) {
                    if (t == null) continue;
                    String lower = t.toLowerCase(Locale.ROOT);
                    if (lower.contains("image")) wantsImage = true;
                    if (lower.contains("json")) wantsJson = true;
                }
            }

            Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            if (allowMultiple) {
                intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
            }

            if (wantsImage && !wantsJson) {
                intent.setType("image/*");
            } else if (wantsJson) {
                intent.setType("*/*");
                intent.putExtra(Intent.EXTRA_MIME_TYPES, new String[] {
                    "application/json", "text/plain", "application/octet-stream"
                });
            } else {
                intent.setType("*/*");
            }

            try {
                String title = wantsImage ? "เลือกรูปสลิปการโอนเงิน" : (wantsJson ? "เลือกไฟล์สำรอง JSON" : "เลือกไฟล์");
                startActivityForResult(Intent.createChooser(intent, title), REQ_FILE_CHOOSER);
                return true;
            } catch (ActivityNotFoundException e) {
                cancelPendingFileChooser();
                Toast.makeText(MainActivity.this, "ไม่พบแอปสำหรับเลือกไฟล์ในเครื่อง", Toast.LENGTH_SHORT).show();
                return false;
            }
        }
    }

    private final class AndroidBridge {

        @JavascriptInterface
        public boolean isAndroid() {
            return true;
        }

        @JavascriptInterface
        public void setTheme(boolean isDark) {
            runOnUiThread(() -> applySystemBarTheme(isDark));
        }

        @JavascriptInterface
        public boolean copyText(String text) {
            try {
                ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                if (cm == null) return false;
                cm.setPrimaryClip(ClipData.newPlainText("HanKun", text != null ? text : ""));
                return true;
            } catch (Exception e) {
                return false;
            }
        }

        @JavascriptInterface
        public boolean shareText(String text, String title) {
            try {
                String safeText = text != null ? text : "";
                String safeTitle = (title != null && !title.isEmpty()) ? title : "แชร์ข้อความ";
                runOnUiThread(() -> {
                    Intent send = new Intent(Intent.ACTION_SEND);
                    send.setType("text/plain");
                    send.putExtra(Intent.EXTRA_TEXT, safeText);
                    try {
                        startActivity(Intent.createChooser(send, safeTitle));
                    } catch (ActivityNotFoundException ignored) {
                        Toast.makeText(MainActivity.this, "ไม่พบแอปสำหรับแชร์", Toast.LENGTH_SHORT).show();
                    }
                });
                return true;
            } catch (Exception e) {
                return false;
            }
        }

        @JavascriptInterface
        public String saveFile(String filename, String mime, String base64Data) {
            JSONObject res = new JSONObject();
            try {
                String safeName = sanitizeFilename(filename);
                String safeMime = (mime != null && !mime.trim().isEmpty())
                    ? mime.split(";")[0].trim()
                    : guessMimeType(safeName);
                byte[] bytes = decodeBase64Payload(base64Data);
                boolean isImage = safeMime.startsWith("image/");

                String location;
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    location = saveViaMediaStore(safeName, safeMime, bytes, isImage);
                } else {
                    location = saveLegacy(safeName, safeMime, bytes, isImage);
                }

                res.put("ok", true);
                res.put("filename", safeName);
                res.put("location", location);
            } catch (Exception e) {
                try {
                    res.put("ok", false);
                    res.put("error", e.getMessage() != null ? e.getMessage() : "ไม่สามารถบันทึกไฟล์ได้");
                } catch (Exception ignored) {
                }
            }
            return res.toString();
        }

        @JavascriptInterface
        public String shareFile(String filename, String mime, String base64Data, String title) {
            JSONObject res = new JSONObject();
            try {
                String safeName = sanitizeFilename(filename);
                String safeMime = (mime != null && !mime.trim().isEmpty())
                    ? mime.split(";")[0].trim()
                    : guessMimeType(safeName);
                byte[] bytes = decodeBase64Payload(base64Data);

                File shareDir = new File(getCacheDir(), ShareFileProvider.SHARE_SUBDIR);
                if (!shareDir.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    shareDir.mkdirs();
                }
                cleanupOldShareFiles(shareDir);

                File outFile = new File(shareDir, safeName);
                try (FileOutputStream fos = new FileOutputStream(outFile)) {
                    fos.write(bytes);
                    fos.flush();
                }

                Uri contentUri = new Uri.Builder()
                    .scheme("content")
                    .authority(ShareFileProvider.AUTHORITY)
                    .appendPath(ShareFileProvider.SHARE_SUBDIR)
                    .appendPath(safeName)
                    .build();

                String chooserTitle = (title != null && !title.isEmpty()) ? title : "แชร์ไฟล์";
                runOnUiThread(() -> {
                    Intent send = new Intent(Intent.ACTION_SEND);
                    send.setType(safeMime);
                    send.putExtra(Intent.EXTRA_STREAM, contentUri);
                    send.setClipData(ClipData.newRawUri(safeName, contentUri));
                    send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                    try {
                        startActivity(Intent.createChooser(send, chooserTitle));
                    } catch (ActivityNotFoundException ignored) {
                        Toast.makeText(MainActivity.this, "ไม่พบแอปสำหรับแชร์ไฟล์", Toast.LENGTH_SHORT).show();
                    }
                });

                res.put("ok", true);
            } catch (Exception e) {
                try {
                    res.put("ok", false);
                    res.put("error", e.getMessage() != null ? e.getMessage() : "ไม่สามารถแชร์ไฟล์ได้");
                } catch (Exception ignored) {
                }
            }
            return res.toString();
        }

        @JavascriptInterface
        public void printPage(String jobName) {
            String safeJob = (jobName != null && !jobName.trim().isEmpty()) ? jobName.trim() : "HanKun-Report";
            runOnUiThread(() -> {
                if (webView == null) return;
                PrintManager pm = (PrintManager) getSystemService(Context.PRINT_SERVICE);
                if (pm == null) {
                    Toast.makeText(MainActivity.this, "อุปกรณ์นี้ไม่รองรับการพิมพ์", Toast.LENGTH_SHORT).show();
                    return;
                }
                PrintDocumentAdapter adapter = webView.createPrintDocumentAdapter(safeJob);
                pm.print(safeJob, adapter, new PrintAttributes.Builder().build());
            });
        }

        @JavascriptInterface
        public boolean isNotificationAccessEnabled() {
            return KPlusNotificationListener.isNotificationAccessEnabled(MainActivity.this);
        }

        @JavascriptInterface
        public boolean openNotificationAccessSettings() {
            runOnUiThread(() -> {
                try {
                    Intent intent = new Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS);
                    startActivity(intent);
                } catch (ActivityNotFoundException e) {
                    try {
                        startActivity(new Intent(Settings.ACTION_SETTINGS));
                    } catch (ActivityNotFoundException ignored) {
                        Toast.makeText(MainActivity.this, "เปิดหน้าตั้งค่าสิทธิ์แจ้งเตือนไม่สำเร็จ", Toast.LENGTH_SHORT).show();
                    }
                }
            });
            return true;
        }

        @JavascriptInterface
        public String getPendingTransfers() {
            return KPlusNotificationListener.getPendingTransfersJson(MainActivity.this);
        }

        @JavascriptInterface
        public boolean ackTransfer(String eventId) {
            return KPlusNotificationListener.ackTransfer(MainActivity.this, eventId);
        }

        @JavascriptInterface
        public boolean clearPendingTransfers() {
            return KPlusNotificationListener.clearPendingTransfers(MainActivity.this);
        }

        @JavascriptInterface
        public boolean saveCloudConfig(String json) {
            return KPlusNotificationListener.saveCloudConfig(MainActivity.this, json);
        }

        @JavascriptInterface
        public String getCloudConfig() {
            return KPlusNotificationListener.getCloudConfig(MainActivity.this);
        }

        @JavascriptInterface
        public String getRecentNotificationLog() {
            return KPlusNotificationListener.getRecentLogJson(MainActivity.this);
        }

        @JavascriptInterface
        public String getLastCloudStatus() {
            return KPlusNotificationListener.getLastCloudStatusJson(MainActivity.this);
        }
    }

    private String saveViaMediaStore(String filename, String mime, byte[] bytes, boolean isImage) throws IOException {
        ContentResolver resolver = getContentResolver();
        ContentValues values = new ContentValues();
        values.put(MediaStore.MediaColumns.DISPLAY_NAME, filename);
        values.put(MediaStore.MediaColumns.MIME_TYPE, mime);

        Uri collection;
        String relPath;
        String friendlyLocation;
        if (isImage) {
            collection = MediaStore.Images.Media.EXTERNAL_CONTENT_URI;
            relPath = Environment.DIRECTORY_PICTURES + "/" + APP_SUBFOLDER;
            friendlyLocation = "แกลเลอรี (Pictures/" + APP_SUBFOLDER + ")";
        } else {
            collection = MediaStore.Downloads.EXTERNAL_CONTENT_URI;
            relPath = Environment.DIRECTORY_DOWNLOADS + "/" + APP_SUBFOLDER;
            friendlyLocation = "Downloads/" + APP_SUBFOLDER;
        }
        values.put(MediaStore.MediaColumns.RELATIVE_PATH, relPath);
        values.put(MediaStore.MediaColumns.IS_PENDING, 1);

        Uri itemUri = resolver.insert(collection, values);
        if (itemUri == null) {
            throw new IOException("ไม่สามารถสร้างไฟล์ใน MediaStore ได้");
        }

        try (OutputStream out = resolver.openOutputStream(itemUri)) {
            if (out == null) {
                throw new IOException("ไม่สามารถเปิดสตรีมเขียนไฟล์ได้");
            }
            out.write(bytes);
            out.flush();
        } catch (IOException e) {
            resolver.delete(itemUri, null, null);
            throw e;
        }

        ContentValues done = new ContentValues();
        done.put(MediaStore.MediaColumns.IS_PENDING, 0);
        resolver.update(itemUri, done, null, null);
        return friendlyLocation;
    }

    @SuppressWarnings("deprecation")
    private String saveLegacy(String filename, String mime, byte[] bytes, boolean isImage) throws IOException {
        boolean hasPerm = checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE)
            == PackageManager.PERMISSION_GRANTED;

        File dir;
        String friendlyLocation;
        if (hasPerm) {
            File base = Environment.getExternalStoragePublicDirectory(
                isImage ? Environment.DIRECTORY_PICTURES : Environment.DIRECTORY_DOWNLOADS
            );
            dir = new File(base, APP_SUBFOLDER);
            friendlyLocation = (isImage ? "Pictures/" : "Downloads/") + APP_SUBFOLDER;
        } else {
            runOnUiThread(() -> requestPermissions(
                new String[] { Manifest.permission.WRITE_EXTERNAL_STORAGE },
                REQ_LEGACY_STORAGE
            ));
            File base = getExternalFilesDir(
                isImage ? Environment.DIRECTORY_PICTURES : Environment.DIRECTORY_DOWNLOADS
            );
            dir = base != null ? base : getFilesDir();
            friendlyLocation = "โฟลเดอร์แอป (" + dir.getName() + ")";
        }

        if (!dir.exists()) {
            //noinspection ResultOfMethodCallIgnored
            dir.mkdirs();
        }
        File target = uniqueFile(dir, filename);
        try (FileOutputStream fos = new FileOutputStream(target)) {
            fos.write(bytes);
            fos.flush();
        }
        if (hasPerm && isImage) {
            MediaScannerConnection.scanFile(this, new String[] { target.getAbsolutePath() }, new String[] { mime }, null);
        }
        return friendlyLocation;
    }

    private static File uniqueFile(File dir, String filename) {
        File candidate = new File(dir, filename);
        if (!candidate.exists()) return candidate;
        int dot = filename.lastIndexOf('.');
        String base = dot > 0 ? filename.substring(0, dot) : filename;
        String ext = dot > 0 ? filename.substring(dot) : "";
        for (int i = 1; i < 1000; i++) {
            File next = new File(dir, base + "_" + i + ext);
            if (!next.exists()) return next;
        }
        return new File(dir, base + "_" + System.currentTimeMillis() + ext);
    }

    private static void cleanupOldShareFiles(File shareDir) {
        File[] files = shareDir.listFiles();
        if (files == null) return;
        long cutoff = System.currentTimeMillis() - 86_400_000L;
        for (File f : files) {
            if (f.isFile() && f.lastModified() < cutoff) {
                //noinspection ResultOfMethodCallIgnored
                f.delete();
            }
        }
    }

    private static byte[] decodeBase64Payload(String raw) {
        if (raw == null || raw.isEmpty()) {
            return new byte[0];
        }
        int comma = raw.indexOf(',');
        String payload = (comma >= 0 && raw.startsWith("data:")) ? raw.substring(comma + 1) : raw;
        return Base64.decode(payload, Base64.DEFAULT);
    }

    private static String sanitizeFilename(String raw) {
        String name = raw != null ? raw.trim() : "";
        name = name.replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]+", "_");
        while (name.startsWith(".")) name = name.substring(1);
        if (name.isEmpty()) name = "hankun_" + System.currentTimeMillis() + ".bin";
        if (name.length() > 120) {
            int dot = name.lastIndexOf('.');
            if (dot > 0 && name.length() - dot <= 10) {
                String ext = name.substring(dot);
                name = name.substring(0, 120 - ext.length()) + ext;
            } else {
                name = name.substring(0, 120);
            }
        }
        return name;
    }

    private static String guessMimeType(String path) {
        String lower = path.toLowerCase(Locale.ROOT);
        if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html";
        if (lower.endsWith(".css")) return "text/css";
        if (lower.endsWith(".js") || lower.endsWith(".mjs")) return "application/javascript";
        if (lower.endsWith(".json") || lower.endsWith(".webmanifest")) return "application/json";
        if (lower.endsWith(".svg")) return "image/svg+xml";
        if (lower.endsWith(".png")) return "image/png";
        if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
        if (lower.endsWith(".webp")) return "image/webp";
        if (lower.endsWith(".csv")) return "text/csv";
        if (lower.endsWith(".woff2")) return "font/woff2";
        if (lower.endsWith(".ttf")) return "font/ttf";
        return "application/octet-stream";
    }

    private static boolean isTextMime(String mime) {
        return mime.startsWith("text/")
            || "application/javascript".equals(mime)
            || "application/json".equals(mime)
            || "image/svg+xml".equals(mime);
    }
}
