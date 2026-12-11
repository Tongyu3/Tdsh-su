package com.dshmobile.probe;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.ImageFormat;
import android.graphics.Matrix;
import android.graphics.Paint;
import android.graphics.RectF;
import android.graphics.SurfaceTexture;
import android.graphics.drawable.GradientDrawable;
import android.hardware.camera2.CameraCaptureSession;
import android.hardware.camera2.CameraCharacteristics;
import android.hardware.camera2.CameraDevice;
import android.hardware.camera2.CameraManager;
import android.hardware.camera2.CaptureRequest;
import android.hardware.camera2.params.StreamConfigurationMap;
import android.media.Image;
import android.media.ImageReader;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.SystemClock;
import android.util.Log;
import android.util.Size;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.HapticFeedbackConstants;
import android.view.Surface;
import android.view.TextureView;
import android.view.View;
import android.view.ViewGroup;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import com.google.zxing.BarcodeFormat;
import com.google.zxing.BinaryBitmap;
import com.google.zxing.DecodeHintType;
import com.google.zxing.LuminanceSource;
import com.google.zxing.MultiFormatReader;
import com.google.zxing.PlanarYUVLuminanceSource;
import com.google.zxing.RGBLuminanceSource;
import com.google.zxing.Result;
import com.google.zxing.common.GlobalHistogramBinarizer;
import com.google.zxing.common.HybridBinarizer;

import java.io.InputStream;
import java.nio.ByteBuffer;
import java.util.Arrays;
import java.util.Collections;
import java.util.EnumMap;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Tdsh—su 专属：dsh-anywhere 远程遥控原生二维码扫描页。
 *
 * <p>纯 Android Camera2（API 21+）+ ZXing Core（纯 Java，无 Play Services 依赖），
 * 支持：
 * <ul>
 *   <li>实时摄像头扫码（自动对焦 + 手电筒开关 + 居中裁剪无拉伸预览）；</li>
 *   <li>相册选图识别（方便直接扫另一台设备发来的二维码截图）；</li>
 *   <li>扫码结果通过 {@code setResult(RESULT_OK, Intent.putExtra("qr", text))} 返回给 MainActivity。</li>
 * </ul>
 */
public class QrScanActivity extends Activity {
    private static final String TAG = "DSH_QR";
    private static final int REQ_CAMERA_PERM = 2001;
    private static final int REQ_PICK_IMAGE = 2002;

    private TextureView textureView;
    private TextView torchBtn;
    private TextView hintText;
    private ViewfinderOverlay overlay;

    private HandlerThread cameraThread;
    private Handler cameraHandler;
    private CameraDevice cameraDevice;
    private CameraCaptureSession captureSession;
    private CaptureRequest.Builder previewBuilder;
    private ImageReader imageReader;
    private String cameraId;
    private Size previewSize = new Size(1280, 720);
    private boolean hasFlash = false;
    private boolean torchOn = false;

