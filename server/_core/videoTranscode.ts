import ffmpeg from "fluent-ffmpeg";
import ffmpegPath from "@ffmpeg-installer/ffmpeg";
import { promises as fs } from "fs";
import path from "path";
import os from "os";
import { randomUUID } from "crypto";

ffmpeg.setFfmpegPath(ffmpegPath.path);

/**
 * تحويل أي فيديو مرفوع (بغض النظر عن صيغته/ترميزه الأصلي، سواء WebM أو MP4
 * غير قياسي من MediaRecorder في المتصفح) إلى MP4/H.264 + AAC قياسي 100%
 * متوافق مع كل الأجهزة والمتصفحات، بما فيها Safari/آيفون التي تكون
 * صارمة جداً في قبول ملفات الفيديو (بعكس Chrome المتساهل أكثر).
 *
 * هذا بالضبط نفس مبدأ إعادة الترميز التي تطبّقها واتساب على الفيديوهات المُرسلة.
 */
export async function transcodeVideoToCompatibleMp4(inputBuffer: Buffer, options: { signal?: AbortSignal } = {}): Promise<Buffer> {
  const tmpDir = os.tmpdir();
  const inputPath = path.join(tmpDir, `in-${randomUUID()}`);
  const outputPath = path.join(tmpDir, `out-${randomUUID()}.mp4`);
  const cleanupFiles = async () => {
    await fs.unlink(inputPath).catch(() => {});
    await fs.unlink(outputPath).catch(() => {});
  };

  try {
    options.signal?.throwIfAborted();
    await fs.writeFile(inputPath, inputBuffer, { signal: options.signal });
    options.signal?.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const signal = options.signal;
      let settled = false;
      let command: ReturnType<typeof ffmpeg>;
      const finish = (error?: unknown) => {
        if (settled) { if (signal?.aborted) void cleanupFiles(); return; }
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        if (error) reject(error); else resolve();
      };
      const onAbort = () => {
        // If the child has started, kill it now. If it is still spawning, the
        // start listener below kills it before it can continue processing.
        try { command?.kill("SIGKILL"); } catch { /* The child may already have exited. */ }
        if (!settled) finish(signal?.reason ?? new Error("Video processing cancelled"));
      };
      command = ffmpeg(inputPath)
        .videoCodec("libx264")
        .audioCodec("aac")
        .outputOptions([
          "-profile:v baseline", // أوسع توافق ممكن (يشمل حتى الأجهزة القديمة)
          "-level 3.0",
          "-pix_fmt yuv420p", // مطلوب لضمان تشغيله على Safari/آيفون
          "-movflags +faststart", // يضع بيانات التشغيل بأول الملف (تشغيل فوري بدون انتظار التحميل الكامل)
          "-preset veryfast",
          "-crf 26", // جودة جيدة بحجم صغير نسبياً (قريب من فلسفة ضغط واتساب)
        ])
        .on("start", () => { if (signal?.aborted) onAbort(); })
        .on("end", () => finish(signal?.aborted ? signal.reason : undefined))
        .on("error", (err) => finish(signal?.aborted ? signal.reason : err));
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) {
        finish(signal.reason);
        return;
      }
      command.save(outputPath);
    });
    options.signal?.throwIfAborted();
    return await fs.readFile(outputPath, { signal: options.signal });
  } finally {
    // تنظيف الملفات المؤقتة دائماً حتى لو فشل التحويل
    await cleanupFiles();
  }
}
