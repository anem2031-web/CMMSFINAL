// Storage helpers using iDrive e2 (S3-compatible)
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  CopyObjectCommand,
  DeleteObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { Agent as HttpsAgent } from "node:https";
import { Agent as HttpAgent } from "node:http";
import type { Readable } from "node:stream";
import {
  createTransferScope, storageTransferConfig, storageReadPool, storageWritePool,
  storageTransferLog,
} from "./storage-transfer";

const S3_ENDPOINT   = process.env.S3_ENDPOINT   || "https://s3.eu-central-1.idrivee2.com";
const S3_REGION     = process.env.S3_REGION      || "eu-central-1";
const S3_ACCESS_KEY = process.env.S3_ACCESS_KEY  || "";
const S3_SECRET_KEY = process.env.S3_SECRET_KEY  || "";
const S3_BUCKET     = process.env.S3_BUCKET      || "cmms-uploads";

const clientOptions = {
  endpoint: S3_ENDPOINT,
  region: S3_REGION,
  credentials: {
    accessKeyId: S3_ACCESS_KEY,
    secretAccessKey: S3_SECRET_KEY,
  },
  forcePathStyle: true,
  // The SDK owns transient retries. The operation AbortSignal bounds all attempts.
  maxAttempts: 2,
  retryMode: "standard" as const,
};
function storageClient(maxSockets: number) {
  return new S3Client({
    ...clientOptions,
    requestHandler: {
      connectionTimeout: storageTransferConfig.connectionTimeoutMs,
      requestTimeout: storageTransferConfig.videoUploadTimeoutMs,
      throwOnRequestTimeout: true,
      httpsAgent: new HttpsAgent({ keepAlive: true, maxSockets, maxFreeSockets: maxSockets }),
      httpAgent: new HttpAgent({ keepAlive: true, maxSockets, maxFreeSockets: maxSockets }),
    },
  });
}
const s3 = storageClient(storageTransferConfig.writeConcurrency);
const readS3 = storageClient(storageTransferConfig.readConcurrency);

/**
 * فحص صحّة التخزين عند إقلاع السيرفر.
 *
 * سبب وجوده (2026-08-13): توقّف رفع الملفات في النظام بالكامل لأن `S3_ACCESS_KEY`
 * في `.env` كان يحوي حرفًا خاطئًا واحدًا عند نسخه من لوحة iDrive (`j` بدل `i`).
 * لم يكن هناك أي مؤشر عند الإقلاع، فظهر العطل فقط كفشل رفع عند المستخدم النهائي،
 * واستغرق تشخيصه ساعتين. هذا الفحص يكشف نفس الحالة خلال ثانيتين من `npm run dev`.
 *
 * ⚠️ لا يوقف السيرفر إطلاقًا — التخزين ليس شرطًا لتشغيل بقية النظام (البلاغات،
 * أوامر العمل، المخزون تعمل بلا رفع ملفات). يطبع تحذيرًا واضحًا ويكمل.
 */
