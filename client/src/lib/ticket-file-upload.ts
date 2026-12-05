export const TICKET_IMAGE_UPLOAD_TIMEOUT_MS = 120_000;
export const TICKET_VIDEO_UPLOAD_TIMEOUT_MS = 240_000;
export const TICKET_UPLOAD_CONCURRENCY = 2;

export type TicketUploadFailure = "timeout" | "network" | "cancelled" | "invalid_response"
  | "unauthorized" | "forbidden" | "too_large" | "unsupported" | "heic" | "empty" | "busy" | "unavailable" | "failed";

export class TicketFileUploadError extends Error {
  constructor(public readonly reason: TicketUploadFailure) {
    super(reason);
    this.name = "TicketFileUploadError";
  }
}

const UPLOAD_TEXT = {
  ar: {
    queued: "بانتظار الرفع", processing: "جارٍ معالجة الملف وحفظه…",
    timeout: "استغرق رفع الملف وقتًا أطول من المسموح. أعد محاولة رفع هذا الملف.",
    network: "تعذر الاتصال بخدمة الملفات. تحقق من اتصالك وأعد محاولة رفع الملف.",
    cancelled: "تم إلغاء رفع الملف.", invalid_response: "تعذر التأكد من حفظ الملف. أعد محاولة رفع هذا الملف.",
    unauthorized: "يرجى تسجيل الدخول ثم إعادة رفع الملف.", forbidden: "ليس لديك صلاحية رفع هذا الملف.",
    too_large: "حجم الملف أكبر من الحد المسموح.", unsupported: "نوع الملف غير مدعوم. اختر ملفًا من الأنواع المسموحة.",
    heic: "صيغة HEIC غير مدعومة. اختر صورة بصيغة JPG أو PNG.", empty: "الملف فارغ. اختر ملفًا آخر.",
    busy: "خدمة الملفات مشغولة حاليًا. أعد محاولة رفع الملف بعد قليل.",
    unavailable: "تعذر حفظ الملف حاليًا. أعد محاولة رفع الملف بعد قليل.",
    failed: "تعذر رفع الملف. أعد محاولة رفع هذا الملف بعد قليل.",
  },
  en: {
    queued: "Waiting to upload", processing: "Processing and saving the file…",
    timeout: "The file upload took too long. Retry uploading this file.",
    network: "Unable to connect to the file service. Check your connection and retry this file.",
    cancelled: "File upload cancelled.", invalid_response: "Unable to confirm that the file was saved. Retry this file.",
    unauthorized: "Sign in, then upload the file again.", forbidden: "You do not have permission to upload this file.",
    too_large: "The file exceeds the permitted size.", unsupported: "This file type is not supported. Choose a permitted file type.",
    heic: "HEIC is not supported. Choose a JPG or PNG image.", empty: "The file is empty. Choose another file.",
    busy: "The file service is busy. Retry uploading this file shortly.",
    unavailable: "The file could not be saved right now. Retry this file shortly.",
    failed: "The file could not be uploaded. Retry this file shortly.",
  },
  ur: {
    queued: "اپ لوڈ کے انتظار میں", processing: "فائل پر کارروائی ہو رہی ہے اور اسے محفوظ کیا جا رہا ہے…",
    timeout: "فائل اپ لوڈ میں مقررہ وقت سے زیادہ لگا۔ اس فائل کو دوبارہ اپ لوڈ کریں۔",
    network: "فائل سروس سے رابطہ نہیں ہو سکا۔ اپنا رابطہ چیک کریں اور اس فائل کو دوبارہ اپ لوڈ کریں۔",
    cancelled: "فائل اپ لوڈ منسوخ کر دیا گیا۔", invalid_response: "فائل محفوظ ہونے کی تصدیق نہیں ہو سکی۔ اس فائل کو دوبارہ اپ لوڈ کریں۔",
    unauthorized: "سائن ان کریں، پھر فائل دوبارہ اپ لوڈ کریں۔", forbidden: "آپ کو یہ فائل اپ لوڈ کرنے کی اجازت نہیں ہے۔",
    too_large: "فائل کا حجم اجازت سے زیادہ ہے۔", unsupported: "یہ فائل کی قسم معاون نہیں ہے۔ اجازت یافتہ قسم منتخب کریں۔",
    heic: "HEIC معاون نہیں ہے۔ JPG یا PNG تصویر منتخب کریں۔", empty: "فائل خالی ہے۔ دوسری فائل منتخب کریں۔",
    busy: "فائل سروس مصروف ہے۔ کچھ دیر بعد اس فائل کو دوبارہ اپ لوڈ کریں۔",
    unavailable: "فائل ابھی محفوظ نہیں ہو سکی۔ کچھ دیر بعد دوبارہ اپ لوڈ کریں۔",
    failed: "فائل اپ لوڈ نہیں ہو سکی۔ کچھ دیر بعد اس فائل کو دوبارہ اپ لوڈ کریں۔",
  },
} as const;

