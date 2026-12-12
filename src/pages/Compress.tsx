import { useRef, useState } from 'react';
import { Upload } from 'lucide-react';
import { Alert, Button, Card, EmptyState, PageHeader, ProgressBar, Spinner } from '../ui';
import ResultPanel from '../components/ResultPanel';
import { useLibrary } from '../hooks/useLibrary';
import { useTask } from '../hooks/useTask';
import { loadPdf } from '../services/pdf/pdfjs';
import { canvasToBlob, releaseCanvas, renderPage } from '../services/pdf/render';
import { pdfOps } from '../services/pdf/engine';
import { getDocumentBlob } from '../services/storage/storageService';
import { importPdfFiles, saveResultPdf } from '../services/documents';
import { baseName, formatBytes } from '../lib/format';

/** Maximum number of files that can be compressed in one run. */
const MAX_FILES = 50;

interface Result {
  name: string;
  blob: Blob;
  id: string;
  before: number;
}

export default function Compress() {
  const { docs, refresh } = useLibrary();
  const [selected, setSelected] = useState<string[]>([]);
  const [mode, setMode] = useState<'structure' | 'images'>('structure');
  const [quality, setQuality] = useState(0.7);
  const [dpi, setDpi] = useState(110);
  const [results, setResults] = useState<Result[]>([]);
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const { busy, progress, error, run, setError } = useTask();
  const fileInput = useRef<HTMLInputElement>(null);

  const toggle = (id: string) =>
    setSelected((cur) =>
      cur.includes(id) ? cur.filter((x) => x !== id) : cur.length >= MAX_FILES ? cur : [...cur, id],
    );

  const addFiles = async (files: File[]) => {
    if (!files.length) return;
    setAdding(true);
    setAddError(null);
    try {
      const room = Math.max(0, MAX_FILES - selected.length);
      const { saved, errors } = await importPdfFiles(files);
      await refresh();
      setSelected((cur) => {
        const next = [...cur];
        for (const doc of saved) {
          if (next.length >= MAX_FILES) break;
          if (!next.includes(doc.id)) next.push(doc.id);
        }
        return next;
      });
      if (errors.length) setAddError(errors.join(' '));
      else if (saved.length > room) {
        setAddError(
          `Only ${room} of ${saved.length} added files were selected — the limit is ${MAX_FILES} per run.`,
        );
      }
    } catch (cause) {
      setAddError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setAdding(false);
    }
  };

  const compressOne = async (src: Blob, onProgress: (value: number) => void) => {
    if (mode === 'structure') return pdfOps.optimize(src, { onProgress });
    // rasterise each page to JPEG; text is no longer selectable
    const pdf = await loadPdf(src);
    const images = [];
    try {
      for (let n = 1; n <= pdf.numPages; n++) {
        const base = await (await pdf.getPage(n)).getViewport({ scale: 1 });
        const r = await renderPage(pdf, n, { scale: dpi / 72, hiDpi: false });
        if (!r) continue;
        const ctx = r.canvas.getContext('2d');
        if (!ctx) throw new Error('Could not get a 2D canvas context.');
        ctx.globalCompositeOperation = 'destination-over';
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, r.canvas.width, r.canvas.height);
        const jpg = await canvasToBlob(r.canvas, 'image/jpeg', quality);
        releaseCanvas(r.canvas);
        images.push({
          buffer: await jpg.arrayBuffer(),
          type: 'jpg' as const,
          pageWidth: base.width,
          pageHeight: base.height,
        });
        onProgress((n / pdf.numPages) * 0.8);
      }
    } finally {
      await pdf.destroy();
    }
    return pdfOps.imagesToPdf(images, 'exact', {
      onProgress: (value) => onProgress(0.8 + value * 0.2),
    });
  };

  const compress = () =>
    run(async (p) => {
      if (!selected.length) throw new Error('Select at least one PDF first.');
      const targets = selected.slice(0, MAX_FILES);
      setResults([]);
      const out: Result[] = [];
      const usedNames = new Set<string>();
      const failures: string[] = [];

      for (const [i, id] of targets.entries()) {
        const doc = docs.find((d) => d.id === id);
        try {
          const src = await getDocumentBlob(id);
          if (!doc || !src) throw new Error('Document not found in this browser.');
          const blob = await compressOne(src, (value) => p((i + value) / targets.length));
          const base = `${baseName(doc.name)}-compressed.pdf`;
          let name = base;
          for (let n = 2; usedNames.has(name); n++) {
            name = `${baseName(doc.name)}-compressed-${n}.pdf`;
          }
          usedNames.add(name);
          const meta = await saveResultPdf(blob, name, 'compress');
          out.push({ name, blob, id: meta.id, before: src.size });
          setResults([...out]);
        } catch (cause) {
          failures.push(
            `${doc?.name ?? id}: ${cause instanceof Error ? cause.message : String(cause)}`,
          );
        }
        p((i + 1) / targets.length);
      }

      await refresh();
      if (failures.length) {
        if (!out.length) throw new Error(failures.join(' '));
        setError(failures.join(' '));
      }
    });

  const beforeTotal = results.reduce((sum, r) => sum + r.before, 0);
  const afterTotal = results.reduce((sum, r) => sum + r.blob.size, 0);
  const atLimit = selected.length >= MAX_FILES;

  return (
    <div className="mx-auto max-w-2xl space-y-5">
      <PageHeader
        eyebrow="PDFLab / Optimize"
        title="Compress"
        description="Make smaller copies of up to 50 PDFs at once. Your originals stay in the Library."
      />
      <Card className="space-y-4">
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-3">
            <span className="eyebrow">Documents</span>
            <span className="font-mono text-[9px] uppercase tracking-[0.14em] text-muted">
              {selected.length} / {MAX_FILES} selected
            </span>
          </div>
          {docs.length ? (
            <ul
              aria-label="Documents to compress"
              className="max-h-72 space-y-1 overflow-y-auto border border-line p-3"
            >
              {docs.map((d) => {
                const checked = selected.includes(d.id);
                return (
                  <li key={d.id}>
                    <label
                      htmlFor={`compress-doc-${d.id}`}
                      className="flex items-center gap-2 text-sm"
                    >
                      <input
                        id={`compress-doc-${d.id}`}
                        aria-label={`Select ${d.name}`}
                        type="checkbox"
                        checked={checked}
                        disabled={busy || (!checked && atLimit)}
                        onChange={() => toggle(d.id)}
                      />
                      <span className="min-w-0 flex-1 truncate">{d.name}</span>
                      <span className="shrink-0 text-muted">
                        {d.pageCount ?? '?'} pages · {formatBytes(d.size)}
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>
          ) : (
            <EmptyState title="Your Library is empty">
              Add PDFs below or on the Library page first.
            </EmptyState>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Button onClick={() => fileInput.current?.click()} disabled={busy || adding}>
              <Upload size={16} /> Add PDFs
            </Button>
            <input
              ref={fileInput}
              type="file"
              hidden
              multiple
              aria-label="Add PDFs from disk"
              accept="application/pdf,.pdf"
              onChange={(e) => {
                void addFiles(Array.from(e.target.files ?? []));
                e.target.value = '';
              }}
            />
            {selected.length > 0 && (
              <Button variant="ghost" disabled={busy} onClick={() => setSelected([])}>
                Clear selection
              </Button>
            )}
            <span className="text-xs text-muted">Limit {MAX_FILES} files per run.</span>
          </div>
          {adding && <p className="text-sm text-muted">Adding…</p>}
          {addError && <Alert>{addError}</Alert>}
        </div>

        <div className="space-y-2 text-sm">
          <label htmlFor="compress-structure" className="flex gap-2">
            <input
              id="compress-structure"
              aria-label="Optimize structure"
              type="radio"
              checked={mode === 'structure'}
              onChange={() => setMode('structure')}
            />
            <span>
              <b>Optimize structure</b> — keeps text selectable and quality unchanged; savings are
              usually small.
            </span>
          </label>
          <label htmlFor="compress-images" className="flex gap-2">
            <input
              id="compress-images"
              aria-label="Reduce quality"
              type="radio"
              checked={mode === 'images'}
              onChange={() => setMode('images')}
            />
            <span>
              <b>Reduce quality</b> — turns pages into compressed images; much smaller, but text can
              no longer be selected or searched.
            </span>
          </label>
        </div>
        {mode === 'images' && (
          <div className="flex flex-wrap gap-6 text-sm">
            <label htmlFor="compress-quality">
              JPEG quality {Math.round(quality * 100)}%
              <input
                id="compress-quality"
                aria-label="JPEG quality"
                type="range"
                min="0.3"
                max="0.95"
                step="0.05"
                value={quality}
                onChange={(e) => setQuality(Number(e.target.value))}
                className="block"
              />
            </label>
            <label htmlFor="compress-dpi">
              Resolution {dpi} dpi
              <input
                id="compress-dpi"
                aria-label="Resolution"
                type="range"
                min="72"
                max="200"
                step="2"
                value={dpi}
                onChange={(e) => setDpi(Number(e.target.value))}
                className="block"
              />
            </label>
          </div>
        )}
        <Button variant="primary" disabled={!selected.length || busy} onClick={compress}>
          {busy && <Spinner />} Compress{' '}
          {selected.length
            ? `${selected.length} ${selected.length === 1 ? 'PDF' : 'PDFs'}`
            : 'PDFs'}
        </Button>
        {busy && <ProgressBar value={progress} label="Compressing" />}
        {error && <Alert>{error}</Alert>}
      </Card>
      {results.length > 0 && (
        <ResultPanel
          title={`${results.length} compressed cop${results.length === 1 ? 'y' : 'ies'} saved to your Library`}
          items={results}
        >
          <p className="mt-1 text-fg">
            {results.length} file{results.length === 1 ? '' : 's'} compressed. Total{' '}
            {formatBytes(beforeTotal)} → {formatBytes(afterTotal)}
            {afterTotal >= beforeTotal ? ' (no reduction — try “Reduce quality”)' : ''}
          </p>
        </ResultPanel>
      )}
    </div>
  );
}
