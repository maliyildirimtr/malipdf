import { describe, expect, it } from 'vitest';
import { PDFDocument, PDFFlateStream, PDFName, PDFRawStream, rgb } from 'pdf-lib';
import { deferredFlateStream, deflateAsync, precompressStreams } from '../asyncDeflate';

async function inflate(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes.slice()]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

describe('asyncDeflate', () => {
  it('produces zlib data that FlateDecode readers inflate', async () => {
    const plain = new TextEncoder().encode('MaliPDF '.repeat(40_000));
    const out = await deflateAsync(plain);
    expect(out).not.toBeNull();
    expect(out!.length).toBeLessThan(plain.length / 10);
    expect(await inflate(out!)).toEqual(plain);
  });

  it('compresses new content streams and deferred streams before save', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([200, 200]);
    for (let i = 0; i < 200; i++) page.drawLine({ start: { x: i, y: 0 }, end: { x: 0, y: i }, color: rgb(0, 0, 0) });
    const json = new TextEncoder().encode(JSON.stringify({ a: 'x'.repeat(5000) }));
    const dataRef = doc.context.register(deferredFlateStream(doc.context, json));

    await precompressStreams(doc);

    for (const [, object] of doc.context.enumerateIndirectObjects()) {
      if (object instanceof PDFFlateStream) {
        expect((object as unknown as { encode: boolean }).encode).toBe(false);
      }
    }
    const data = doc.context.lookup(dataRef);
    expect(data).toBeInstanceOf(PDFRawStream);
    expect((data as PDFRawStream).dict.get(PDFName.of('Filter'))).toBe(PDFName.of('FlateDecode'));
    expect(await inflate((data as PDFRawStream).getContents())).toEqual(json);

    const reopened = await PDFDocument.load(await doc.save());
    expect(reopened.getPageCount()).toBe(1);
  });
});