export function ticketUploadText(language: string) {
  return UPLOAD_TEXT[language === "en" || language === "ur" ? language : "ar"];
}

export function ticketUploadErrorText(error: unknown, language: string): string {
  const reason = error instanceof TicketFileUploadError ? error.reason : "failed";
  return ticketUploadText(language)[reason];
}

export type TicketUploadedFile = { url: string; fileKey?: string };

function responseFailure(status: number, responseText: string): TicketFileUploadError {
  let body: any;
  try { body = JSON.parse(responseText); } catch { /* A gateway may return HTML. */ }
  // Only recognized public error reasons are shown. Never expose arbitrary server text.
  const code = typeof body?.code === "string" ? body.code : "";
  const message = typeof body?.error === "string" ? body.error : "";
  if (code === "STORAGE_TIMEOUT" || status === 408 || status === 504) return new TicketFileUploadError("timeout");
  if (code === "STORAGE_BUSY" || status === 429) return new TicketFileUploadError("busy");
  if (code === "STORAGE_UNAVAILABLE" || status === 502 || status === 503) return new TicketFileUploadError("unavailable");
  if (code === "STORAGE_ABORTED") return new TicketFileUploadError("network");
  if (status === 401) return new TicketFileUploadError("unauthorized");
  if (status === 403) return new TicketFileUploadError("forbidden");
  if (status === 413) return new TicketFileUploadError("too_large");
  if (status === 415) return new TicketFileUploadError(/heic|heif/i.test(message) ? "heic" : "unsupported");
  if (status === 400 && /0 بايت|الملف.*فارغ/.test(message)) return new TicketFileUploadError("empty");
  return new TicketFileUploadError("failed");
}