    private final AtomicBoolean decoded = new AtomicBoolean(false);
    private volatile long lastDecodeAt = 0L;
    private MultiFormatReader qrReader;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        initReader();
        buildUi();
        if (hasCameraPermission()) {
            startBackgroundThread();
        } else if (Build.VERSION.SDK_INT >= 23) {
            requestPermissions(new String[]{Manifest.permission.CAMERA}, REQ_CAMERA_PERM);
        }
    }

    private void initReader() {
        qrReader = new MultiFormatReader();
        Map<DecodeHintType, Object> hints = new EnumMap<>(DecodeHintType.class);
        hints.put(DecodeHintType.POSSIBLE_FORMATS, Collections.singletonList(BarcodeFormat.QR_CODE));
        hints.put(DecodeHintType.CHARACTER_SET, "UTF-8");
        hints.put(DecodeHintType.TRY_HARDER, Boolean.TRUE);
        qrReader.setHints(hints);
    }

    private int dp(int v) {
        return Math.round(TypedValue.applyDimension(
                TypedValue.COMPLEX_UNIT_DIP, v, getResources().getDisplayMetrics()));
    }

    private int statusBarTopPad() {
        try {
            int id = getResources().getIdentifier("status_bar_height", "dimen", "android");
            if (id > 0) return getResources().getDimensionPixelSize(id);
        } catch (Throwable ignore) { }
        return dp(28);
    }

    private void buildUi() {
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);

        textureView = new TextureView(this);
        textureView.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        textureView.setSurfaceTextureListener(surfaceListener);
        root.addView(textureView);

        overlay = new ViewfinderOverlay(this);
        overlay.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        root.addView(overlay);

        // 顶部栏：返回 | 标题 | 手电筒 | 相册
        LinearLayout topBar = new LinearLayout(this);
        topBar.setOrientation(LinearLayout.HORIZONTAL);
        topBar.setGravity(Gravity.CENTER_VERTICAL);
        topBar.setPadding(dp(12), statusBarTopPad() + dp(10), dp(12), dp(10));
        topBar.setBackgroundColor(0x66000000);
        FrameLayout.LayoutParams topLp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.TOP);
        root.addView(topBar, topLp);

        TextView backBtn = makePillButton("← 返回", 0x991F2937);
        backBtn.setOnClickListener(v -> {
            setResult(RESULT_CANCELED);
            finish();
        });
        topBar.addView(backBtn);

        TextView title = new TextView(this);
        title.setText("扫码绑定远程设备");
        title.setTextColor(Color.WHITE);
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16);
        title.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams titleLp = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        title.setLayoutParams(titleLp);
        topBar.addView(title);

        torchBtn = makePillButton("手电", 0x991F2937);
        torchBtn.setOnClickListener(v -> toggleTorch());
        LinearLayout.LayoutParams btnGap = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        btnGap.rightMargin = dp(8);
        torchBtn.setLayoutParams(btnGap);
        topBar.addView(torchBtn);

        TextView albumBtn = makePillButton("相册", 0xCC2563EB);
        albumBtn.setOnClickListener(v -> openGalleryPicker());
        topBar.addView(albumBtn);

        // 底部提示条
        LinearLayout bottomBox = new LinearLayout(this);
        bottomBox.setOrientation(LinearLayout.VERTICAL);
        bottomBox.setGravity(Gravity.CENTER_HORIZONTAL);
        bottomBox.setPadding(dp(20), dp(12), dp(20), dp(36));
        FrameLayout.LayoutParams botLp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM);
        root.addView(bottomBox, botLp);

        hintText = new TextView(this);
        hintText.setText("对准电脑或另一台设备「设置 → 远程遥控」里的二维码");
        hintText.setTextColor(0xFFE5E7EB);
        hintText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        hintText.setGravity(Gravity.CENTER);
        bottomBox.addView(hintText);

        TextView subHint = new TextView(this);
        subHint.setText("也可点右上角「相册」直接识别二维码截图");
        subHint.setTextColor(0xFF9CA3AF);
        subHint.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        subHint.setGravity(Gravity.CENTER);
        subHint.setPadding(0, dp(6), 0, 0);
        bottomBox.addView(subHint);

        setContentView(root);
    }

    private TextView makePillButton(String text, int bgColor) {
        TextView tv = new TextView(this);
        tv.setText(text);
        tv.setTextColor(Color.WHITE);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        tv.setPadding(dp(12), dp(7), dp(12), dp(7));
        GradientDrawable gd = new GradientDrawable();
        gd.setColor(bgColor);
        gd.setCornerRadius(dp(16));
        tv.setBackground(gd);
        return tv;
    }

    private boolean hasCameraPermission() {
        return Build.VERSION.SDK_INT < 23
                || checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED;
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_CAMERA_PERM) {
            if (grantResults != null && grantResults.length > 0
                    && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
                startBackgroundThread();
                if (textureView.isAvailable()) {
                    openCamera(textureView.getWidth(), textureView.getHeight());
                }
            } else {
                hintText.setText("未授予相机权限：请点右上角「相册」识别二维码截图");
                Toast.makeText(this, "未授予相机权限，可使用右上角「相册」扫码", Toast.LENGTH_LONG).show();
            }
        }
    }

    private void openGalleryPicker() {
        try {
            Intent pick = new Intent(Intent.ACTION_GET_CONTENT);
            pick.setType("image/*");
            pick.addCategory(Intent.CATEGORY_OPENABLE);
            startActivityForResult(Intent.createChooser(pick, "选择二维码图片"), REQ_PICK_IMAGE);
        } catch (Throwable t) {
            Toast.makeText(this, "无法打开相册：" + t.getMessage(), Toast.LENGTH_SHORT).show();
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_PICK_IMAGE && resultCode == RESULT_OK && data != null && data.getData() != null) {
            final Uri uri = data.getData();
            new Thread(() -> decodeFromUri(uri), "qr-gallery").start();
        }
    }

    private void decodeFromUri(Uri uri) {
        try {
            BitmapFactory.Options bounds = new BitmapFactory.Options();
            bounds.inJustDecodeBounds = true;
            try (InputStream in = getContentResolver().openInputStream(uri)) {
                if (in == null) throw new IllegalStateException("无法读取图片");
                BitmapFactory.decodeStream(in, null, bounds);
            }
            int sample = 1;
            int maxDim = Math.max(bounds.outWidth, bounds.outHeight);
            while (maxDim / sample > 1600) sample *= 2;

            BitmapFactory.Options opts = new BitmapFactory.Options();
            opts.inSampleSize = sample;
            opts.inPreferredConfig = Bitmap.Config.ARGB_8888;
            Bitmap bmp;
            try (InputStream in = getContentResolver().openInputStream(uri)) {
                bmp = BitmapFactory.decodeStream(in, null, opts);
            }
            if (bmp == null) throw new IllegalStateException("图片解码失败");
            int w = bmp.getWidth(), h = bmp.getHeight();
            int[] pixels = new int[w * h];
            bmp.getPixels(pixels, 0, w, 0, 0, w, h);
            bmp.recycle();

            LuminanceSource src = new RGBLuminanceSource(w, h, pixels);
            String text = tryDecodeSource(src);
            if (text != null) {
                finishWithQr(text);
            } else {
                runOnUiThread(() -> Toast.makeText(this, "图片中未识别到二维码，请换一张清晰截图", Toast.LENGTH_LONG).show());
            }
        } catch (Throwable t) {
            Log.w(TAG, "相册识别失败", t);
            runOnUiThread(() -> Toast.makeText(this, "识别失败：" + t.getMessage(), Toast.LENGTH_SHORT).show());
        }
    }

    private String tryDecodeSource(LuminanceSource src) {
        try {
            Result r = qrReader.decodeWithState(new BinaryBitmap(new HybridBinarizer(src)));
            if (r != null && r.getText() != null && !r.getText().isEmpty()) return r.getText();
        } catch (Throwable ignore) {
        } finally {
            qrReader.reset();
        }
        try {
            Result r = qrReader.decodeWithState(new BinaryBitmap(new GlobalHistogramBinarizer(src)));
            if (r != null && r.getText() != null && !r.getText().isEmpty()) return r.getText();
        } catch (Throwable ignore) {
        } finally {
            qrReader.reset();
        }
        try {
            Result r = qrReader.decodeWithState(new BinaryBitmap(new HybridBinarizer(src.invert())));
            if (r != null && r.getText() != null && !r.getText().isEmpty()) return r.getText();
        } catch (Throwable ignore) {
        } finally {
            qrReader.reset();
        }
        return null;
    }

    private void finishWithQr(final String text) {
        if (!decoded.compareAndSet(false, true)) return;
        runOnUiThread(() -> {
            try {
                if (overlay != null) overlay.performHapticFeedback(HapticFeedbackConstants.VIRTUAL_KEY);
            } catch (Throwable ignore) { }
            Intent out = new Intent();
            out.putExtra("qr", text);
            setResult(RESULT_OK, out);
            finish();
        });
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (hasCameraPermission()) {
            startBackgroundThread();
            if (textureView.isAvailable()) {
                openCamera(textureView.getWidth(), textureView.getHeight());
            } else {
                textureView.setSurfaceTextureListener(surfaceListener);
            }
        }
    }

    @Override
    protected void onPause() {
        closeCamera();
        stopBackgroundThread();
        super.onPause();
    }

    private void startBackgroundThread() {
        if (cameraThread != null) return;
        cameraThread = new HandlerThread("dsh-qr-cam");
        cameraThread.start();
        cameraHandler = new Handler(cameraThread.getLooper());
    }

    private void stopBackgroundThread() {
        if (cameraThread == null) return;
        try {
            cameraThread.quitSafely();
            cameraThread.join(500L);
        } catch (Throwable ignore) { }
        cameraThread = null;
        cameraHandler = null;
    }

    private final TextureView.SurfaceTextureListener surfaceListener = new TextureView.SurfaceTextureListener() {
        @Override
        public void onSurfaceTextureAvailable(SurfaceTexture surface, int width, int height) {
            if (hasCameraPermission()) openCamera(width, height);
        }

        @Override
        public void onSurfaceTextureSizeChanged(SurfaceTexture surface, int width, int height) {
            configureTransform(width, height);
        }

        @Override
        public boolean onSurfaceTextureDestroyed(SurfaceTexture surface) {
            return true;
        }

        @Override
        public void onSurfaceTextureUpdated(SurfaceTexture surface) { }
    };

    private void openCamera(int viewW, int viewH) {
        if (cameraDevice != null || !hasCameraPermission()) return;
        try {
            CameraManager cm = (CameraManager) getSystemService(Context.CAMERA_SERVICE);
            if (cm == null) return;
            cameraId = null;
            for (String id : cm.getCameraIdList()) {
                CameraCharacteristics cc = cm.getCameraCharacteristics(id);
                Integer facing = cc.get(CameraCharacteristics.LENS_FACING);
                if (facing != null && facing == CameraCharacteristics.LENS_FACING_BACK) {
                    cameraId = id;
                    Boolean flash = cc.get(CameraCharacteristics.FLASH_INFO_AVAILABLE);
                    hasFlash = Boolean.TRUE.equals(flash);
                    StreamConfigurationMap map = cc.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP);
                    if (map != null) {
                        previewSize = chooseOptimalSize(map.getOutputSizes(ImageFormat.YUV_420_888));
                    }
                    break;
                }
            }
            if (cameraId == null) {
                String[] ids = cm.getCameraIdList();
                if (ids.length > 0) cameraId = ids[0];
            }
            if (cameraId == null) {
                runOnUiThread(() -> hintText.setText("未找到可用摄像头，请用右上角「相册」识别二维码"));
                return;
            }
            runOnUiThread(() -> {
                if (torchBtn != null) torchBtn.setVisibility(hasFlash ? View.VISIBLE : View.GONE);
                configureTransform(viewW, viewH);
            });
            cm.openCamera(cameraId, stateCallback, cameraHandler);
        } catch (SecurityException se) {
            Log.w(TAG, "无相机权限", se);
        } catch (Throwable t) {
            Log.w(TAG, "打开相机失败", t);
            runOnUiThread(() -> hintText.setText("打开相机失败，请用右上角「相册」识别二维码"));
        }
    }

    private Size chooseOptimalSize(Size[] sizes) {
        if (sizes == null || sizes.length == 0) return new Size(1280, 720);
        Size best = sizes[0];
        int bestScore = Integer.MAX_VALUE;
        for (Size s : sizes) {
            int w = s.getWidth(), h = s.getHeight();
            if (w < 640 || h < 480 || w > 1920 || h > 1080) continue;
            // 目标接近 1280x720，兼顾清晰度与实时解码速度
            int score = Math.abs(w - 1280) + Math.abs(h - 720);
            if (score < bestScore) {
                bestScore = score;
                best = s;
            }
        }
        return best;
    }

    private void configureTransform(int viewW, int viewH) {
        if (textureView == null || viewW <= 0 || viewH <= 0 || previewSize == null) return;
        // 竖屏下后置传感器宽/高互换
        float bufW = previewSize.getHeight();
        float bufH = previewSize.getWidth();
        float scaleX = viewW / bufW;
        float scaleY = viewH / bufH;
        float scale = Math.max(scaleX, scaleY);
        Matrix m = new Matrix();
        m.setScale((bufW * scale) / viewW, (bufH * scale) / viewH, viewW / 2f, viewH / 2f);
        textureView.setTransform(m);
    }

    private final CameraDevice.StateCallback stateCallback = new CameraDevice.StateCallback() {
        @Override
        public void onOpened(CameraDevice camera) {
            cameraDevice = camera;
            createPreviewSession();
        }

        @Override
        public void onDisconnected(CameraDevice camera) {
            camera.close();
            cameraDevice = null;
        }

        @Override
        public void onError(CameraDevice camera, int error) {
            camera.close();
            cameraDevice = null;
            runOnUiThread(() -> hintText.setText("相机异常(" + error + ")，可用右上角「相册」扫码"));
        }
    };

    private void createPreviewSession() {
        try {
            SurfaceTexture st = textureView.getSurfaceTexture();
            if (st == null || cameraDevice == null) return;
            st.setDefaultBufferSize(previewSize.getWidth(), previewSize.getHeight());
            Surface previewSurface = new Surface(st);

            imageReader = ImageReader.newInstance(
                    previewSize.getWidth(), previewSize.getHeight(), ImageFormat.YUV_420_888, 2);
            imageReader.setOnImageAvailableListener(onImageListener, cameraHandler);
            Surface readerSurface = imageReader.getSurface();

            previewBuilder = cameraDevice.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW);
            previewBuilder.addTarget(previewSurface);
            previewBuilder.addTarget(readerSurface);
            previewBuilder.set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE);
            previewBuilder.set(CaptureRequest.CONTROL_AE_MODE, CaptureRequest.CONTROL_AE_MODE_ON);

            //noinspection deprecation
            cameraDevice.createCaptureSession(
                    Arrays.asList(previewSurface, readerSurface),
                    new CameraCaptureSession.StateCallback() {
                        @Override
                        public void onConfigured(CameraCaptureSession session) {
                            if (cameraDevice == null) return;
                            captureSession = session;
                            try {
                                session.setRepeatingRequest(previewBuilder.build(), null, cameraHandler);
                            } catch (Throwable t) {
                                Log.w(TAG, "启动预览失败", t);
                            }
                        }

                        @Override
                        public void onConfigureFailed(CameraCaptureSession session) {
                            runOnUiThread(() -> hintText.setText("相机预览配置失败，请用右上角「相册」扫码"));
                        }
                    },
                    cameraHandler);
        } catch (Throwable t) {
            Log.w(TAG, "创建预览会话失败", t);
        }
    }

    private final ImageReader.OnImageAvailableListener onImageListener = reader -> {
        Image img = null;
        try {
            img = reader.acquireLatestImage();
            if (img == null || decoded.get()) return;
            long now = SystemClock.uptimeMillis();
            if (now - lastDecodeAt < 180L) return;
            lastDecodeAt = now;

            int w = img.getWidth();
            int h = img.getHeight();
            Image.Plane yPlane = img.getPlanes()[0];
            ByteBuffer yBuf = yPlane.getBuffer();
            int rowStride = yPlane.getRowStride();
            byte[] yData = new byte[w * h];
            if (rowStride == w) {
                yBuf.get(yData);
            } else {
                byte[] row = new byte[rowStride];
                for (int r = 0; r < h; r++) {
                    int remaining = yBuf.remaining();
                    if (remaining <= 0) break;
                    int toRead = Math.min(rowStride, remaining);
                    yBuf.get(row, 0, toRead);
                    System.arraycopy(row, 0, yData, r * w, Math.min(w, toRead));
                }
            }
            // 先扫中央 75% 区域（速度快），失败时再扫全帧
            int cropW = (int) (w * 0.78f);
            int cropH = (int) (h * 0.78f);
            int left = (w - cropW) / 2;
            int top = (h - cropH) / 2;
            PlanarYUVLuminanceSource centerSrc = new PlanarYUVLuminanceSource(
                    yData, w, h, left, top, cropW, cropH, false);
            String text = tryDecodeSource(centerSrc);
            if (text == null) {
                PlanarYUVLuminanceSource fullSrc = new PlanarYUVLuminanceSource(
                        yData, w, h, 0, 0, w, h, false);
                text = tryDecodeSource(fullSrc);
            }
            if (text != null) {
                finishWithQr(text);
            }
        } catch (Throwable ignore) {
        } finally {
            if (img != null) {
                try { img.close(); } catch (Throwable ignore) { }
            }
        }
    };

    private void toggleTorch() {
        if (!hasFlash || captureSession == null || previewBuilder == null) return;
        torchOn = !torchOn;
        try {
            previewBuilder.set(CaptureRequest.FLASH_MODE,
                    torchOn ? CaptureRequest.FLASH_MODE_TORCH : CaptureRequest.FLASH_MODE_OFF);
            captureSession.setRepeatingRequest(previewBuilder.build(), null, cameraHandler);
            if (torchBtn != null) torchBtn.setText(torchOn ? "关灯" : "手电");
        } catch (Throwable t) {
            Log.w(TAG, "切换手电筒失败", t);
        }
    }

    private void closeCamera() {
        try { if (captureSession != null) { captureSession.close(); captureSession = null; } } catch (Throwable ignore) { }
        try { if (cameraDevice != null) { cameraDevice.close(); cameraDevice = null; } } catch (Throwable ignore) { }
        try { if (imageReader != null) { imageReader.close(); imageReader = null; } } catch (Throwable ignore) { }
    }

    /** 居中扫码框 + 半透明遮罩 + 扫描激光动画。 */
    private static final class ViewfinderOverlay extends View {
        private final Paint maskPaint = new Paint();
        private final Paint cornerPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint borderPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint laserPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private float laserProgress = 0f;
        private long lastTick = 0L;

        ViewfinderOverlay(Context ctx) {
            super(ctx);
            float d = ctx.getResources().getDisplayMetrics().density;
            maskPaint.setColor(0x99000000);
            borderPaint.setColor(0x55FFFFFF);
            borderPaint.setStyle(Paint.Style.STROKE);
            borderPaint.setStrokeWidth(1.2f * d);
            cornerPaint.setColor(0xFF38BDF8);
            cornerPaint.setStyle(Paint.Style.STROKE);
            cornerPaint.setStrokeWidth(4f * d);
            cornerPaint.setStrokeCap(Paint.Cap.ROUND);
            laserPaint.setColor(0xCC38BDF8);
            laserPaint.setStrokeWidth(2.4f * d);
        }

        @Override
        protected void onDraw(Canvas canvas) {
            super.onDraw(canvas);
            int w = getWidth(), h = getHeight();
            if (w <= 0 || h <= 0) return;
            float box = Math.min(w, h) * 0.68f;
            float left = (w - box) / 2f;
            float top = (h - box) / 2f - h * 0.04f;
            float right = left + box;
            float bottom = top + box;

            // 四周半透明遮罩
            canvas.drawRect(0, 0, w, top, maskPaint);
            canvas.drawRect(0, bottom, w, h, maskPaint);
            canvas.drawRect(0, top, left, bottom, maskPaint);
            canvas.drawRect(right, top, w, bottom, maskPaint);

            // 细框线
            canvas.drawRect(new RectF(left, top, right, bottom), borderPaint);

            // 四角高亮折线
            float cLen = box * 0.11f;
            canvas.drawLine(left, top, left + cLen, top, cornerPaint);
            canvas.drawLine(left, top, left, top + cLen, cornerPaint);
            canvas.drawLine(right - cLen, top, right, top, cornerPaint);
            canvas.drawLine(right, top, right, top + cLen, cornerPaint);
            canvas.drawLine(left, bottom - cLen, left, bottom, cornerPaint);
            canvas.drawLine(left, bottom, left + cLen, bottom, cornerPaint);
            canvas.drawLine(right - cLen, bottom, right, bottom, cornerPaint);
            canvas.drawLine(right, bottom - cLen, right, bottom, cornerPaint);

            // 扫描激光线
            long now = SystemClock.uptimeMillis();
            if (lastTick == 0L) lastTick = now;
            float dt = Math.min(60L, now - lastTick) / 1800f;
            lastTick = now;
            laserProgress = (laserProgress + dt) % 1f;
            float ly = top + box * (0.06f + 0.88f * laserProgress);
            canvas.drawLine(left + cLen * 0.4f, ly, right - cLen * 0.4f, ly, laserPaint);
            postInvalidateDelayed(30L);
        }
    }
}
