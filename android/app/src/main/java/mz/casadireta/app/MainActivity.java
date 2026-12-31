package mz.casadireta.app;

import android.Manifest;
import android.content.pm.PackageManager;
import android.media.MediaRecorder;
import android.os.Bundle;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import androidx.activity.OnBackPressedCallback;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import com.getcapacitor.BridgeActivity;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;

public class MainActivity extends BridgeActivity {
    private MediaRecorder recorder;
    private File recordingFile;
    private ActivityResultLauncher<String> microphonePermission;

    @Override
    public void onCreate(Bundle state) {
        microphonePermission = registerForActivityResult(new ActivityResultContracts.RequestPermission(), granted -> {
            if (granted) startRecording();
            else callJs("__nativeAudioError", "permission");
        });
        super.onCreate(state);

        // Capacitor's own WebChromeClient is kept on purpose: it provides the photo
        // picker. Replacing it made it impossible to choose photos in the app.
        getBridge().getWebView().addJavascriptInterface(new Object() {
            @JavascriptInterface
            public void start() {
                runOnUiThread(() -> {
                    if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) startRecording();
                    else microphonePermission.launch(Manifest.permission.RECORD_AUDIO);
                });
            }

            @JavascriptInterface
            public void stop() {
                runOnUiThread(() -> stopRecording());
            }
        }, "CasaDiretaAudio");

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                WebView web = getBridge().getWebView();
                // The page closes an open sheet or goes back; at the first screen the
                // app goes to the background instead of being closed.
                web.evaluateJavascript("window.__casaBack ? window.__casaBack() : false", handled -> {
                    if (!"true".equals(handled)) moveTaskToBack(true);
                });
            }
        });
    }

    private void callJs(String callback, String argument) {
        String value = argument == null ? "" : "'" + argument + "'";
        getBridge().getWebView().evaluateJavascript("window." + callback + " && window." + callback + "(" + value + ")", null);
    }

    private void startRecording() {
        if (recorder != null) return;
        try {
            recordingFile = new File(getCacheDir(), "casadireta-" + System.currentTimeMillis() + ".m4a");
            recorder = new MediaRecorder();
            recorder.setAudioSource(MediaRecorder.AudioSource.MIC);
            recorder.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4);
            recorder.setAudioEncoder(MediaRecorder.AudioEncoder.AAC);
            recorder.setAudioEncodingBitRate(64000);
            recorder.setAudioSamplingRate(44100);
            recorder.setOutputFile(recordingFile.getAbsolutePath());
            recorder.prepare();
            recorder.start();
            callJs("__nativeAudioStarted", null);
        } catch (Exception e) {
            releaseRecorder();
            callJs("__nativeAudioError", "record_start");
        }
    }

    private void stopRecording() {
        if (recorder == null) return;
        try {
            recorder.stop();
            releaseRecorder();
            callJs("__nativeAudioDone", "data:audio/mp4;base64," + Base64.encodeToString(readFile(recordingFile), Base64.NO_WRAP));
        } catch (Exception e) {
            releaseRecorder();
            callJs("__nativeAudioError", "record_stop");
        } finally {
            if (recordingFile != null) recordingFile.delete();
        }
    }

    private void releaseRecorder() {
        if (recorder == null) return;
        try {
            recorder.release();
        } catch (Exception ignored) {}
        recorder = null;
    }

    // java.nio.file.Files needs Android 8; the app supports Android 7.
    private static byte[] readFile(File file) throws IOException {
        try (FileInputStream in = new FileInputStream(file); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[8192];
            int read;
            while ((read = in.read(buffer)) != -1) out.write(buffer, 0, read);
            return out.toByteArray();
        }
    }

    @Override
    public void onDestroy() {
        releaseRecorder();
        super.onDestroy();
    }
}
