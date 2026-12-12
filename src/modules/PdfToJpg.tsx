import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as pdfjs from "pdfjs-dist";
import PdfWorker from "pdfjs-dist/build/pdf.worker.min.mjs?worker&inline";
import JSZip from "jszip";
import {
  Upload,
  ChevronLeft,
  ChevronRight,
  FileDown,
  ImageIcon,
  File,
  Lock,
  RotateCcw,
  RotateCw,
  ZoomIn,
  ZoomOut,
  Maximize2,
  Download,
} from "lucide-react";
import { useStudio } from "@/lib/studio";
import { stamp, slug } from "@/lib/paper";
import { downloadBlob, patchJpegDpi, patchPngDpi } from "@/lib/sheet";
import { cn, Seg } from "@/components/ui";

try {
  pdfjs.GlobalWorkerOptions.workerPort = new PdfWorker();
} catch { /* ignore */ }

const EXPORT_DPI = 600;

function blob2p(c: HTMLCanvasElement, type: string, q?: number): Promise<Blob> {
  return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error("encode"))), type, q));
}

async function renderPdfPage(doc: any, pageNum: number, rotation: number, dpi: number) {
  const page = await doc.getPage(pageNum);
  const viewport = page.getViewport({ scale: dpi / 72, rotation });
  const c = document.createElement("canvas");
  c.width = Math.round(viewport.width);
  c.height = Math.round(viewport.height);
  const ctx = c.getContext("2d")!;
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, c.width, c.height);
  await page.render({ canvas: c, viewport }).promise;
  const vp1 = page.getViewport({ scale: 1, rotation });
  return { canvas: c, ptW: vp1.width, ptH: vp1.height };
}

