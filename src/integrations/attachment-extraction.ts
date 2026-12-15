import { fork } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { isAbsolute, join } from 'node:path';
import { stat } from 'node:fs/promises';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { IntegrationError } from './errors.ts';

type Extraction = { text: string; truncated: boolean };
type Job = { bytes: Uint8Array; mimeType: string; cap: number; langPath?: string; language: string };
const childMarker = '--mail-butler-attachment-parser';
const timeoutMs = 60_000;
const maxExpandedBytes = 32 * 1024 * 1024;
const maxPixels = 8_000_000;
const memoryBytes = 384 * 1024 * 1024;
const typescriptArgs = import.meta.url.endsWith('.ts') ? ['--experimental-transform-types'] : [];
let activeParsers = 0;
const fail = (code: string, message: string): never => { throw new IntegrationError(422, code, message); };

function configuredLimit(key: string, fallback: number, ceiling: number): number {
  const raw = process.env[key];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 1 || value > ceiling) {
    throw new IntegrationError(503, 'attachment_config_invalid', `${key} is outside supported bounds.`);
  }
  return value;
}

/** Local only. OCR requires an absolute local directory of uncompressed LANGUAGE.traineddata files.
 * Heap, RSS watchdog, input, expanded ZIP, page/pixel, output and wall-clock limits are independent.
 * RSS watchdog is a sampling guard, not an OS sandbox or a strict allocation-time RSS ceiling.
 */
