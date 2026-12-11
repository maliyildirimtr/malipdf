import { beforeEach, describe, expect, it, vi } from 'vitest';

const systemClip = vi.hoisted(() => ({ current: null as null | { kind: 'text'; text: string } }));
vi.mock('../../platform/systemClipboard', () => ({
  readSystemClipboard: vi.fn(async () => systemClip.current),
  writeSystemClipboardImage: vi.fn(async () => false),
  writeSystemClipboardText: vi.fn(async () => false),
  imageSize: vi.fn(async () => null),
}));

import { buildPastedTextAnnotation, copySelection, pasteAtPoint, resetAnnotationClipboard } from '../clipboardCommands';
import { useDocumentStore } from '../../store/documentStore';
import { useAnnotationStore } from '../../store/annotationStore';
import { useHistoryStore } from '../../store/historyStore';
import { useSelectionStore } from '../../store/selectionStore';
import { documentSessionStore } from '../../store/documentSessionStore';
import type { Annotation, DocumentState, TextAnnotation } from '../../types/annotations';

const cropBox = { xMin: 0, yMin: 0, xMax: 600, yMax: 800, width: 600, height: 800 };
const identity = { docId: 'd', instanceId: 1 };

function openDoc(): void {
  const doc: DocumentState = {
    id: 'd', instanceId: 1, title: 'd.pdf', filePath: null, currentStateId: 's0', savedStateId: 's0',
    saveStatus: 'idle', lastSaveError: null, sourceData: new Uint8Array(), sourceRevision: 1,
    activePageIndex: 0, pageCount: 2, zoom: 1, zoomMode: 'custom', scrollTop: 0, scrollLeft: 0, pageRotations: {},
  };
  useDocumentStore.getState().openDocument(doc);
  useAnnotationStore.getState().initDocument('d');
  useHistoryStore.getState().initDocument('d');
  documentSessionStore.getState().createSession(identity, 2, 0, 1);
  documentSessionStore.getState().setActiveIdentity(identity, 0, 1);
}

const page = () => useAnnotationStore.getState().getPageAnnotations('d', 0);

describe('paste from other apps', () => {
  beforeEach(() => {
    systemClip.current = null;
    resetAnnotationClipboard();
    useDocumentStore.setState({ documents: new Map(), tabOrder: [], activeDocId: null });
    useAnnotationStore.setState({ docAnnotations: new Map() });
    useHistoryStore.setState({ histories: new Map() });
    useSelectionStore.setState({ docSelections: new Map() });
    openDoc();
  });

  it('builds a text box that stays on the page', () => {
    const ann = buildPastedTextAnnotation(0, { x: 590, y: 790 }, cropBox, 'Hello\r\nworld   \n')!;
    expect(ann.content).toBe('Hello\nworld');
    expect(ann.bounds.x + ann.bounds.width).toBeLessThanOrEqual(600);
    expect(ann.bounds.y).toBeGreaterThanOrEqual(0);
    expect(buildPastedTextAnnotation(0, { x: 0, y: 0 }, cropBox, '   \n')).toBeNull();
  });

  it('pastes text copied on the Mac as a selected text box, undoable', async () => {
    systemClip.current = { kind: 'text', text: 'Copied on the Mac' };
    expect(await pasteAtPoint(identity, 0, { x: 100, y: 500 }, cropBox)).toBe(true);
    const anns = page();
    expect(anns).toHaveLength(1);
    expect((anns[0] as TextAnnotation).content).toBe('Copied on the Mac');
    expect(useSelectionStore.getState().getSelection(identity)?.selectedIds).toEqual([anns[0].id]);
    expect(useHistoryStore.getState().histories.get('d')?.undoStack.length).toBe(1);
  });

  it('pastes the copied annotations when the system clipboard holds our own marker', async () => {
    const shape: Annotation = {
      id: 'r', type: 'shape', shapeKind: 'rectangle', pageIndex: 0, color: '#000', opacity: 1, locked: false,
      createdAt: 0, updatedAt: 0, startPoint: { x: 10, y: 10 }, endPoint: { x: 50, y: 50 }, strokeWidth: 2, fillColor: 'transparent',
    };
    useAnnotationStore.getState().addAnnotation('d', shape);
    useSelectionStore.getState().setSelection(identity, 0, ['r']);
    const marker = copySelection();
    expect(marker).toBeTruthy();
    systemClip.current = { kind: 'text', text: marker! };
    expect(await pasteAtPoint(identity, 0, { x: 300, y: 300 }, cropBox)).toBe(true);
    const anns = page();
    expect(anns).toHaveLength(2);
    expect(anns.every((a) => a.type === 'shape')).toBe(true);
  });

  it('says so when there is nothing to paste', async () => {
    expect(await pasteAtPoint(identity, 0, { x: 300, y: 300 }, cropBox)).toBe(false);
    expect(page()).toHaveLength(0);
  });
});