export default function PdfToJpg() {
  const { notify } = useStudio();

  const [pdfDoc, setPdfDoc] = useState<any | null>(null);
  const [pdfName, setPdfName] = useState("");
  const [totalPages, setTotalPages] = useState(0);
  const [thumbs, setThumbs] = useState<string[]>([]);
  const [page, setPage] = useState(1);
  const [rotation, setRotation] = useState(0);
  const [pageDims, setPageDims] = useState({ w: 595, h: 842 });
  const [renderKey, setRenderKey] = useState(0);
  const [rendering, setRendering] = useState(false);
  const [zoom, setZoom] = useState<number | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [format, setFormat] = useState<"jpg" | "png">("jpg");
  const [progress, setProgress] = useState("");

  const [showPassModal, setShowPassModal] = useState(false);
  const [pdfPassword, setPdfPassword] = useState("");
  const [pendingPdf, setPendingPdf] = useState<File | null>(null);

  const boxRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const pageRenderRef = useRef<HTMLCanvasElement | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [box, setBox] = useState({ w: 900, h: 640 });

  const hasDoc = !!pdfDoc;

  /* ═══════════ OPEN PDF ═══════════ */

  const openFile = useCallback(async (file: File, password?: string) => {
    setPdfDoc(null); setThumbs([]); setPage(1); setRotation(0); setZoom(null);

    try {
      const buf = await file.arrayBuffer();
      const loadingTask = pdfjs.getDocument({ data: buf, password });

      loadingTask.onPassword = (_: unknown, reason: number) => {
        setPendingPdf(file);
        setShowPassModal(true);
        if (reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD) {
          notify("Incorrect password. Try again.", "error");
        }
      };

      const doc = await loadingTask.promise;
      setPdfDoc(doc);
      setPdfName(file.name);
      setTotalPages(doc.numPages);
      setShowPassModal(false);
      setPdfPassword("");
      setPendingPdf(null);

      const list: string[] = [];
      for (let i = 1; i <= doc.numPages; i++) {
        const { canvas } = await renderPdfPage(doc, i, 0, 72);
        list.push(canvas.toDataURL("image/jpeg", 0.6));
      }
      setThumbs(list);
      notify(`PDF loaded — ${doc.numPages} page${doc.numPages > 1 ? "s" : ""}`);
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      if (err.name === "PasswordException") {
        setPendingPdf(file);
        setShowPassModal(true);
      } else {
        notify(`Cannot open: ${err.message}`, "error");
      }
    }
  }, [notify]);

  const submitPassword = (e: React.FormEvent) => {
    e.preventDefault();
    if (pendingPdf) void openFile(pendingPdf, pdfPassword);
  };

  /* ═══════════ RENDER CURRENT PAGE ═══════════ */

  useEffect(() => {
    if (!pdfDoc) return;
    let alive = true;
    (async () => {
      setRendering(true);
      try {
        const { canvas, ptW, ptH } = await renderPdfPage(pdfDoc, page, rotation, 300);
        if (!alive) return;
        pageRenderRef.current = canvas;
        setPageDims({ w: ptW, h: ptH });
        setRenderKey((k) => k + 1);
      } finally {
        if (alive) setRendering(false);
      }
    })();
    return () => { alive = false; };
  }, [pdfDoc, page, rotation]);

  /* ═══════════ DISPLAY ═══════════ */

  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setBox({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const fitScale = useMemo(
    () => Math.max(0.02, Math.min((box.w - 24) / pageDims.w, (box.h - 24) / pageDims.h)),
    [box, pageDims],
  );
  const scale = fitScale * (zoom ?? 1);

  useEffect(() => {
    const display = canvasRef.current;
    const src = pageRenderRef.current;
    if (!display || !src) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const W = Math.round(pageDims.w * scale);
    const H = Math.round(pageDims.h * scale);
    display.width = W * dpr;
    display.height = H * dpr;
    display.style.width = `${W}px`;
    display.style.height = `${H}px`;
    const ctx = display.getContext("2d")!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, W, H);
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(src, 0, 0, W, H);
  }, [renderKey, pageDims, zoom, box, scale]);

  /* ═══════════ EXPORT ═══════════ */

  const downloadCurrentPage = async () => {
    if (!pdfDoc) return;
    setBusy("PAGE");
    try {
      const { canvas } = await renderPdfPage(pdfDoc, page, rotation, EXPORT_DPI);
      const base = `${slug(pdfName)}-page${page}-${EXPORT_DPI}dpi`;

      if (format === "jpg") {
        const b = await blob2p(canvas, "image/jpeg", 1.0);
        downloadBlob(new Blob([patchJpegDpi(new Uint8Array(await b.arrayBuffer()), EXPORT_DPI)], { type: "image/jpeg" }), `${base}.jpg`);
      } else {
        const b = await blob2p(canvas, "image/png");
        downloadBlob(new Blob([patchPngDpi(new Uint8Array(await b.arrayBuffer()), EXPORT_DPI)], { type: "image/png" }), `${base}.png`);
      }
      notify(`Page ${page} saved as ${format.toUpperCase()} (${canvas.width}×${canvas.height} px)`);
    } catch (e) {
      notify(`Export failed: ${String(e)}`, "error");
    } finally {
      setBusy(null);
      setProgress("");
    }
  };

  const downloadAllPages = async () => {
    if (!pdfDoc) return;
    setBusy("ALL");
    try {
      if (totalPages === 1) {
        await downloadCurrentPage();
        return;
      }

      const zip = new JSZip();
      for (let i = 1; i <= totalPages; i++) {
        setProgress(`Rendering page ${i} / ${totalPages}…`);
        const { canvas } = await renderPdfPage(pdfDoc, i, rotation, EXPORT_DPI);

        if (format === "jpg") {
          const b = await blob2p(canvas, "image/jpeg", 1.0);
          const patched = patchJpegDpi(new Uint8Array(await b.arrayBuffer()), EXPORT_DPI);
          zip.file(`${slug(pdfName)}-page${i}-${EXPORT_DPI}dpi.jpg`, new Blob([patched]));
        } else {
          const b = await blob2p(canvas, "image/png");
          const patched = patchPngDpi(new Uint8Array(await b.arrayBuffer()), EXPORT_DPI);
          zip.file(`${slug(pdfName)}-page${i}-${EXPORT_DPI}dpi.png`, new Blob([patched]));
        }
      }

      setProgress("Creating ZIP file…");
      const zipBlob = await zip.generateAsync({ type: "blob" });
      const zipName = `${slug(pdfName)}-${totalPages}pages-${EXPORT_DPI}dpi-${stamp()}.zip`;
      downloadBlob(zipBlob, zipName);
      notify(`Saved ${zipName} — ${totalPages} pages at ${EXPORT_DPI} DPI`);
    } catch (e) {
      notify(`Export failed: ${String(e)}`, "error");
    } finally {
      setBusy(null);
      setProgress("");
    }
  };

  /* ═══════════ JSX ═══════════ */

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden bg-canvas">

      {/* ── TOOLBAR ── */}
      <div className="flex shrink-0 flex-wrap items-center gap-3 border-b border-line bg-white px-4 py-2">
        <button className="btn btn-primary" onClick={() => fileRef.current?.click()}>
          <Upload size={15} /> {hasDoc ? "Change PDF" : "Upload PDF"}
        </button>
        <input ref={fileRef} type="file" className="hidden" accept="application/pdf"
          onChange={(e) => { const f = e.target.files?.[0]; if (f) void openFile(f); e.target.value = ""; }} />

        {hasDoc && (
          <div className="flex items-center gap-2 rounded-lg border border-line bg-[#f5f7ff] px-3 py-1.5">
            <File size={15} className="text-brand" />
            <span className="max-w-[200px] truncate text-[13px] font-semibold text-ink">{pdfName}</span>
            <span className="rounded bg-brand/10 px-1.5 py-0.5 text-[11px] font-bold text-brand">{totalPages} page{totalPages > 1 ? "s" : ""}</span>
          </div>
        )}

        {hasDoc && totalPages > 1 && (
          <div className="flex items-center gap-1 rounded-lg border border-line bg-white px-2 py-1">
            <button className="icon-btn h-7 w-7 border-0" onClick={() => setPage((p) => Math.max(1, p - 1))} disabled={page <= 1}>
              <ChevronLeft size={15} />
            </button>
            <span className="num min-w-[52px] text-center text-[13px] font-bold text-ink">Page {page} / {totalPages}</span>
            <button className="icon-btn h-7 w-7 border-0" onClick={() => setPage((p) => Math.min(totalPages, p + 1))} disabled={page >= totalPages}>
              <ChevronRight size={15} />
            </button>
          </div>
        )}

        {hasDoc && (
          <>
            <div className="flex items-center gap-1">
              <button className="icon-btn h-8 w-8" onClick={() => setRotation((r) => (r + 270) % 360)}><RotateCcw size={15} /></button>
              <button className="icon-btn h-8 w-8" onClick={() => setRotation((r) => (r + 90) % 360)}><RotateCw size={15} /></button>
            </div>

            <div className="flex items-center gap-2">
              <span className="text-[13px] font-medium text-muted">Format:</span>
              <Seg value={format} onChange={(v) => setFormat(v as "jpg" | "png")} options={[{ value: "jpg", label: "JPG" }, { value: "png", label: "PNG" }]} />
            </div>

            <span className="rounded bg-wash px-2 py-1 text-[12px] font-bold text-brand">{EXPORT_DPI} DPI</span>

            <button className="btn" onClick={() => void downloadCurrentPage()} disabled={!!busy}>
              <FileDown size={15} /> This Page → {format.toUpperCase()}
            </button>

            <button className="btn btn-primary" onClick={() => void downloadAllPages()} disabled={!!busy}>
              <Download size={15} />
              {totalPages > 1 ? `All ${totalPages} Pages → ${format.toUpperCase()} ZIP` : `Download ${format.toUpperCase()}`}
            </button>
          </>
        )}

        {progress && <span className="text-[13px] font-medium text-brand">{progress}</span>}
      </div>

      {/* ── BODY ── */}
      <div className="flex min-h-0 flex-1">

        {/* Thumbnails sidebar */}
        {hasDoc && totalPages > 1 && (
          <div className="flex w-[120px] shrink-0 flex-col gap-2 overflow-y-auto border-r border-line bg-white p-2 md:w-[140px]">
            <div className="label mb-1 px-1">Pages</div>
            {thumbs.map((t, i) => (
              <button
                key={i}
                onClick={() => setPage(i + 1)}
                className={cn(
                  "relative overflow-hidden rounded-lg border-2 p-0.5 transition-all",
                  page === i + 1 ? "border-brand shadow-md shadow-brand/20" : "border-line hover:border-brand/40",
                )}
              >
                <img src={t} alt={`Page ${i + 1}`} className="w-full rounded bg-white object-contain" />
                <span className="num absolute bottom-1 right-1 rounded bg-ink/80 px-1 py-0.5 text-[10px] font-bold text-white">{i + 1}</span>
              </button>
            ))}
          </div>
        )}

        {/* Main stage */}
        <div className="relative min-h-0 flex-1 bg-[#dadde3]" ref={boxRef}>
          {hasDoc ? (
            <div className="absolute inset-0 flex items-center justify-center overflow-auto p-2">
              <div className="relative select-none">
                <canvas ref={canvasRef} className="block bg-white"
                  style={{ boxShadow: "0 2px 8px rgba(15,27,45,.18), 0 20px 48px rgba(15,27,45,.24)" }} />
              </div>
            </div>
          ) : (
            <div className="flex h-full items-center justify-center p-6"
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => { e.preventDefault(); const f = e.dataTransfer.files?.[0]; if (f) void openFile(f); }}>
              <div className="max-w-[520px] cursor-pointer rounded-2xl border-2 border-dashed border-[#b9c5d8] bg-white p-10 text-center shadow-sm transition-all hover:border-brand hover:bg-wash"
                onClick={() => fileRef.current?.click()}>
                <div className="mb-5 flex justify-center gap-6">
                  <div className="grid h-20 w-20 place-items-center rounded-2xl border-2 border-dashed border-brand/40 bg-wash">
                    <File size={40} className="text-brand" strokeWidth={1.3} />
                  </div>
                  <div className="grid h-20 w-20 place-items-center rounded-2xl border-2 border-dashed border-ok/40 bg-[#eefaf5]">
                    <ImageIcon size={40} className="text-ok" strokeWidth={1.3} />
                  </div>
                </div>
                <div className="text-[24px] font-bold text-ink">PDF to JPG / PNG Converter</div>
                <p className="mt-3 text-[15px] leading-relaxed text-body">
                  Upload any PDF file — each page will be converted to a <strong>high-quality {EXPORT_DPI} DPI image</strong>.
                  <br />Password-protected PDFs (like Aadhaar) are supported.
                </p>
                <div className="mt-4 flex items-center justify-center gap-3">
                  <div className="rounded-lg bg-wash px-4 py-2 text-center">
                    <div className="text-[18px] font-bold text-brand">1 page</div>
                    <div className="text-[12px] text-muted">→ single JPG/PNG</div>
                  </div>
                  <div className="text-[20px] text-muted">or</div>
                  <div className="rounded-lg bg-wash px-4 py-2 text-center">
                    <div className="text-[18px] font-bold text-brand">2+ pages</div>
                    <div className="text-[12px] text-muted">→ ZIP file</div>
                  </div>
                </div>
                <div className="mt-5 text-[13px] font-semibold text-muted">{EXPORT_DPI} DPI · Full quality · No compression</div>
              </div>
            </div>
          )}

          {rendering && (
            <div className="absolute inset-0 z-10 flex items-center justify-center bg-[#dadde3]/70">
              <div className="rounded-xl bg-[#0f1b2d] px-6 py-3 shadow-2xl">
                <div className="num text-[14px] font-semibold text-white">RENDERING PAGE {page}…</div>
              </div>
            </div>
          )}

          {hasDoc && (
            <div className="absolute bottom-3 right-3 z-10 flex items-center gap-1 rounded-xl border border-line bg-white/95 p-1 shadow-lg">
              <button className="icon-btn h-8 w-8 border-0" onClick={() => setZoom((z) => Math.max(0.2, (z || 1) - 0.15))}><ZoomOut size={15} /></button>
              <button className="num h-8 min-w-[58px] rounded-lg px-2 text-center text-[13px] font-bold text-ink hover:bg-wash" onClick={() => setZoom(null)}>
                {Math.round((zoom || 1) * 100)}%
              </button>
              <button className="icon-btn h-8 w-8 border-0" onClick={() => setZoom((z) => Math.min(5, (z || 1) + 0.15))}><ZoomIn size={15} /></button>
              <span className="mx-0.5 h-5 w-px bg-line" />
              <button className="icon-btn h-8 w-8 border-0" onClick={() => setZoom(null)}><Maximize2 size={15} /></button>
            </div>
          )}

          {hasDoc && (
            <div className="pointer-events-none absolute bottom-3 left-3 z-10 flex items-center gap-2 rounded-xl bg-[#0f1b2d]/85 px-3 py-2 text-[12px] text-white shadow-lg">
              <span className="rounded bg-white/15 px-1.5 py-0.5 font-bold">PDF</span>
              <span>Page {page}/{totalPages}</span>
              <span className="text-white/50">|</span>
              <span>{pageDims.w.toFixed(0)}×{pageDims.h.toFixed(0)} pt</span>
              <span className="text-white/50">|</span>
              <span className="font-semibold text-[#7dd3fc]">{EXPORT_DPI} DPI export</span>
            </div>
          )}
        </div>
      </div>

      {/* ── BOTTOM EXPORT BAR ── */}
      {hasDoc && (
        <div className="shrink-0 border-t-2 border-brand/20 bg-white px-5 py-3">
          <div className="flex flex-wrap items-center gap-4">
            <div className="flex-1">
              <div className="text-[16px] font-bold text-ink">
                {pdfName} — {totalPages} page{totalPages > 1 ? "s" : ""}
              </div>
              <div className="mt-0.5 text-[13px] text-muted">
                Output: {EXPORT_DPI} DPI · {format.toUpperCase()} · Full quality (no compression)
                {totalPages > 1 ? " · Download as ZIP" : " · Direct download"}
              </div>
            </div>

            <div className="flex items-center gap-2">
              <span className="text-[13px] font-medium text-muted">Format:</span>
              <Seg value={format} onChange={(v) => setFormat(v as "jpg" | "png")} options={[{ value: "jpg", label: "JPG" }, { value: "png", label: "PNG" }]} />
            </div>

            <button className="btn h-11 px-5 text-[14px]" onClick={() => void downloadCurrentPage()} disabled={!!busy}>
              <FileDown size={16} /> Page {page} → {format.toUpperCase()}
            </button>

            <button className="btn btn-primary h-11 px-6 text-[14px] font-bold" onClick={() => void downloadAllPages()} disabled={!!busy}>
              <Download size={16} />
              {totalPages > 1
                ? `Download All ${totalPages} Pages (${format.toUpperCase()} ZIP)`
                : `Download ${format.toUpperCase()}`}
            </button>

            {progress && <span className="text-[13px] font-semibold text-brand">{progress}</span>}
          </div>
        </div>
      )}

      {/* ── PASSWORD MODAL ── */}
      {showPassModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0f1b2d]/80 p-4 backdrop-blur-sm">
          <div className="card w-full max-w-[380px] overflow-hidden shadow-2xl">
            <form onSubmit={submitPassword}>
              <div className="border-b border-line p-6 text-center">
                <div className="mx-auto mb-3 flex h-14 w-14 items-center justify-center rounded-full bg-brand/10 text-brand">
                  <Lock size={26} />
                </div>
                <h3 className="text-[18px] font-bold text-ink">Password Protected PDF</h3>
                <p className="mt-2 text-[13px] leading-snug text-muted">
                  Enter the PDF password to unlock it.
                </p>
              </div>
              <div className="p-5">
                <input
                  autoFocus
                  type="password"
                  className="field h-12 w-full text-center text-[20px] tracking-[0.25em]"
                  placeholder="••••••••"
                  value={pdfPassword}
                  onChange={(e) => setPdfPassword(e.target.value)}
                />
              </div>
              <div className="flex gap-2 border-t border-line bg-[#fcfdfe] p-4">
                <button type="button" className="btn flex-1" onClick={() => { setShowPassModal(false); setPendingPdf(null); setPdfPassword(""); }}>
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary flex-1" disabled={!pdfPassword.trim()}>
                  <Lock size={15} /> Open PDF
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