export async function checkStorageHealth(): Promise<boolean> {
  const missing: string[] = [];
  if (!S3_ACCESS_KEY) missing.push("S3_ACCESS_KEY");
  if (!S3_SECRET_KEY) missing.push("S3_SECRET_KEY");
  if (missing.length > 0) {
    console.error(`[Storage] ❌ متغيرات مفقودة في .env: ${missing.join("، ")}`);
    console.error("[Storage] ⚠️  رفع الملفات وعرض الصور لن يعملا حتى تُضاف هذه القيم ويُعاد تشغيل السيرفر.");
    return false;
  }

  try {
    // HeadBucket أخف عملية ممكنة: تتحقق من المفتاح والسر والمنطقة ووجود المستودع
    // والصلاحية عليه دفعة واحدة، بلا نقل أي بيانات.
    await s3.send(new HeadBucketCommand({ Bucket: S3_BUCKET }));
    console.log(`[Storage] ✅ متصل بالمستودع "${S3_BUCKET}" على ${S3_ENDPOINT}`);
    return true;
  } catch (error: any) {
    const name = error?.name || error?.Code || "UnknownError";
    const status = error?.$metadata?.httpStatusCode;
    console.error(`[Storage] ❌ فشل الاتصال بالتخزين: ${name}${status ? ` (HTTP ${status})` : ""}`);

    // ترجمة أشيع الأخطاء إلى سبب وإجراء محدد بدل رسالة SDK المبهمة
    if (name === "InvalidAccessKeyId") {
      console.error(`[Storage]    السبب: مفتاح الوصول غير موجود في سجلات المزوّد.`);
      console.error(`[Storage]    المفتاح المُستخدَم: ${S3_ACCESS_KEY.slice(0, 4)}…${S3_ACCESS_KEY.slice(-4)} (${S3_ACCESS_KEY.length} حرفًا)`);
      console.error(`[Storage]    الإجراء: قارنه حرفًا بحرف بلوحة iDrive e2 — انسخه بزر النسخ ولا تكتبه يدويًا`);
      console.error(`[Storage]              (الأحرف 0/O و 1/l/I و i/j متشابهة بصريًا وسببت هذا العطل سابقًا)،`);
      console.error(`[Storage]              وتأكد أن المفتاح لم تنتهِ صلاحيته أو يُحذف.`);
    } else if (name === "SignatureDoesNotMatch") {
      console.error(`[Storage]    السبب: المفتاح صحيح لكن S3_SECRET_KEY خاطئ أو ناقص.`);
      console.error(`[Storage]    الإجراء: السر لا يُعرض بعد الإنشاء — أنشئ مفتاحًا جديدًا وانسخه بـ Copy All.`);
    } else if (name === "NoSuchBucket" || name === "NotFound") {
      console.error(`[Storage]    السبب: المستودع "${S3_BUCKET}" غير موجود في المنطقة "${S3_REGION}".`);
      console.error(`[Storage]    الإجراء: تحقق من S3_BUCKET و S3_ENDPOINT — كل منطقة لها endpoint منفصل.`);
    } else if (name === "AccessDenied" || status === 403) {
      console.error(`[Storage]    السبب: المفتاح صالح لكن بلا صلاحية على هذا المستودع.`);
      console.error(`[Storage]    الإجراء: راجع Assign buckets وصلاحية Read/Write للمفتاح في لوحة المزوّد.`);
    } else {
      console.error(`[Storage]    التفاصيل: ${error?.message || "بلا تفاصيل"}`);
    }
    console.error(`[Storage] ⚠️  رفع الملفات وعرض الصور لن يعملا حتى يُصلَح هذا. بقية النظام تعمل طبيعيًا.`);
    return false;
  }
}

function normalizeKey(relKey: string): string {
  return relKey.replace(/^\/+/, "");
}

export async function storagePut(
  relKey: string,
  data: Buffer | Uint8Array | string,
  contentType = "application/octet-stream",
  options: { signal?: AbortSignal; timeoutMs?: number } = {}
): Promise<{ key: string; url: string }> {
  const key = normalizeKey(relKey);
  const body = typeof data === "string" ? Buffer.from(data) : data;

  const scope = createTransferScope(options.timeoutMs ?? storageTransferConfig.uploadTimeoutMs, options.signal);
  const started = Date.now();
  let lease: Awaited<ReturnType<typeof storageWritePool.acquire>> | undefined;
  let outcome = "success";
  try {
    lease = await storageWritePool.acquire(scope.signal);
    scope.signal.throwIfAborted();
    await s3.send(
    new PutObjectCommand({
      Bucket: S3_BUCKET,
      Key: key,
      Body: body as Buffer,
      ContentType: contentType,
      ACL: "private",
    }), { abortSignal: scope.signal }
    );
    scope.signal.throwIfAborted();
  } catch (error: any) {
    const failure = scope.signal.aborted ? scope.signal.reason : error;
    outcome = failure?.code ?? failure?.name ?? "failure";
    throw failure;
  } finally {
    lease?.release();
    scope.dispose();
    storageTransferLog("write", started, lease?.waitMs ?? Date.now() - started, outcome, storageWritePool);
  }

  const url = `/api/media?key=${encodeURIComponent(key)}`;
  return { key, url };
}

export async function storageGet(relKey: string): Promise<{ key: string; url: string }> {
  const key = normalizeKey(relKey);
  try {
    const signedUrl = await getSignedUrl(
      s3,
      new GetObjectCommand({ Bucket: S3_BUCKET, Key: key }),
      { expiresIn: 3600 }
    );
    return { key, url: signedUrl };
  } catch {
    return { key, url: `/api/media?key=${encodeURIComponent(key)}` };
  }
}

