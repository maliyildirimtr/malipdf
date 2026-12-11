/**
 * Flate compression that does not freeze the UI.
 *
 * pdf-lib compresses every new content stream with pako (JavaScript, level 6)
 * synchronously inside `save()`. On a page full of handwriting that is the
 * bulk of the export time, and the silent tablet auto-save runs exactly when
 * the user pauses between strokes: the next stroke then waited for it.
 *
 * Here the streams are compressed before `save()` with the platform's native
 * `CompressionStream('deflate')` (zlib format, what FlateDecode expects), fed
 * in small chunks so input events still get the main thread in between.
 * Without `CompressionStream` nothing changes: pdf-lib compresses as before.
 */
import { PDFDocument, PDFFlateStream, PDFName, PDFRawStream, type PDFContext } from 'pdf-lib';

const CHUNK = 64 * 1024;

/** Raw streams written uncompressed, to be compressed by `precompressStreams`. */
const deferred = new WeakSet<PDFRawStream>();

export function canDeflateAsync(): boolean {
  return typeof CompressionStream === 'function';
}

/** zlib-deflates `bytes` off the synchronous path; null when unsupported or on failure. */
export async function deflateAsync(bytes: Uint8Array): Promise<Uint8Array | null> {
  if (!canDeflateAsync()) return null;
  try {
    const stream = new CompressionStream('deflate');
    const writer = stream.writable.getWriter();
    const written = (async () => {
      for (let offset = 0; offset < bytes.length; offset += CHUNK) {
        await writer.write(bytes.slice(offset, Math.min(bytes.length, offset + CHUNK)));
        // Stream promises settle as microtasks: give input a real turn.
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
      await writer.close();
    })();
    const parts: Uint8Array[] = [];
    let length = 0;
    const reader = stream.readable.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      length += value.length;
    }
    await written;
    const out = new Uint8Array(length);
    let at = 0;
    for (const part of parts) {
      out.set(part, at);
      at += part.length;
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * Like `context.flateStream`, but the compression is left to
 * `precompressStreams` when the platform can do it asynchronously.
 */
export function deferredFlateStream(context: PDFContext, bytes: Uint8Array): PDFRawStream {
  if (!canDeflateAsync()) return context.flateStream(bytes);
  const stream = context.stream(bytes);
  deferred.add(stream);
  return stream;
}

function isEncodingFlateStream(object: unknown): object is PDFFlateStream {
  return object instanceof PDFFlateStream && (object as unknown as { encode: boolean }).encode === true;
}

/**
 * Compresses every stream that pdf-lib would otherwise deflate inside
 * `save()`. Call it right before `pdfDoc.save()`.
 */
export async function precompressStreams(pdfDoc: PDFDocument): Promise<void> {
  if (!canDeflateAsync()) return;
  const context = pdfDoc.context;
  for (const [ref, object] of context.enumerateIndirectObjects()) {
    let plain: Uint8Array | null = null;
    let source: PDFFlateStream | PDFRawStream | null = null;
    if (isEncodingFlateStream(object)) {
      source = object;
      plain = object.getUnencodedContents();
    } else if (object instanceof PDFRawStream && deferred.has(object)) {
      source = object;
      plain = object.getContents();
    }
    if (!plain || !source) continue;

    const compressed = await deflateAsync(plain);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    if (!compressed) {
      // Leave this stream to pdf-lib; a deferred one must still be compressed.
      if (object instanceof PDFRawStream) {
        deferred.delete(object);
        context.assign(ref, context.flateStream(plain));
      }
      continue;
    }
    const dict = source.dict.clone(context);
    dict.set(PDFName.of('Filter'), PDFName.of('FlateDecode'));
    dict.delete(PDFName.of('Length'));
    if (object instanceof PDFRawStream) deferred.delete(object);
    context.assign(ref, PDFRawStream.of(dict, compressed));
  }
}