/** One file transfer only. A retry never creates or resubmits a ticket. */
export function uploadTicketFile(file: File, options: {
  signal?: AbortSignal;
  onProgress?: (progress: number) => void;
  createXhr?: () => XMLHttpRequest;
} = {}): Promise<TicketUploadedFile> {
  if (options.signal?.aborted) return Promise.reject(new TicketFileUploadError("cancelled"));
  const timeoutMs = file.type.startsWith("video/") ? TICKET_VIDEO_UPLOAD_TIMEOUT_MS : TICKET_IMAGE_UPLOAD_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const xhr = (options.createXhr ?? (() => new XMLHttpRequest()))();
    let settled = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      clearTimeout(deadline);
      options.signal?.removeEventListener("abort", cancel);
      xhr.onload = xhr.onerror = xhr.ontimeout = xhr.onabort = null;
      xhr.upload.onprogress = xhr.upload.onload = null;
    };
    const fail = (error: TicketFileUploadError, abort = false) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
      if (abort) { try { xhr.abort(); } catch { /* Already closed. */ } }
    };
    const cancel = () => fail(new TicketFileUploadError("cancelled"), true);
    xhr.onload = () => {
      if (settled) return;
      if (xhr.status < 200 || xhr.status >= 300) return fail(responseFailure(xhr.status, xhr.responseText));
      try {
        const data = JSON.parse(xhr.responseText);
        if (typeof data?.url !== "string" || !data.url.trim()) return fail(new TicketFileUploadError("invalid_response"));
        settled = true;
        cleanup();
        resolve({ url: data.url, ...(typeof data.fileKey === "string" && data.fileKey ? { fileKey: data.fileKey } : {}) });
      } catch { fail(new TicketFileUploadError("invalid_response")); }
    };
    xhr.onerror = () => fail(new TicketFileUploadError("network"));
    xhr.ontimeout = () => fail(new TicketFileUploadError("timeout"), true);
    xhr.onabort = () => fail(new TicketFileUploadError("cancelled"));
    xhr.upload.onprogress = event => {
      if (!settled && event.lengthComputable && event.total > 0) {
        options.onProgress?.(event.loaded >= event.total ? 90 : Math.min(89, Math.floor(event.loaded / event.total * 90)));
      }
    };
    xhr.upload.onload = () => { if (!settled) options.onProgress?.(90); };
    options.signal?.addEventListener("abort", cancel, { once: true });
    try {
      xhr.open("POST", "/api/upload");
      xhr.timeout = timeoutMs;
      // The explicit deadline also bounds a connection whose native timeout event never arrives.
      deadline = setTimeout(() => fail(new TicketFileUploadError("timeout"), true), timeoutMs);
      const body = new FormData();
      body.append("file", file);
      xhr.send(body);
    } catch { fail(new TicketFileUploadError("network"), true); }
  });
}

type UploadCallbacks = {
  onStart: () => void;
  onProgress: (progress: number) => void;
  onSuccess: (result: TicketUploadedFile) => void;
  onError: (error: TicketFileUploadError) => void;
};
type UploadJob = { id: string; file: File; callbacks: UploadCallbacks; controller: AbortController; cancelled: boolean };

/** Per-form queue: two active transfers, no automatic retries, no callbacks after removal/unmount. */
export class TicketFileUploadQueue {
  private pending: UploadJob[] = [];
  private active = new Map<string, UploadJob>();
  private disposed = false;

  constructor(private readonly createXhr?: () => XMLHttpRequest) {}

  has(id: string): boolean { return this.active.has(id) || this.pending.some(job => job.id === id); }

  enqueue(id: string, file: File, callbacks: UploadCallbacks): boolean {
    if (this.disposed || this.has(id)) return false;
    this.pending.push({ id, file, callbacks, controller: new AbortController(), cancelled: false });
    this.pump();
    return true;
  }

  cancel(id: string): void {
    this.pending = this.pending.filter(job => job.id !== id);
    const job = this.active.get(id);
    if (job) { job.cancelled = true; job.controller.abort(); }
  }

  dispose(): void {
    this.disposed = true;
    this.pending = [];
    for (const job of Array.from(this.active.values())) { job.cancelled = true; job.controller.abort(); }
  }

  private pump(): void {
    while (!this.disposed && this.active.size < TICKET_UPLOAD_CONCURRENCY && this.pending.length) {
      const job = this.pending.shift()!;
      this.active.set(job.id, job);
      job.callbacks.onStart();
      void this.run(job);
    }
  }

  private async run(job: UploadJob): Promise<void> {
    try {
      const result = await uploadTicketFile(job.file, {
        signal: job.controller.signal, createXhr: this.createXhr,
        onProgress: progress => { if (!this.disposed && !job.cancelled) job.callbacks.onProgress(progress); },
      });
      if (!this.disposed && !job.cancelled) job.callbacks.onSuccess(result);
    } catch (error) {
      if (!this.disposed && !job.cancelled) job.callbacks.onError(error instanceof TicketFileUploadError ? error : new TicketFileUploadError("failed"));
    } finally {
      this.active.delete(job.id);
      this.pump();
    }
  }
}