export async function storageGetStream(relKey: string, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<{ stream: NodeJS.ReadableStream; contentType: string }> {
  const key = normalizeKey(relKey);
  const scope = createTransferScope(options.timeoutMs ?? storageTransferConfig.readTimeoutMs, options.signal);
  const started = Date.now();
  let lease: Awaited<ReturnType<typeof storageReadPool.acquire>> | undefined;
  let body: Readable | undefined;
  let finished = false;
  const finish = (error?: any) => {
    if (finished) return;
    finished = true;
    scope.signal.removeEventListener("abort", onAbort);
    scope.dispose();
    lease?.release();
    const failure = scope.signal.aborted ? scope.signal.reason : error;
    storageTransferLog("read", started, lease?.waitMs ?? Date.now() - started,
      failure ? failure.code ?? failure.name ?? "failure" : "success", storageReadPool);
  };
  const onAbort = () => body?.destroy(scope.signal.reason instanceof Error ? scope.signal.reason : new Error("Storage read cancelled"));
  try {
    lease = await storageReadPool.acquire(scope.signal);
    scope.signal.throwIfAborted();
    const response = await readS3.send(new GetObjectCommand({ Bucket: S3_BUCKET, Key: key }), { abortSignal: scope.signal });
    body = response.Body as Readable | undefined;
    if (!body || typeof body.destroy !== "function") throw new Error("Storage response has no readable body");
    // A GetObject promise resolves at HEADERS, not at the end of its body. Keep
    // the lease and deadline alive until the body ends or is destroyed.
    body.once("end", () => finish());
    body.once("close", () => finish());
    body.once("error", (error) => { body?.destroy(); finish(error); });
    scope.signal.addEventListener("abort", onAbort, { once: true });
    if (scope.signal.aborted) onAbort();
    scope.signal.throwIfAborted();
    if (body.readableEnded || body.destroyed) finish();
    return { stream: body, contentType: response.ContentType || "application/octet-stream" };
  } catch (error) {
    body?.destroy();
    finish(error);
    throw scope.signal.aborted ? scope.signal.reason : error;
  }
}

/**
 * Rename (copy → delete) a file in S3-compatible storage.
 * Used to rename asset photos to match their RFID tag.
 * Returns the new key and authenticated proxy URL.
 */
export async function storageRename(
  oldRelKey: string,
  newRelKey: string
): Promise<{ key: string; url: string }> {
  const oldKey = normalizeKey(oldRelKey);
  const newKey = normalizeKey(newRelKey);
  if (oldKey === newKey) return { key: newKey, url: `/api/media?key=${encodeURIComponent(newKey)}` };
  // Do not let a rename overwrite a different document's existing object.
  try {
    await s3.send(new HeadObjectCommand({ Bucket: S3_BUCKET, Key: newKey }));
    throw new Error("مفتاح الملف الجديد مستخدم بالفعل");
  } catch (error: any) {
    if (error?.$metadata?.httpStatusCode !== 404 && !["NotFound", "NoSuchKey"].includes(error?.name)) throw error;
  }

  // 1. Copy to new key
  await s3.send(
    new CopyObjectCommand({
      Bucket: S3_BUCKET,
      CopySource: `${S3_BUCKET}/${oldKey}`,
      Key: newKey,
      ACL: "private",
    })
  );

  // 2. Delete old key
  await s3.send(
    new DeleteObjectCommand({
      Bucket: S3_BUCKET,
      Key: oldKey,
    })
  );

  const url = `/api/media?key=${encodeURIComponent(newKey)}`;
  return { key: newKey, url };
}

/**
 * Delete a file from S3-compatible storage.
 */
export async function storageDelete(relKey: string): Promise<void> {
  const key = normalizeKey(relKey);
  await s3.send(
    new DeleteObjectCommand({
      Bucket: S3_BUCKET,
      Key: key,
    })
  );
}

/**
 * Presigned URL للرفع المباشر من المتصفح إلى S3
 * صالح 5 دقائق فقط، مقيّد بنوع الملف
 */
export async function storagePresignedPut(
  relKey: string,
  contentType: string,
  expiresIn = 300
): Promise<{ uploadUrl: string; key: string; proxyUrl: string }> {
  const key = normalizeKey(relKey);
  const uploadUrl = await getSignedUrl(
    s3,
    new PutObjectCommand({
      Bucket: S3_BUCKET,
      Key: key,
      ContentType: contentType,
      ACL: "private",
    }),
    { expiresIn }
  );
  const proxyUrl = `/api/media?key=${encodeURIComponent(key)}`;
  return { uploadUrl, key, proxyUrl };
}

/**
 * Presigned URL للقراءة المباشرة من S3
 * صالح ساعة واحدة
 */
export async function storagePresignedGet(
  relKey: string,
  expiresIn = 3600
): Promise<string> {
  const key = normalizeKey(relKey);
  return getSignedUrl(
    s3,
    new GetObjectCommand({ Bucket: S3_BUCKET, Key: key }),
    { expiresIn }
  );
}
