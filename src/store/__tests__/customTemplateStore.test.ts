import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PDFDocument } from 'pdf-lib';

// Mock cover thumbnail rendering so unit tests run cleanly in Node/jsdom without pdf.js workers.
vi.mock('../../platform/ipadLibrary', async () => {
  const actual = await vi.importActual<typeof import('../../platform/ipadLibrary')>('../../platform/ipadLibrary');
  return {
    ...actual,
    renderPdfCoverThumbnail: vi.fn(async () => ({ dataUrl: 'data:image/jpeg;base64,MOCK', pageCount: 1 })),
  };
});

import {
  generateNotebookFromCustomTemplate,
  useCustomTemplateStore,
} from '../customTemplateStore';

async function createSampleTwoPagePdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.addPage([960, 540]); // Page 0: 16:9 landscape lecture grid sheet
  doc.addPage([595, 842]); // Page 1: A4 portrait
  return doc.save();
}

async function createSampleCoverPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.addPage([960, 540]);
  return doc.save();
}

describe('customTemplateStore', () => {
  beforeEach(async () => {
    const existing = useCustomTemplateStore.getState().templates;
    for (const tpl of existing) {
      await useCustomTemplateStore.getState().removeTemplate(tpl.id);
    }
    useCustomTemplateStore.setState({ templates: [], defaultTemplateId: null });
  });

  it('imports a single vector page with exact dimensions and auto-sets default template', async () => {
    const sampleBytes = await createSampleTwoPagePdf();

    const tpl = await useCustomTemplateStore
      .getState()
      .addTemplateFromPdfBytes(sampleBytes, '01_Ek_Cozum_Sayfasi_Standart_Kareli.pdf');

    expect(tpl.name).toBe('01_Ek_Cozum_Sayfasi_Standart_Kareli');
    expect(tpl.widthPt).toBe(960);
    expect(tpl.heightPt).toBe(540);
    expect(tpl.thumbnail).toBe('data:image/jpeg;base64,MOCK');
    expect(useCustomTemplateStore.getState().defaultTemplateId).toBe(tpl.id);
    expect(useCustomTemplateStore.getState().getDefaultTemplate()?.id).toBe(tpl.id);

    const savedBytes = await useCustomTemplateStore.getState().readTemplateBytes(tpl.id);
    expect(savedBytes).not.toBeNull();
    const loaded = await PDFDocument.load(savedBytes!);
    expect(loaded.getPageCount()).toBe(1);
    expect(loaded.getPage(0).getSize()).toEqual({ width: 960, height: 540 });
  });

  it('supports extracting a specific pageIndex and pinning default templates', async () => {
    const sampleBytes = await createSampleTwoPagePdf();

    const first = await useCustomTemplateStore
      .getState()
      .addTemplateFromPdfBytes(sampleBytes, 'LandscapeGrid.pdf', { pageIndex: 0 });
    const second = await useCustomTemplateStore
      .getState()
      .addTemplateFromPdfBytes(sampleBytes, 'PortraitA4.pdf', { pageIndex: 1, makeDefault: false });

    expect(second.widthPt).toBe(595);
    expect(second.heightPt).toBe(842);
    // First remains default when makeDefault is false
    expect(useCustomTemplateStore.getState().defaultTemplateId).toBe(first.id);

    useCustomTemplateStore.getState().setDefaultTemplateId(second.id);
    expect(useCustomTemplateStore.getState().getDefaultTemplate()?.id).toBe(second.id);

    useCustomTemplateStore.getState().renameTemplate(second.id, 'A4 Sınav Kağıdı');
    expect(useCustomTemplateStore.getState().getDefaultTemplate()?.name).toBe('A4 Sınav Kağıdı');

    // Removing the default falls back to the remaining template
    await useCustomTemplateStore.getState().removeTemplate(second.id);
    expect(useCustomTemplateStore.getState().defaultTemplateId).toBe(first.id);
    expect(await useCustomTemplateStore.getState().readTemplateBytes(second.id)).toBeNull();
  });

  it('generates multi-page notebooks preserving exact template dimensions (with and without cover)', async () => {
    const sampleBytes = await createSampleTwoPagePdf();
    const tpl = await useCustomTemplateStore
      .getState()
      .addTemplateFromPdfBytes(sampleBytes, 'KareliCozum.pdf');

    const notebookBytes = await generateNotebookFromCustomTemplate(tpl.id, 4);
    const notebookDoc = await PDFDocument.load(notebookBytes);
    expect(notebookDoc.getPageCount()).toBe(4);
    for (let i = 0; i < 4; i++) {
      expect(notebookDoc.getPage(i).getSize()).toEqual({ width: 960, height: 540 });
    }

    const coverBytes = await createSampleCoverPdf();
    const withCoverBytes = await generateNotebookFromCustomTemplate(tpl.id, 3, coverBytes);
    const withCoverDoc = await PDFDocument.load(withCoverBytes);
    expect(withCoverDoc.getPageCount()).toBe(4);
  });
});