export async function extractAttachment(bytes: Buffer, mimeType: string): Promise<Extraction> {
  const maxBytes = configuredLimit('MAIL_BUTLER_ATTACHMENT_MAX_BYTES', 10 * 1024 * 1024, 32 * 1024 * 1024);
  const cap = configuredLimit('MAIL_BUTLER_ATTACHMENT_TEXT_CHARS', 24_000, 200_000);
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) fail('attachment_invalid', 'Attachment is empty or invalid.');
  if (bytes.length > maxBytes) throw new IntegrationError(413, 'attachment_too_large', 'Attachment exceeds the extraction byte limit.');
  const mime = mimeType.split(';')[0]!.trim().toLowerCase();
  if (!mime.startsWith('text/') && !['application/json', 'application/xml', 'application/pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'image/png', 'image/jpeg', 'image/webp', 'image/bmp', 'image/gif'].includes(mime)) {
    fail('attachment_unsupported', 'This attachment type is not supported for local extraction.');
  }
  const language = process.env.MAIL_BUTLER_OCR_LANGUAGES ?? 'eng';
  if (!/^[a-z]{3}(?:\+[a-z]{3}){0,3}$/.test(language)) {
    throw new IntegrationError(503, 'attachment_config_invalid', 'OCR languages must be local three-letter language codes.');
  }
  if (activeParsers >= 2) throw new IntegrationError(429, 'attachment_parser_busy', 'Local attachment extraction is busy. Retry later.');
  activeParsers++;
  try { return await new Promise<Extraction>((resolve, reject) => {
    // Do not inherit application secrets, env-file flags, inspector or loader options into parser.
    const env: NodeJS.ProcessEnv = {};
    for (const key of ['SystemRoot', 'WINDIR', 'PATH', 'HOME', 'USERPROFILE', 'TEMP', 'TMP', 'TMPDIR']) {
      if (process.env[key]) env[key] = process.env[key];
    }
    const child = fork(fileURLToPath(import.meta.url), [childMarker], {
      execArgv: ['--max-old-space-size=192', ...typescriptArgs], env, serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    let settled = false;
    const finish = (error?: IntegrationError, result?: Extraction) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      if (error) reject(error); else resolve(result!);
    };
    const startedAt = Date.now();
    let phase = 'parser_start';
    let page: number | undefined;
    const timer = setTimeout(() => {
      console.warn('[attachment.extract_timeout]', JSON.stringify({ phase, page, elapsedMs: Date.now() - startedAt }));
      finish(new IntegrationError(422, 'attachment_timeout', 'Local attachment extraction exceeded its time limit.'));
    }, timeoutMs);
    child.on('error', () => finish(new IntegrationError(503, 'attachment_parser_unavailable', 'Local attachment parser could not start.')));
    child.on('exit', () => finish(new IntegrationError(422, 'attachment_resource_limit', 'Attachment parser stopped or exceeded its resource limit.')));
    child.on('message', (message: unknown) => {
      const response = message as { progress?: string; page?: number; result?: Extraction; code?: string; message?: string };
      if (response?.progress && ['pdf_open', 'pdf_text', 'pdf_render', 'ocr_init', 'ocr_recognize'].includes(response.progress)) {
        phase = response.progress;
        page = response.page;
        return;
      }
      if (response?.result && typeof response.result.text === 'string' && response.result.text.length <= cap
        && typeof response.result.truncated === 'boolean') finish(undefined, response.result);
      else finish(new IntegrationError(422, response?.code ?? 'attachment_invalid', response?.message ?? 'Attachment could not be extracted.'));
    });
    child.send({ bytes, mimeType: mime, cap, langPath: process.env.MAIL_BUTLER_OCR_LANG_PATH, language } satisfies Job);
  }); } finally { activeParsers--; }
}

async function validateDocx(bytes: Buffer): Promise<void> {
  // Validate every actual decompressed stream before Mammoth opens this ZIP again.
  const { default: yauzl } = await import('yauzl');
  await new Promise<void>((resolve, reject) => {
    yauzl.fromBuffer(bytes, { lazyEntries: true, validateEntrySizes: true }, (error: Error | null, zip: any) => {
      if (error || !zip) return reject(new IntegrationError(422, 'attachment_invalid', 'Invalid DOCX ZIP container.'));
      let entries = 0;
      let declared = 0;
      let actual = 0;
      let document = false;
      let stopped = false;
      const abort = (code: string, message: string) => {
        if (stopped) return;
        stopped = true;
        zip.close();
        reject(new IntegrationError(422, code, message));
      };
      zip.on('error', () => abort('attachment_invalid', 'Invalid DOCX ZIP container.'));
      zip.on('end', () => {
        if (!document) abort('attachment_invalid', 'DOCX has no document body.');
        else resolve();
      });
      zip.on('entry', (entry: any) => {
        if (++entries > 512 || (declared += entry.uncompressedSize) > maxExpandedBytes) {
          return abort('attachment_resource_limit', 'DOCX exceeds expanded ZIP limits.');
        }
        if (entry.generalPurposeBitFlag & 1) return abort('attachment_encrypted', 'Encrypted attachments are not supported.');
        if (entry.fileName === 'word/document.xml') document = true;
        zip.openReadStream(entry, (streamError: Error | null, stream: any) => {
          if (streamError || !stream) return abort('attachment_invalid', 'Invalid DOCX ZIP entry.');
          stream.on('error', () => abort('attachment_invalid', 'Invalid DOCX ZIP entry.'));
          stream.on('data', (chunk: Buffer) => {
            actual += chunk.length;
            if (actual > maxExpandedBytes) {
              stream.destroy();
              abort('attachment_resource_limit', 'DOCX exceeds expanded ZIP limits.');
            }
          });
          stream.on('end', () => { if (!stopped) zip.readEntry(); });
        });
      });
      zip.readEntry();
    });
  });
}

async function parse(job: Job): Promise<Extraction> {
  // PDF resources must not turn document parsing into implicit network access.
  globalThis.fetch = async () => { throw new Error('Attachment parser network fetch disabled.'); };
  const bytes = Buffer.from(job.bytes);
  let text = '';
  let truncated = false;
  const append = (part: string) => {
    const room = job.cap - text.length;
    if (part.length > room) truncated = true;
    text += part.slice(0, room);
  };
  let ocr: Awaited<ReturnType<typeof import('tesseract.js')['createWorker']>> | undefined;
  const progress = (phase: string, page?: number) => parentPort!.postMessage({ progress: phase, page });
  const recognize = async (image: Buffer, page?: number): Promise<string> => {
    if (!ocr) {
      progress('ocr_init', page);
      const bundled = !job.langPath && job.language === 'eng'
        ? createRequire(import.meta.url)('@tesseract.js-data/eng') as { langPath: string; gzip: boolean }
        : undefined;
      const langPath = job.langPath || bundled?.langPath;
      const gzip = bundled?.gzip ?? false;
      if (!langPath || !isAbsolute(langPath)) {
        fail('attachment_ocr_unconfigured', 'OCR requires MAIL_BUTLER_OCR_LANG_PATH pointing to local language data.');
      }
      for (const language of job.language.split('+')) {
        const data = await stat(join(langPath!, `${language}.traineddata${gzip ? '.gz' : ''}`)).catch(() => undefined);
        if (!data?.isFile() || data.size > 32 * 1024 * 1024) {
          fail('attachment_ocr_unconfigured', 'OCR local language data is missing or exceeds its size limit.');
        }
      }
      const { createWorker } = await import('tesseract.js');
      // Tesseract can leave createWorker pending when language load or initialization fails.
      const startup = Promise.withResolvers<never>();
      ocr = await Promise.race([startup.promise, createWorker(job.language, 1, {
        langPath, gzip, cacheMethod: 'none', errorHandler: () => startup.reject(
          new IntegrationError(422, 'attachment_ocr_failed', 'The local OCR engine failed to initialize.')),
      })]);
    }
    progress('ocr_recognize', page);
    return (await ocr.recognize(image)).data.text;
  };
  try {
    if (job.mimeType.startsWith('text/') || ['application/json', 'application/xml'].includes(job.mimeType)) {
      let decoded: string;
      try { decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
      catch { return fail('attachment_encoding_unsupported', 'Text attachments must use UTF-8 encoding.'); }
      if (decoded.includes('\0')) fail('attachment_invalid', 'Attachment is not valid text.');
      if (job.mimeType === 'text/html') {
        const { convert } = await import('html-to-text');
        decoded = convert(decoded, { wordwrap: false, limits: { maxInputLength: 32 * 1024 * 1024 } });
      }
      append(decoded);
    } else if (job.mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
      // OLE magic commonly indicates an encrypted OOXML package.
      if (bytes.subarray(0, 8).equals(Buffer.from('d0cf11e0a1b11ae1', 'hex'))) fail('attachment_encrypted', 'Encrypted DOCX attachments are not supported.');
      await validateDocx(bytes);
      const { default: mammoth } = await import('mammoth');
      append((await mammoth.extractRawText({ buffer: bytes })).value);
    } else if (job.mimeType === 'application/pdf') {
      progress('pdf_open');
      const canvas = await import('@napi-rs/canvas');
      Object.assign(globalThis, { DOMMatrix: canvas.DOMMatrix, ImageData: canvas.ImageData, Path2D: canvas.Path2D });
      const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
      let pdf;
      const loading = pdfjs.getDocument({ data: new Uint8Array(bytes),
        useSystemFonts: true, disableFontFace: true, useWasm: false, useWorkerFetch: false, maxImageSize: maxPixels });
      try {
        pdf = await loading.promise;
      } catch (error) {
        if (error instanceof Error && error.name === 'PasswordException') fail('attachment_encrypted', 'Encrypted PDF attachments are not supported.');
        throw error;
      }
      try {
        const metadata = await pdf.getMetadata();
        if ('EncryptFilterName' in metadata.info && metadata.info.EncryptFilterName) {
          fail('attachment_encrypted', 'Encrypted PDF attachments are not supported.');
        }
        for (let n = 1; n <= Math.min(pdf.numPages, 100); n++) {
          progress('pdf_text', n);
          const page = await pdf.getPage(n);
          const content = await page.getTextContent();
          const extracted = content.items.map(item => 'str' in item ? item.str + (item.hasEOL ? '\n' : ' ') : '').join('');
          if (extracted.trim()) append(extracted + '\n');
          else {
            progress('pdf_render', n);
            const original = page.getViewport({ scale: 1 });
            const scale = Math.min(2, Math.sqrt(maxPixels / (original.width * original.height)));
            const viewport = page.getViewport({ scale });
            if (!Number.isFinite(viewport.width) || !Number.isFinite(viewport.height) || viewport.width < 1 || viewport.height < 1) {
              fail('attachment_invalid', 'PDF page dimensions are invalid.');
            }
            const surface = canvas.createCanvas(Math.floor(viewport.width), Math.floor(viewport.height));
            await page.render({ canvasContext: surface.getContext('2d') as any, viewport, canvas: surface as any }).promise;
            append(await recognize(surface.toBuffer('image/png'), n) + '\n');
          }
          page.cleanup();
          if (text.length >= job.cap) { truncated ||= n < pdf.numPages; break; }
        }
        truncated ||= pdf.numPages > 100;
      } finally { await loading.destroy(); }
    } else {
      const { loadImage } = await import('@napi-rs/canvas');
      // Decode only bytes, never a caller-controlled URL or path. SVG is deliberately unsupported.
      const image = await loadImage(bytes);
      if (image.width * image.height > maxPixels) fail('attachment_resource_limit', 'Image exceeds the OCR pixel limit.');
      append(await recognize(bytes));
      // shortcut: GIF decode uses first frame only; report possible omitted frames until animation decoding is needed.
      truncated ||= job.mimeType === 'image/gif';
    }
    return { text, truncated };
  } finally { await ocr?.terminate(); }
}

if (isMainThread && process.argv.includes(childMarker)) {
  process.once('message', (job: Job) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: job, execArgv: typescriptArgs,
      resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 } });
    // Subprocess exit also terminates OCR's nested threads and native allocations.
    const watchdog = setInterval(() => {
      if (process.memoryUsage.rss() > memoryBytes) process.exit(1);
    }, 50);
    const send = (result: unknown) => {
      clearInterval(watchdog);
      process.send?.(result, () => process.exit(0));
    };
    worker.on('message', result => {
      if (result?.progress) process.send?.(result);
      else send(result);
    });
    worker.once('error', () => send({ code: 'attachment_resource_limit', message: 'Attachment parser failed or exceeded its resource limit.' }));
    worker.once('exit', code => { if (code) process.exit(1); });
  });
} else if (!isMainThread && workerData && parentPort) {
  parse(workerData as Job).then(result => parentPort!.postMessage({ result })).catch(error => {
    parentPort!.postMessage(error instanceof IntegrationError
      ? { code: error.code, message: error.message }
      : { code: 'attachment_invalid', message: 'Attachment is malformed or could not be extracted locally.' });
  });
}
