import { fork } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { isAbsolute, join } from 'node:path';
import { stat } from 'node:fs/promises';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { IntegrationError } from './errors.ts';

type Extraction = { text: string; truncated: boolean };
type Job = { bytes: Uint8Array; mimeType: string; langPath?: string; language: string };
const childMarker = '--mail-butler-attachment-parser';
const typescriptArgs = import.meta.url.endsWith('.ts') ? ['--experimental-transform-types'] : [];
const fail = (code: string, message: string): never => { throw new IntegrationError(422, code, message); };

/** Local extraction runs in a subprocess so request cancellation also stops OCR. */
export async function extractAttachment(bytes: Buffer, mimeType: string, signal?: AbortSignal): Promise<Extraction> {
  signal?.throwIfAborted();
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) fail('attachment_invalid', 'Attachment is empty or invalid.');
  const mime = mimeType.split(';')[0]!.trim().toLowerCase();
  if (!mime.startsWith('text/') && !['application/json', 'application/xml', 'application/pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'image/png', 'image/jpeg', 'image/webp', 'image/bmp', 'image/gif'].includes(mime)) {
    fail('attachment_unsupported', 'This attachment type is not supported for local extraction.');
  }
  const language = process.env.MAIL_BUTLER_OCR_LANGUAGES ?? 'eng';
  if (!/^[a-z]{3}(?:\+[a-z]{3})*$/.test(language)) {
    throw new IntegrationError(503, 'attachment_config_invalid', 'OCR languages must be local three-letter language codes.');
  }
  return new Promise<Extraction>((resolve, reject) => {
    // Do not inherit application secrets, env-file flags, inspector or loader options into parser.
    const env: NodeJS.ProcessEnv = {};
    for (const key of ['SystemRoot', 'WINDIR', 'PATH', 'HOME', 'USERPROFILE', 'TEMP', 'TMP', 'TMPDIR']) {
      if (process.env[key]) env[key] = process.env[key];
    }
    const child = fork(fileURLToPath(import.meta.url), [childMarker], {
      execArgv: typescriptArgs, env, serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    let settled = false;
    const finish = (error?: unknown, result?: Extraction) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', abort);
      child.kill();
      if (result) resolve(result); else reject(error);
    };
    const abort = () => finish(signal?.reason);
    child.on('error', () => finish(new IntegrationError(503, 'attachment_parser_unavailable', 'Local attachment parser could not start.')));
    child.on('exit', () => finish(new IntegrationError(422, 'attachment_extraction_failed', 'Attachment parser stopped before returning a result.')));
    child.on('message', (message: unknown) => {
      const response = message as { result?: Extraction; code?: string; message?: string };
      if (response?.result && typeof response.result.text === 'string'
        && typeof response.result.truncated === 'boolean') finish(undefined, response.result);
      else finish(new IntegrationError(422, response?.code ?? 'attachment_invalid', response?.message ?? 'Attachment could not be extracted.'));
    });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) return abort();
    child.send({ bytes, mimeType: mime, langPath: process.env.MAIL_BUTLER_OCR_LANG_PATH, language } satisfies Job);
  });
}

async function validateDocx(bytes: Buffer): Promise<void> {
  // Validate every actual decompressed stream before Mammoth opens this ZIP again.
  const { default: yauzl } = await import('yauzl');
  await new Promise<void>((resolve, reject) => {
    yauzl.fromBuffer(bytes, { lazyEntries: true, validateEntrySizes: true }, (error: Error | null, zip: any) => {
      if (error || !zip) return reject(new IntegrationError(422, 'attachment_invalid', 'Invalid DOCX ZIP container.'));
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
        if (entry.generalPurposeBitFlag & 1) return abort('attachment_encrypted', 'Encrypted attachments are not supported.');
        if (entry.fileName === 'word/document.xml') document = true;
        zip.openReadStream(entry, (streamError: Error | null, stream: any) => {
          if (streamError || !stream) return abort('attachment_invalid', 'Invalid DOCX ZIP entry.');
          stream.on('error', () => abort('attachment_invalid', 'Invalid DOCX ZIP entry.'));
          stream.on('end', () => { if (!stopped) zip.readEntry(); });
          stream.resume();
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

  let ocr: Awaited<ReturnType<typeof import('tesseract.js')['createWorker']>> | undefined;
  const recognize = async (image: Buffer): Promise<string> => {
    if (!ocr) {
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
        if (!data?.isFile()) {
          fail('attachment_ocr_unconfigured', 'OCR local language data is missing.');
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
        decoded = convert(decoded, { wordwrap: false, limits: { maxInputLength: Infinity } });
      }
      text = decoded;
    } else if (job.mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
      // OLE magic commonly indicates an encrypted OOXML package.
      if (bytes.subarray(0, 8).equals(Buffer.from('d0cf11e0a1b11ae1', 'hex'))) fail('attachment_encrypted', 'Encrypted DOCX attachments are not supported.');
      await validateDocx(bytes);
      const { default: mammoth } = await import('mammoth');
      text = (await mammoth.extractRawText({ buffer: bytes })).value;
    } else if (job.mimeType === 'application/pdf') {
      const canvas = await import('@napi-rs/canvas');
      Object.assign(globalThis, { DOMMatrix: canvas.DOMMatrix, ImageData: canvas.ImageData, Path2D: canvas.Path2D });
      const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
      let pdf;
      const loading = pdfjs.getDocument({ data: new Uint8Array(bytes),
        useSystemFonts: true, disableFontFace: true, useWasm: false, useWorkerFetch: false, maxImageSize: -1 });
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
        for (let n = 1; n <= pdf.numPages; n++) {
          const page = await pdf.getPage(n);
          const content = await page.getTextContent();
          const extracted = content.items.map(item => 'str' in item ? item.str + (item.hasEOL ? '\n' : ' ') : '').join('');
          if (extracted.trim()) text += extracted + '\n';
          else {
            const viewport = page.getViewport({ scale: 2 });
            if (!Number.isFinite(viewport.width) || !Number.isFinite(viewport.height) || viewport.width < 1 || viewport.height < 1) {
              fail('attachment_invalid', 'PDF page dimensions are invalid.');
            }
            const surface = canvas.createCanvas(Math.floor(viewport.width), Math.floor(viewport.height));
            await page.render({ canvasContext: surface.getContext('2d') as any, viewport, canvas: surface as any }).promise;
            text += (await recognize(surface.toBuffer('image/png'))) + '\n';
          }
          page.cleanup();
        }
      } finally { await loading.destroy(); }
    } else {
      text = await recognize(bytes);
      // shortcut: GIF decode uses first frame only; report possible omitted frames until animation decoding is needed.
      truncated ||= job.mimeType === 'image/gif';
    }
    return { text, truncated };
  } finally { await ocr?.terminate(); }
}

if (isMainThread && process.argv.includes(childMarker)) {
  process.once('message', (job: Job) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: job, execArgv: typescriptArgs });
    // Subprocess exit also terminates OCR's nested threads and native allocations.
    const send = (result: unknown) => {
      process.send?.(result, () => process.exit(0));
    };
    worker.once('message', send);
    worker.once('error', () => send({ code: 'attachment_extraction_failed', message: 'Attachment parser failed.' }));
    worker.once('exit', code => { if (code) process.exit(1); });
  });
} else if (!isMainThread && workerData && parentPort) {
  parse(workerData as Job).then(result => parentPort!.postMessage({ result })).catch(error => {
    parentPort!.postMessage(error instanceof IntegrationError
      ? { code: error.code, message: error.message }
      : { code: 'attachment_invalid', message: 'Attachment is malformed or could not be extracted locally.' });
  });
}
