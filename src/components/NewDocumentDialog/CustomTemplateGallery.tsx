import React, { useRef, useState } from 'react';
import { FilePlus2, FileText, Plus, Star, X } from 'lucide-react';
import { useCustomTemplateStore, type CustomPageTemplate } from '../../store/customTemplateStore';
import { useUIStore } from '../../store/uiStore';
import { notifyUser } from '../../utils/notify';
import styles from './NewDocumentDialog.module.css';

interface CustomTemplateGalleryProps {
  selectedId: string | null;
  onSelect: (template: CustomPageTemplate) => void;
  /** When true, also offers a one-tap "Save Current Page" button (used inside NotePageDialog). */
  allowSaveCurrentPage?: boolean;
}

export function CustomTemplateGallery({
  selectedId,
  onSelect,
  allowSaveCurrentPage = false,
}: CustomTemplateGalleryProps) {
  const templates = useCustomTemplateStore((s) => s.templates);
  const defaultTemplateId = useCustomTemplateStore((s) => s.defaultTemplateId);
  const addTemplateFromPdfBytes = useCustomTemplateStore((s) => s.addTemplateFromPdfBytes);
  const setDefaultTemplateId = useCustomTemplateStore((s) => s.setDefaultTemplateId);
  const removeTemplate = useCustomTemplateStore((s) => s.removeTemplate);
  const language = useUIStore((s) => s.language);

  const [importing, setImporting] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const importBytes = async (bytes: Uint8Array, name: string) => {
    setImporting(true);
    try {
      const created = await addTemplateFromPdfBytes(bytes, name, { pageIndex: 0, makeDefault: true });
      onSelect(created);
      notifyUser('success', language === 'tr' ? `"${created.name}" şablonlara eklendi.` : `Added "${created.name}" to My Templates.`);
    } catch (error) {
      notifyUser('error', error instanceof Error ? error.message : String(error));
    } finally {
      setImporting(false);
    }
  };

  const handleImportClick = async () => {
    if (importing) return;
    if (window.electronAPI?.openFile) {
      try {
        const files = await window.electronAPI.openFile('pdf');
        const first = files?.[0];
        if (!first?.data) return;
        await importBytes(new Uint8Array(first.data), first.name);
        return;
      } catch (error) {
        notifyUser('error', error instanceof Error ? error.message : String(error));
        return;
      }
    }
    fileInputRef.current?.click();
  };

  const handleFileChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    const buf = await file.arrayBuffer();
    await importBytes(new Uint8Array(buf), file.name);
  };

  const handleSaveCurrentPage = async () => {
    if (importing) return;
    setImporting(true);
    try {
      const { saveCurrentPageAsTemplate } = await import('../../commands/pageCommands');
      const ok = await saveCurrentPageAsTemplate();
      if (ok) {
        const newest = useCustomTemplateStore.getState().templates[0];
        if (newest) onSelect(newest);
      }
    } finally {
      setImporting(false);
    }
  };

  const handleDelete = async (event: React.MouseEvent, tpl: CustomPageTemplate) => {
    event.stopPropagation();
    const { askConfirm } = await import('../../platform/ipadDialogs');
    const ok = await askConfirm(
      language === 'tr'
        ? `"${tpl.name}" özel şablonu silinsin mi?`
        : `Delete custom template "${tpl.name}"?`,
      'Delete',
    );
    if (!ok) return;
    await removeTemplate(tpl.id);
  };

  return (
    <div className={styles.customTplSection}>
      <input
        ref={fileInputRef}
        type="file"
        accept="application/pdf,.pdf"
        style={{ display: 'none' }}
        onChange={(e) => void handleFileChange(e)}
      />

      <div className={styles.customTplHeader}>
        <div className={styles.sectionHeader}>MY PDF TEMPLATES</div>
        <div className={styles.customTplActions}>
          {allowSaveCurrentPage && (
            <button
              type="button"
              className={styles.customTplActionBtn}
              disabled={importing}
              onClick={() => void handleSaveCurrentPage()}
              title="Save active PDF page as a reusable template"
            >
              <FilePlus2 size={13} />
              <span>Save Current Page</span>
            </button>
          )}
          <button
            type="button"
            className={`${styles.customTplActionBtn} ${styles.customTplImportBtn}`}
            disabled={importing}
            onClick={() => void handleImportClick()}
          >
            <Plus size={13} />
            <span>{importing ? 'Importing…' : 'Import PDF'}</span>
          </button>
        </div>
      </div>

      {templates.length === 0 ? (
        <button
          type="button"
          className={styles.customTplEmpty}
          disabled={importing}
          onClick={() => void handleImportClick()}
        >
          <Plus size={16} />
          <span>Import any PDF page once (e.g. lecture grid sheet) to insert it anytime in one tap.</span>
        </button>
      ) : (
        <div className={styles.thumbnailRow}>
          {templates.map((tpl) => {
            const isSelected = selectedId === tpl.id;
            const isDefault = defaultTemplateId === tpl.id;
            const isLandscape = tpl.widthPt > tpl.heightPt;
            return (
              <div
                key={tpl.id}
                role="button"
                tabIndex={0}
                className={`${styles.thumbnailBtn} ${styles.customTplItem} ${isSelected ? styles.thumbnailSelected : ''}`}
                aria-pressed={isSelected}
                onClick={() => onSelect(tpl)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelect(tpl);
                  }
                }}
              >
                <div className={`${styles.thumbnailPreview} ${styles.customTplPreview} ${isLandscape ? styles.customTplLandscape : ''}`}>
                  {tpl.thumbnail ? (
                    <img src={tpl.thumbnail} alt={tpl.name} className={styles.customTplThumbImg} />
                  ) : (
                    <FileText size={22} opacity={0.55} />
                  )}
                  <button
                    type="button"
                    className={`${styles.customTplPinBtn} ${isDefault ? styles.customTplPinActive : ''}`}
                    title={isDefault ? 'Default quick-insert template' : 'Set as default quick-insert template'}
                    aria-label={isDefault ? 'Default quick-insert template' : 'Set as default quick-insert template'}
                    onClick={(e) => {
                      e.stopPropagation();
                      setDefaultTemplateId(tpl.id);
                      onSelect(tpl);
                    }}
                  >
                    <Star size={11} fill={isDefault ? 'currentColor' : 'none'} />
                  </button>
                  <button
                    type="button"
                    className={styles.customTplDelBtn}
                    title="Delete template"
                    aria-label="Delete template"
                    onClick={(e) => void handleDelete(e, tpl)}
                  >
                    <X size={11} />
                  </button>
                </div>
                <span className={`${styles.thumbnailLabel} ${styles.customTplLabel}`} data-no-translate title={tpl.name}>
                  {tpl.name}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
