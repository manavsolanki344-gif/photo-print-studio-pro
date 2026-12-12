import React, { useMemo, useRef, useState, useCallback, useEffect } from "react";
import * as pdfjs from "pdfjs-dist";
import PdfWorker from "pdfjs-dist/build/pdf.worker.min.mjs?worker&inline";
import {
  Upload,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  RotateCcw,
  RotateCw,
  Plus,
  Check,
  FileDown,
  FileImage,
  Printer,
  Trash2,
  ZoomIn,
  ZoomOut,
  Maximize2,
  File,
  ImageIcon,
  Lock,
} from "lucide-react";
import JSZip from "jszip";
import { useStudio } from "@/lib/studio";
import { stamp, slug } from "@/lib/paper";
import { downloadBlob, patchJpegDpi, patchPngDpi } from "@/lib/sheet";
import { cropCanvas, loadImage } from "@/lib/images";
import { cn, Seg, Notice } from "@/components/ui";

try {
  pdfjs.GlobalWorkerOptions.workerPort = new PdfWorker();
} catch { /* ignore */ }

type Side = "front" | "back";

/** Selection stored in PDF points (72 pt = 1 inch), same unit as pageDims */
interface Sel { page: number; rot: number; x: number; y: number; w: number; h: number; }
interface Result { url: string; w: number; h: number; page: number; }

/** High-DPI render of a single page */
const RENDER_DPI = 300; // what we render to canvas for display (crisp)
const CROP_DPI   = 600; // what we re-render at for the actual crop export

const ID_PAPERS = {
  "4x6": { w: 4, h: 6, label: "4×6 in  (10×15 cm)" },
  "4x5": { w: 4, h: 5, label: "4×5 in  (10×12.7 cm)" },
} as const;

/* ── helpers ──────────────────────────────────────────── */
function blob2promise(c: HTMLCanvasElement, type: string, q?: number): Promise<Blob> {
  return new Promise((res, rej) => c.toBlob(b => b ? res(b) : rej(new Error("encode")), type, q));
}

async function renderPage(
  doc: any,
  pageNum: number,
  rotation: number,
  dpi: number,
): Promise<{ canvas: HTMLCanvasElement; ptW: number; ptH: number }> {
  const page = await doc.getPage(pageNum);
  const viewport = page.getViewport({ scale: dpi / 72, rotation });
  const c = document.createElement("canvas");
  c.width  = Math.round(viewport.width);
  c.height = Math.round(viewport.height);
  const ctx = c.getContext("2d")!;
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, c.width, c.height);
  await page.render({ canvas: c, viewport }).promise;
  // natural pt dimensions (at scale 1, rotation applied)
  const vp1 = page.getViewport({ scale: 1, rotation });
  return { canvas: c, ptW: vp1.width, ptH: vp1.height };
}

async function buildStackedSheet(
  front: Result, back: Result | undefined,
  paperKey: "4x5" | "4x6", dpi: number,
): Promise<HTMLCanvasElement> {
  const paper = ID_PAPERS[paperKey];
  const pW = Math.round(paper.w * dpi);
  const pH = Math.round(paper.h * dpi);
  const out = document.createElement("canvas");
  out.width = pW; out.height = pH;
  const ctx = out.getContext("2d")!;
  ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, pW, pH);
  const m = Math.round(0.14 * dpi);
  const g = Math.round(0.10 * dpi);
  const uW = pW - 2 * m;
  const uH = pH - 2 * m;
  const slots = back ? 2 : 1;
  const slotH = slots === 2 ? Math.round((uH - g) / 2) : uH;
  const draw = async (url: string, y0: number) => {
    const img = await loadImage(url);
    const ar = img.naturalWidth / img.naturalHeight;
    let w = uW; let h = w / ar;
    if (h > slotH) { h = slotH; w = h * ar; }
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, m + (uW - w) / 2, y0 + (slotH - h) / 2, w, h);
  };
  await draw(front.url, m);
  if (back) await draw(back.url, m + slotH + g);
  if (back) {
    const ly = m + slotH + g / 2;
    ctx.save();
    ctx.strokeStyle = "#aaa"; ctx.setLineDash([6, 5]);
    ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(m * 0.5, ly); ctx.lineTo(pW - m * 0.5, ly); ctx.stroke();
    ctx.font = `bold ${Math.max(11, dpi * 0.025)}px sans-serif`;
    ctx.textAlign = "center"; ctx.fillStyle = "#aaa";
    ctx.fillText("✂  cut line  ✂", pW / 2, ly - Math.max(5, dpi * 0.014));
    ctx.restore();
  }
  return out;
}

/* ═══════════════════════════════════════════════════════════════════ */

export default function IdCropper() {
  const { incoming, setIncoming, notify } = useStudio();

  /* ── document state ─────────────────────────── */
  const [pdfDoc,     setPdfDoc]     = useState<any | null>(null);
  const [pdfName,    setPdfName]    = useState("");
  const [totalPages, setTotalPages] = useState(0);
  const [thumbs,     setThumbs]     = useState<string[]>([]);
  const [page,       setPage]       = useState(1);
  const [rotation,   setRotation]   = useState(0);
  const [imgSrc,     setImgSrc]     = useState<{ img: HTMLImageElement; name: string } | null>(null);

  /* ── view ───────────────────────────────────── */
  const [pageDims,   setPageDims]   = useState({ w: 595, h: 842 }); // in PDF points
  const [renderKey,  setRenderKey]  = useState(0); // bump to redraw
  const [rendering,  setRendering]  = useState(false);
  const [zoom,       setZoom]       = useState<number | null>(null); // null = fit

  /* ── selection ──────────────────────────────── */
  const [active,  setActive]  = useState<Side>("front");
  const [sides,   setSides]   = useState<{ front?: Sel; back?: Sel }>({});
  const [results, setResults] = useState<{ front?: Result; back?: Result }>({});
  const [busy,    setBusy]    = useState<string | null>(null);

  /* ── download dock ──────────────────────────── */
  const [dockOpen,     setDockOpen]     = useState(false);
  const [printDpi,     setPrintDpi]     = useState(300);
  const [previewUrl,   setPreviewUrl]   = useState<string | null>(null);
  const [previewOpen,  setPreviewOpen]  = useState(false);
  const [previewPaper, setPreviewPaper] = useState<"4x5" | "4x6">("4x6");

  /* password state */
  const [showPassModal, setShowPassModal] = useState(false);
  const [pdfPassword, setPdfPassword] = useState("");
  const [pendingPdf, setPendingPdf] = useState<File | null>(null);

  const boxRef      = useRef<HTMLDivElement>(null);
  const canvasRef   = useRef<HTMLCanvasElement>(null);
  const pageRenderRef = useRef<HTMLCanvasElement | null>(null); // cached render
  const dragRef     = useRef<{ mode: string; side: Side; start: Sel; px: { x: number; y: number } } | null>(null);
  const fileRef     = useRef<HTMLInputElement>(null);
  const [box, setBox] = useState({ w: 900, h: 640 });

  const hasPdf  = !!pdfDoc;
  const hasImg  = !!imgSrc;
  const hasDoc  = hasPdf || hasImg;
  const hasFront = !!results.front;
  const hasBack  = !!results.back;

  /* ═══════════════════ OPEN FILE ═══════════════════ */

  const openFile = useCallback(async (file: File, password?: string) => {
    setSides({}); setResults({}); setActive("front"); setDockOpen(false); setZoom(null);
    setImgSrc(null); setPdfDoc(null); setThumbs([]);

    if (file.type === "application/pdf" || /\.pdf$/i.test(file.name)) {
      try {
        const buf = await file.arrayBuffer();
        const loadingTask = pdfjs.getDocument({ data: buf, password });
        
        loadingTask.onPassword = (_: any, reason: number) => {
          setPendingPdf(file);
          setShowPassModal(true);
          if (reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD) {
            notify("Incorrect password. Please try again.", "error");
          }
        };

        const doc = await loadingTask.promise;
        setPdfDoc(doc);
        setPdfName(file.name);
        setTotalPages(doc.numPages);
        setPage(1);
        setRotation(0);
        setShowPassModal(false);
        setPdfPassword("");
        setPendingPdf(null);

        // generate thumbnails in the background
        const list: string[] = [];
        for (let i = 1; i <= doc.numPages; i++) {
          const { canvas: tc } = await renderPage(doc, i, 0, 72);
          list.push(tc.toDataURL("image/jpeg", 0.65));
        }
        setThumbs(list);
        notify(`PDF opened — ${doc.numPages} page${doc.numPages > 1 ? "s" : ""}`);
      } catch (e) {
        const err = e instanceof Error ? e : new Error(String(e));
        if (err.name === "PasswordException") {
          setPendingPdf(file);
          setShowPassModal(true);
        } else {
          notify(`Cannot open PDF: ${err.message}`, "error");
        }
      }
    } else {
      try {
        const url = URL.createObjectURL(file);
        const img = await loadImage(url);
        setImgSrc({ img, name: file.name });
        setPageDims({ w: img.naturalWidth, h: img.naturalHeight });
        notify(`Image opened — ${img.naturalWidth}×${img.naturalHeight} px`);
      } catch (e) {
        notify(`Cannot open image: ${e}`, "error");
      }
    }
  }, [notify]);

  /* incoming from other modules */
  const consumedRef = useRef<File | null>(null);
  useEffect(() => {
    if (incoming && incoming.file !== consumedRef.current) {
      consumedRef.current = incoming.file;
      void openFile(incoming.file);
      setIncoming(null);
    }
  }, [incoming, openFile, setIncoming]);

  /* ═══════════════════ RENDER PDF PAGE ═══════════════════ */

  useEffect(() => {
    if (!pdfDoc) return;
    let alive = true;
    (async () => {
      setRendering(true);
      try {
        const { canvas: rc, ptW, ptH } = await renderPage(pdfDoc, page, rotation, RENDER_DPI);
        if (!alive) return;
        pageRenderRef.current = rc;
        setPageDims({ w: ptW, h: ptH });
        setRenderKey(k => k + 1);
      } finally {
        if (alive) setRendering(false);
      }
    })();
    return () => { alive = false; };
  }, [pdfDoc, page, rotation]);

  /* render image source */
  useEffect(() => {
    if (!imgSrc) return;
    const { img } = imgSrc;
    // For images we use natural pixels as "point" units (1pt = 1px)
    const isRot = rotation % 180 !== 0;
    const c = document.createElement("canvas");
    c.width  = isRot ? img.naturalHeight : img.naturalWidth;
    c.height = isRot ? img.naturalWidth  : img.naturalHeight;
    const ctx = c.getContext("2d")!;
    ctx.translate(c.width / 2, c.height / 2);
    ctx.rotate((rotation * Math.PI) / 180);
    ctx.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2);
    pageRenderRef.current = c;
    setPageDims({ w: c.width, h: c.height });
    setRenderKey(k => k + 1);
  }, [imgSrc, rotation]);

  /* paint the render into the display canvas */
  useEffect(() => {
    const display = canvasRef.current;
    const src = pageRenderRef.current;
    if (!display || !src) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const W = Math.round(pageDims.w * scale);
    const H = Math.round(pageDims.h * scale);
    display.width  = W * dpr;
    display.height = H * dpr;
    display.style.width  = `${W}px`;
    display.style.height = `${H}px`;
    const ctx = display.getContext("2d")!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, W, H);
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(src, 0, 0, W, H);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [renderKey, pageDims, zoom, box]);

  /* ═══════════════════ SCALE ═══════════════════ */

  useEffect(() => {
    const el = boxRef.current; if (!el) return;
    const ro = new ResizeObserver(() => setBox({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el); return () => ro.disconnect();
  }, []);

  const fitScale = useMemo(
    () => Math.max(0.02, Math.min((box.w - 24) / pageDims.w, (box.h - 24) / pageDims.h)),
    [box, pageDims],
  );
  const scale = fitScale * (zoom ?? 1);

  /* ═══════════════════ SELECTION ═══════════════════ */

  const toPage = (e: React.PointerEvent): { x: number; y: number } => {
    const c = canvasRef.current!;
    const r = c.getBoundingClientRect();
    return {
      x: ((e.clientX - r.left) / r.width)  * pageDims.w,
      y: ((e.clientY - r.top)  / r.height) * pageDims.h,
    };
  };

  const hitHandle = (p: { x: number; y: number }, s: Sel): string | null => {
    const tol = 18 / scale;
    for (const h of ["nw", "ne", "sw", "se"] as const) {
      const hx = s.x + (h.includes("w") ? 0 : s.w);
      const hy = s.y + (h.includes("n") ? 0 : s.h);
      if (Math.hypot(p.x - hx, p.y - hy) <= tol) return h;
    }
    if (p.x >= s.x && p.x <= s.x + s.w && p.y >= s.y && p.y <= s.y + s.h) return "move";
    return null;
  };

  const onDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const p = toPage(e);
    (e.currentTarget as HTMLDivElement).setPointerCapture(e.pointerId);

    const other: Side = active === "front" ? "back" : "front";
    // try active first, then other
    for (const s of [active, other] as Side[]) {
      const sel = sides[s];
      if (sel) {
        const h = hitHandle(p, sel);
        if (h) {
          if (s !== active) setActive(s);
          dragRef.current = { mode: h, side: s, start: { ...sel }, px: p };
          return;
        }
      }
    }
    // start new rect
    const st: Sel = { page, rot: rotation, x: p.x, y: p.y, w: 0, h: 0 };
    dragRef.current = { mode: "new", side: active, start: st, px: p };
    setSides(v => ({ ...v, [active]: st }));
  };

  const onMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current; if (!d) return;
    const p = toPage(e);
    const put = (obj: Sel) => setSides(v => ({ ...v, [d.side]: { ...obj, w: Math.max(4, obj.w), h: Math.max(4, obj.h) } }));
    if (d.mode === "new") {
      put({ ...d.start, x: Math.min(d.px.x, p.x), y: Math.min(d.px.y, p.y), w: Math.abs(p.x - d.px.x), h: Math.abs(p.y - d.px.y) });
    } else if (d.mode === "move") {
      put({ ...d.start, x: d.start.x + (p.x - d.px.x), y: d.start.y + (p.y - d.px.y) });
    } else {
      const s = d.start;
      const fx = d.mode.includes("w") ? s.x + s.w : s.x;
      const fy = d.mode.includes("n") ? s.y + s.h : s.y;
      const nw = Math.abs(p.x - fx); const nh = Math.abs(p.y - fy);
      put({ ...s, x: p.x < fx ? fx - nw : fx, y: p.y < fy ? fy - nh : fy, w: nw, h: nh });
    }
  };

  const onUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragRef.current) {
      dragRef.current = null;
      try { (e.currentTarget as HTMLDivElement).releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    }
  };

  /* ═══════════════════ CONFIRM (re-render at CROP_DPI) ═══════════════════ */

  const confirmSide = async (s: Side) => {
    const sel = sides[s];
    if (!sel || sel.w < 4 || sel.h < 4) return notify("Draw a selection on the page first.", "error");
    setBusy(s);
    try {
      let highResCanvas: HTMLCanvasElement;

      if (pdfDoc) {
        // Re-render the page at CROP_DPI for maximum quality
        const { canvas: hrc } = await renderPage(pdfDoc, sel.page, sel.rot, CROP_DPI);
        // pageDims is in PDF pts; sel coordinates are in PDF pts
        // pixel per pt at CROP_DPI = CROP_DPI / 72
        const k = CROP_DPI / 72;
        highResCanvas = cropCanvas(hrc, {
          x: Math.round(sel.x * k),
          y: Math.round(sel.y * k),
          w: Math.round(sel.w * k),
          h: Math.round(sel.h * k),
        });
      } else if (imgSrc) {
        // For images, pageDims equals image pixel size, sel in image pixels
        const { img } = imgSrc;
        const srcC = document.createElement("canvas");
        const isRot = sel.rot % 180 !== 0;
        srcC.width  = isRot ? img.naturalHeight : img.naturalWidth;
        srcC.height = isRot ? img.naturalWidth  : img.naturalHeight;
        const ctx = srcC.getContext("2d")!;
        ctx.translate(srcC.width / 2, srcC.height / 2);
        ctx.rotate((sel.rot * Math.PI) / 180);
        ctx.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2);
        highResCanvas = cropCanvas(srcC, { x: Math.round(sel.x), y: Math.round(sel.y), w: Math.round(sel.w), h: Math.round(sel.h) });
      } else return;

      const url = highResCanvas.toDataURL("image/png");
      setResults(v => ({ ...v, [s]: { url, w: highResCanvas.width, h: highResCanvas.height, page: sel.page } }));

      if (s === "front") {
        setActive("back");
        notify(`FRONT confirmed (${highResCanvas.width}×${highResCanvas.height} px). Now draw BACK selection.`);
      } else {
        notify(`BACK confirmed (${highResCanvas.width}×${highResCanvas.height} px). Ready to export.`);
      }
      setDockOpen(true);
    } catch (e) {
      notify(String(e), "error");
    } finally {
      setBusy(null);
    }
  };

  /* ═══════════════════ EXPORT ═══════════════════ */

  const getStackedCanvas = (paperKey: "4x5" | "4x6", dpiOut: number) => {
    if (!results.front) throw new Error("Confirm front first.");
    return buildStackedSheet(results.front, results.back, paperKey, dpiOut);
  };

  const exportStacked = async (fmt: "jpg" | "png", pk: "4x5" | "4x6") => {
    if (!results.front) return notify("Confirm front first.", "error");
    setBusy("EXPORT");
    try {
      const c = await getStackedCanvas(pk, printDpi);
      const base = `id-card-${pk}-${stamp()}`;
      if (fmt === "jpg") {
        const b = await blob2promise(c, "image/jpeg", 0.95);
        downloadBlob(new Blob([patchJpegDpi(new Uint8Array(await b.arrayBuffer()), printDpi)], { type: "image/jpeg" }), `${base}.jpg`);
      } else {
        const b = await blob2promise(c, "image/png");
        downloadBlob(new Blob([patchPngDpi(new Uint8Array(await b.arrayBuffer()), printDpi)], { type: "image/png" }), `${base}.png`);
      }
      notify(`Saved ${base}.${fmt}`);
    } catch (e) { notify(String(e), "error"); }
    finally { setBusy(null); }
  };

  const printStacked = async (pk: "4x5" | "4x6") => {
    try {
      const c = await getStackedCanvas(pk, 300);
      const root = document.getElementById("print-root")!;
      root.innerHTML = "";
      const img = new Image(); img.src = c.toDataURL("image/jpeg", 0.97);
      img.style.width  = `${ID_PAPERS[pk].w}in`;
      img.style.height = `${ID_PAPERS[pk].h}in`;
      img.style.maxWidth = "none";
      root.appendChild(img);
      await new Promise(r => setTimeout(r, 80));
      window.print();
    } catch (e) { notify(String(e), "error"); }
  };

  const showPreview = async (pk: "4x5" | "4x6") => {
    setBusy("PREVIEW"); setPreviewPaper(pk);
    try {
      const c = await getStackedCanvas(pk, 150);
      setPreviewUrl(c.toDataURL("image/jpeg", 0.9));
      setPreviewOpen(true);
    } catch (e) { notify(String(e), "error"); }
    finally { setBusy(null); }
  };

  const downloadPageAsJpg = async () => {
    if (!hasDoc) return;
    setBusy("PAGE_JPG");
    try {
      let canvas: HTMLCanvasElement;
      if (pdfDoc) {
        const res = await renderPage(pdfDoc, page, rotation, CROP_DPI);
        canvas = res.canvas;
      } else if (imgSrc) {
        canvas = pageRenderRef.current!;
      } else return;

      const base = `${slug(pdfName || imgSrc?.name || "page")}-full-${stamp()}`;
      const b = await blob2promise(canvas, "image/jpeg", 0.96);
      downloadBlob(new Blob([patchJpegDpi(new Uint8Array(await b.arrayBuffer()), CROP_DPI)], { type: "image/jpeg" }), `${base}.jpg`);
      notify(`Saved full page as JPG (${canvas.width}×${canvas.height} px)`);
    } catch (e) {
      notify(`Export failed: ${e}`, "error");
    } finally {
      setBusy(null);
    }
  };

  /* ═══════════════════ PDF → JPG (ALL PAGES, 600 DPI, ZIP IF MULTI) ═══════════════════ */

  const convertAllPagesToJpg = async () => {
    if (!pdfDoc && !imgSrc) return notify("Upload a file first.", "error");
    setBusy("PDF_TO_JPG");
    try {
      const pages: { blob: Blob; name: string }[] = [];

      if (pdfDoc) {
        for (let i = 1; i <= totalPages; i++) {
          const { canvas } = await renderPage(pdfDoc, i, rotation, CROP_DPI);
          const rawBlob = await blob2promise(canvas, "image/jpeg", 1.0);
          const patched = patchJpegDpi(new Uint8Array(await rawBlob.arrayBuffer()), CROP_DPI);
          const finalBlob = new Blob([patched], { type: "image/jpeg" });
          const name = `${slug(pdfName || "pdf")}-page${i}-${CROP_DPI}dpi.jpg`;
          pages.push({ blob: finalBlob, name });
          notify(`Rendering page ${i} / ${totalPages}…`);
        }
      } else if (imgSrc) {
        const canvas = pageRenderRef.current!;
        const rawBlob = await blob2promise(canvas, "image/jpeg", 1.0);
        const patched = patchJpegDpi(new Uint8Array(await rawBlob.arrayBuffer()), CROP_DPI);
        const finalBlob = new Blob([patched], { type: "image/jpeg" });
        const name = `${slug(imgSrc.name || "image")}-${CROP_DPI}dpi.jpg`;
        pages.push({ blob: finalBlob, name });
      }

      if (pages.length === 0) return;

      if (pages.length === 1) {
        // Single page/image — download directly as JPG
        downloadBlob(pages[0].blob, pages[0].name);
        notify(`Saved ${pages[0].name} (${CROP_DPI} DPI, full quality)`);
      } else {
        // Multiple pages — create ZIP
        const zip = new JSZip();
        for (const p of pages) {
          zip.file(p.name, p.blob);
        }
        const zipBlob = await zip.generateAsync({ type: "blob" });
        const zipName = `${slug(pdfName || "pdf")}-all-${totalPages}pages-${CROP_DPI}dpi-${stamp()}.zip`;
        downloadBlob(zipBlob, zipName);
        notify(`Saved ${zipName} (${totalPages} pages × ${CROP_DPI} DPI)`);
      }
    } catch (e) {
      notify(`Export failed: ${String(e)}`, "error");
    } finally {
      setBusy(null);
    }
  };

  const submitPassword = (e: React.FormEvent) => {
    e.preventDefault();
    if (pendingPdf) {
      void openFile(pendingPdf, pdfPassword);
    }
  };

  /* ═══════════════════ HELPERS ═══════════════════ */

  const pxLabel = (s?: Sel) => s ? `${Math.round(s.w)}×${Math.round(s.h)} pt` : "";

  const selColor = (s: Side) => s === "front" ? "#1d5ae6" : "#d97706";

  const stepDone = (s: Side) => !!results[s];
  const stepReady = (s: Side) => !!sides[s] && sides[s]!.w > 4;

  /* ═══════════════════════════════════════════════════════
     JSX
     ═══════════════════════════════════════════════════════ */

  return (
    <div className="flex h-full min-h-0 bg-canvas overflow-hidden" style={{ flexDirection: "column" }}>

      {/* ── TOP TOOLBAR ──────────────────────────────────── */}
      <div className="flex shrink-0 flex-wrap items-center gap-3 border-b border-line bg-white px-4 py-2">

        {/* upload */}
        <button
          className="btn btn-primary"
          onClick={() => fileRef.current?.click()}
        >
          <Upload size={15} />
          {hasDoc ? "Change file" : "Upload PDF or Image"}
        </button>
        <input
          ref={fileRef}
          type="file"
          className="hidden"
          accept="application/pdf,image/jpeg,image/png,image/webp"
          onChange={e => { const f = e.target.files?.[0]; if (f) void openFile(f); e.target.value = ""; }}
        />

        {/* file badge */}
        {hasPdf && (
          <div className="flex items-center gap-2 rounded-lg border border-line bg-[#f5f7ff] px-3 py-1.5">
            <File size={15} className="text-brand" />
            <span className="max-w-[200px] truncate text-[13px] font-semibold text-ink">{pdfName}</span>
            <span className="rounded bg-brand/10 px-1.5 py-0.5 text-[11px] font-bold text-brand">{totalPages}p</span>
          </div>
        )}
        {hasImg && (
          <div className="flex items-center gap-2 rounded-lg border border-line bg-[#f5f7ff] px-3 py-1.5">
            <ImageIcon size={15} className="text-brand" />
            <span className="max-w-[200px] truncate text-[13px] font-semibold text-ink">{imgSrc!.name}</span>
            <span className="rounded bg-brand/10 px-1.5 py-0.5 text-[11px] font-bold text-brand">{imgSrc!.img.naturalWidth}×{imgSrc!.img.naturalHeight}</span>
          </div>
        )}

        {/* pdf page nav */}
        {hasPdf && totalPages > 1 && (
          <div className="flex items-center gap-1 rounded-lg border border-line bg-white px-2 py-1">
            <button
              className="icon-btn h-7 w-7 border-0"
              onClick={() => { setPage(p => Math.max(1, p - 1)); setSides({}); setZoom(null); }}
              disabled={page <= 1}
            >
              <ChevronLeft size={15} />
            </button>
            <span className="num min-w-[52px] text-center text-[13px] font-bold text-ink">
              Page {page} / {totalPages}
            </span>
            <button
              className="icon-btn h-7 w-7 border-0"
              onClick={() => { setPage(p => Math.min(totalPages, p + 1)); setSides({}); setZoom(null); }}
              disabled={page >= totalPages}
            >
              <ChevronRight size={15} />
            </button>
          </div>
        )}

        {/* rotate */}
        {hasDoc && (
          <div className="flex items-center gap-1">
            <button className="icon-btn h-8 w-8" title="Rotate left" onClick={() => setRotation(r => (r + 270) % 360)}><RotateCcw size={15} /></button>
            <button className="icon-btn h-8 w-8" title="Rotate right" onClick={() => setRotation(r => (r + 90) % 360)}><RotateCw size={15} /></button>
          </div>
        )}

        {/* FRONT / BACK switch */}
        {hasDoc && (
          <div className="flex items-center gap-2">
            <span className="text-[13px] font-medium text-muted">Drawing:</span>
            <Seg
              value={active}
              onChange={v => setActive(v as Side)}
              options={[
                {
                  value: "front" as Side,
                  label: (
                    <span className="flex items-center gap-1.5">
                      {stepDone("front") ? <Check size={12} className="text-ok" /> : <span className="h-2 w-2 rounded-full border-2" style={{ borderColor: selColor("front") }} />}
                      <span>FRONT</span>
                    </span>
                  ),
                },
                {
                  value: "back" as Side,
                  label: (
                    <span className="flex items-center gap-1.5">
                      {stepDone("back") ? <Check size={12} className="text-ok" /> : <span className="h-2 w-2 rounded-full border-2" style={{ borderColor: selColor("back") }} />}
                      <span>BACK</span>
                    </span>
                  ),
                },
              ]}
            />
          </div>
        )}

        {/* confirm buttons */}
        {hasDoc && (
          <>
            <button
              className={cn("btn", active === "front" && stepReady("front") ? "btn-primary" : "")}
              onClick={() => void confirmSide("front")}
              disabled={!!busy || !stepReady("front")}
            >
              <Check size={14} />
              {stepDone("front") ? "Re-confirm front" : "Confirm FRONT"}
            </button>
            <button
              className={cn("btn", active === "back" && stepReady("back") ? "btn-primary" : stepDone("front") && !stepDone("back") ? "border-[#f4c37d] bg-[#fff6e8] text-[#a35a00]" : "")}
              onClick={() => void confirmSide("back")}
              disabled={!!busy || !stepReady("back")}
            >
              <Check size={14} />
              {stepDone("back") ? "Re-confirm back" : "Confirm BACK"}
            </button>
        {/* export current page as jpg */}
        <button 
          className="btn btn-sm" 
          title="Download this page as 600 DPI JPG" 
          onClick={() => void downloadPageAsJpg()}
          disabled={!!busy}
        >
          <ImageIcon size={14} />
          <span>This Page → JPG</span>
        </button>

        {/* PDF to JPG — all pages */}
        <button 
          className="btn btn-sm btn-primary" 
          title={`Convert ${hasPdf ? `all ${totalPages} pages` : "image"} to 600 DPI JPG${totalPages > 1 ? " (ZIP)" : ""}`}
          onClick={() => void convertAllPagesToJpg()}
          disabled={!!busy}
        >
          <FileDown size={14} />
          <span>{hasPdf && totalPages > 1 ? `All ${totalPages} Pages → JPG ZIP` : "PDF → JPG (600 DPI)"}</span>
        </button>

        {/* clear current selection */}
        <button className="icon-btn h-9 w-9" title="Clear current selection" onClick={() => setSides(v => ({ ...v, [active]: undefined }))}>
          <Trash2 size={15} />
        </button>
      </>
    )}

        {/* hint for step */}
        {hasDoc && (
          <span className="hidden text-[13px] text-muted xl:block">
            {!stepDone("front") && active === "front" && "→ Draw the FRONT selection on the page below"}
            {!stepDone("front") && active === "back"  && "← Switch to FRONT first"}
            {stepDone("front") && !stepDone("back") && active === "back" && "→ Draw the BACK selection now"}
            {stepDone("front") && stepDone("back") && "✓ Both confirmed — download below"}
          </span>
        )}
      </div>

      {/* ── BODY: thumbnails + stage ─────────────────────── */}
      <div className="flex min-h-0 flex-1">

        {/* PDF page thumbnails sidebar (only for multi-page PDFs) */}
        {hasPdf && totalPages > 1 && (
          <div className="flex w-[110px] shrink-0 flex-col gap-2 overflow-y-auto border-r border-line bg-white p-2 md:w-[130px]">
            <div className="label mb-1 px-1">Pages</div>
            {thumbs.map((t, i) => (
              <button
                key={i}
                onClick={() => { setPage(i + 1); setSides({}); setZoom(null); }}
                className={cn(
                  "relative overflow-hidden rounded-lg border-2 p-0.5 transition-all",
                  page === i + 1
                    ? "border-brand shadow-md shadow-brand/20"
                    : "border-line hover:border-brand/40",
                )}
              >
                <img
                  src={t}
                  alt={`Page ${i + 1}`}
                  className="w-full rounded bg-white object-contain"
                />
                <span className="num absolute bottom-1 right-1 rounded bg-ink/80 px-1 py-0.5 text-[10px] font-bold text-white">
                  {i + 1}
                </span>
                {/* show which sides were selected on this page */}
                <div className="absolute top-1 left-1 flex gap-0.5">
                  {sides.front?.page === i + 1 && <span className="h-2 w-2 rounded-full bg-[#1d5ae6]" />}
                  {sides.back?.page  === i + 1 && <span className="h-2 w-2 rounded-full bg-[#d97706]" />}
                </div>
              </button>
            ))}
          </div>
        )}

        {/* ── MAIN STAGE ──────────────────────────────── */}
        <div className="relative min-h-0 flex-1 bg-[#dadde3]" ref={boxRef}>

          {hasDoc ? (
            <div className="absolute inset-0 flex items-center justify-center overflow-auto p-2">
              <div className="relative select-none">

                {/* rendered page */}
                <canvas
                  ref={canvasRef}
                  className="block bg-white"
                  style={{ boxShadow: "0 2px 8px rgba(15,27,45,.18), 0 20px 48px rgba(15,27,45,.24)" }}
                />

                {/* interaction overlay — coordinates are in PDF points */}
                <div
                  className="absolute inset-0 touch-none"
                  style={{ cursor: "crosshair" }}
                  onPointerDown={onDown}
                  onPointerMove={onMove}
                  onPointerUp={onUp}
                  onPointerCancel={onUp}
                >
                  {/* render both selections */}
                  {(["front", "back"] as Side[]).map(s => {
                    const sel = sides[s]; if (!sel || sel.w < 2) return null;
                    const color = selColor(s);
                    const isActive = s === active;
                    return (
                      <React.Fragment key={s}>
                        {/* dim overlay outside active selection */}
                        {isActive && (
                          <>
                            <div className="pointer-events-none absolute bg-black/40" style={{ left: 0, top: 0, right: 0, height: Math.max(0, sel.y * scale) }} />
                            <div className="pointer-events-none absolute bg-black/40" style={{ left: 0, top: (sel.y + sel.h) * scale, right: 0, bottom: 0 }} />
                            <div className="pointer-events-none absolute bg-black/40" style={{ left: 0, top: sel.y * scale, width: Math.max(0, sel.x * scale), height: sel.h * scale }} />
                            <div className="pointer-events-none absolute bg-black/40" style={{ left: (sel.x + sel.w) * scale, top: sel.y * scale, right: 0, height: sel.h * scale }} />
                          </>
                        )}

                        {/* selection rectangle */}
                        <div
                          className="pointer-events-none absolute rounded-sm"
                          style={{
                            left: sel.x * scale, top: sel.y * scale,
                            width: sel.w * scale, height: sel.h * scale,
                            outline: `3px solid ${color}`,
                            outlineOffset: "-1px",
                            background: isActive ? "transparent" : "rgba(0,0,0,0.08)",
                          }}
                        >
                          {/* label badge */}
                          <span
                            className="absolute -top-7 left-0 flex items-center gap-1 rounded-md px-2 py-1 text-[12px] font-bold uppercase text-white shadow"
                            style={{ background: color }}
                          >
                            {stepDone(s) ? <Check size={12} strokeWidth={3} /> : null}
                            {s} {pxLabel(sel)}
                          </span>
                        </div>

                        {/* corner handles (only on active side) */}
                        {isActive && (["nw", "ne", "sw", "se"] as const).map(h => (
                          <span
                            key={h}
                            data-h={h}
                            className="pointer-events-auto absolute h-5 w-5 rounded-full border-[3px] border-white shadow-lg"
                            style={{
                              background: color,
                              left: sel.x * scale + (h.includes("w") ? -10 : sel.w * scale - 10),
                              top:  sel.y * scale + (h.includes("n") ? -10 : sel.h * scale - 10),
                              cursor: (h === "nw" || h === "se") ? "nwse-resize" : "nesw-resize",
                              zIndex: 10,
                            }}
                          />
                        ))}

                        {/* centre move handle (only on active) */}
                        {isActive && (
                          <span
                            data-h="move"
                            className="pointer-events-auto absolute flex h-9 w-9 items-center justify-center rounded-full border-[3px] border-white shadow-xl"
                            style={{
                              background: color,
                              left: sel.x * scale + sel.w * scale / 2 - 18,
                              top:  sel.y * scale + sel.h * scale / 2 - 18,
                              cursor: "move",
                              zIndex: 10,
                            }}
                          >
                            <Plus size={15} className="text-white" strokeWidth={3} />
                          </span>
                        )}
                      </React.Fragment>
                    );
                  })}
                </div>

                {/* hint when nothing drawn */}
                {!sides.front && !sides.back && !rendering && (
                  <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
                    <div className="rounded-2xl bg-[#0f1b2d]/75 px-8 py-5 text-center shadow-2xl">
                      <div className="text-[18px] font-bold text-white">Draw FRONT selection</div>
                      <div className="mt-1 text-[14px] text-white/70">Click and drag on the page</div>
                    </div>
                  </div>
                )}

                {/* hint after front confirmed */}
                {stepDone("front") && !stepDone("back") && active === "back" && !sides.back && (
                  <div className="pointer-events-none absolute bottom-4 left-1/2 -translate-x-1/2">
                    <div className="rounded-xl bg-amber-500/90 px-4 py-2 text-[14px] font-semibold text-white shadow-lg">
                      FRONT done ✓ — now draw the BACK selection
                    </div>
                  </div>
                )}
              </div>
            </div>
          ) : (
            /* empty drop zone */
            <div
              className="flex h-full items-center justify-center p-6"
              onDragOver={e => e.preventDefault()}
              onDrop={e => { e.preventDefault(); const f = e.dataTransfer.files?.[0]; if (f) void openFile(f); }}
            >
              <div
                className="max-w-[520px] cursor-pointer rounded-2xl border-2 border-dashed border-[#b9c5d8] bg-white p-10 text-center shadow-sm transition-all hover:border-brand hover:bg-wash"
                onClick={() => fileRef.current?.click()}
              >
                <div className="mb-5 flex justify-center gap-6">
                  <div className="grid h-16 w-16 place-items-center rounded-2xl border-2 border-dashed border-brand/40 bg-wash">
                    <File size={32} className="text-brand" strokeWidth={1.4} />
                  </div>
                  <div className="grid h-16 w-16 place-items-center rounded-2xl border-2 border-dashed border-brand/40 bg-wash">
                    <ImageIcon size={32} className="text-brand" strokeWidth={1.4} />
                  </div>
                </div>
                <div className="text-[22px] font-bold text-ink">Upload Aadhaar / ID document</div>
                <p className="mt-3 text-[15px] leading-relaxed text-body">
                  Drop or click to open a <strong>PDF</strong> (Aadhaar e-document) or a scanned <strong>JPG / PNG</strong>.
                  <br />The full page renders here — draw a box around <span className="font-semibold text-brand">FRONT</span>, then <span className="font-semibold text-amber-600">BACK</span>.
                </p>
                <div className="mt-5 flex justify-center gap-3 text-[13px] text-muted">
                  <span className="rounded-lg bg-canvas px-3 py-1.5 font-semibold">PDF</span>
                  <span className="rounded-lg bg-canvas px-3 py-1.5 font-semibold">JPG</span>
                  <span className="rounded-lg bg-canvas px-3 py-1.5 font-semibold">PNG</span>
                  <span className="rounded-lg bg-canvas px-3 py-1.5 font-semibold">WebP</span>
                </div>
              </div>
            </div>
          )}

          {/* rendering spinner */}
          {rendering && (
            <div className="absolute inset-0 z-10 flex items-center justify-center bg-[#dadde3]/70">
              <div className="rounded-xl bg-[#0f1b2d] px-6 py-3 text-center shadow-2xl">
                <div className="num text-[14px] font-semibold text-white">
                  RENDERING PAGE {page}…
                </div>
              </div>
            </div>
          )}

          {/* zoom controls */}
          {hasDoc && (
            <div className="absolute bottom-3 right-3 z-10 flex items-center gap-1 rounded-xl border border-line bg-white/95 p-1 shadow-lg">
              <button className="icon-btn h-8 w-8 border-0" onClick={() => setZoom(z => Math.max(0.2, (z || 1) - 0.15))}><ZoomOut size={15} /></button>
              <button
                className="num h-8 min-w-[58px] rounded-lg px-2 text-center text-[13px] font-bold text-ink hover:bg-wash"
                onClick={() => setZoom(null)}
              >
                {Math.round((zoom || 1) * 100)}%
              </button>
              <button className="icon-btn h-8 w-8 border-0" onClick={() => setZoom(z => Math.min(5, (z || 1) + 0.15))}><ZoomIn size={15} /></button>
              <span className="mx-0.5 h-5 w-px bg-line" />
              <button className="icon-btn h-8 w-8 border-0" title="Fit page" onClick={() => setZoom(null)}><Maximize2 size={15} /></button>
            </div>
          )}

          {/* info badge */}
          {hasDoc && (
            <div className="pointer-events-none absolute bottom-3 left-3 z-10 flex items-center gap-2 rounded-xl bg-[#0f1b2d]/85 px-3 py-2 text-[12px] text-white shadow-lg">
              {hasPdf && <span className="rounded bg-white/15 px-1.5 py-0.5 font-bold">PDF</span>}
              {hasImg && <span className="rounded bg-white/15 px-1.5 py-0.5 font-bold">IMG</span>}
              <span>
                {hasPdf ? `${pageDims.w.toFixed(0)} × ${pageDims.h.toFixed(0)} pt` : `${pageDims.w} × ${pageDims.h} px`}
              </span>
              {sides.front && <span className="rounded bg-[#1d5ae6]/80 px-1.5 py-0.5 font-semibold">F ✓</span>}
              {sides.back  && <span className="rounded bg-amber-500/80 px-1.5 py-0.5 font-semibold">B ✓</span>}
            </div>
          )}
        </div>
      </div>

      {/* ── DOWNLOAD DOCK ──────────────────────────────── */}
      {hasDoc && (
        <div className="shrink-0 border-t-2 border-brand/20 bg-white">
          <button
            className="flex h-[46px] w-full items-center justify-between gap-4 px-5 hover:bg-[#f7f9fc] transition-colors"
            onClick={() => setDockOpen(v => !v)}
          >
            <div className="flex items-center gap-3">
              <span className="text-[14px] font-bold text-ink">
                Download &amp; Print — Front ↑ Back ↓ (Portrait)
              </span>
              <span className={cn("flex items-center gap-1 rounded px-2 py-0.5 text-[12px] font-semibold", hasFront ? "bg-ok/10 text-ok" : "bg-line text-muted")}>
                {hasFront ? <Check size={11} /> : null} Front
              </span>
              <span className={cn("flex items-center gap-1 rounded px-2 py-0.5 text-[12px] font-semibold", hasBack ? "bg-ok/10 text-ok" : "bg-line text-muted")}>
                {hasBack ? <Check size={11} /> : null} Back
              </span>
            </div>
            <div className="flex items-center gap-3" onClick={e => e.stopPropagation()}>
              <Seg value={printDpi} onChange={v => setPrintDpi(v)} options={[300, 450, 600].map(d => ({ value: d, label: `${d}` }))} />
              <ChevronDown size={16} className={cn("text-muted transition-transform", dockOpen && "rotate-180")} />
            </div>
          </button>

          {dockOpen && (
            <div className="border-t border-line2 px-4 pb-4 pt-3">
              {!hasFront && (
                <div className="mb-3">
                  <Notice kind="warn">Confirm the FRONT selection before downloading.</Notice>
                </div>
              )}
              {/* side cards */}
              <div className="flex flex-wrap gap-3 mb-3">
                {(["front", "back"] as Side[]).map(s => {
                  const r = results[s];
                  const color = selColor(s);
                  return (
                    <div
                      key={s}
                      className="flex min-w-[240px] flex-1 items-stretch gap-3 rounded-xl border-2 p-3"
                      style={{ borderColor: r ? (s === "front" ? "#bfe3d3" : "#fde68a") : "#e3e7ed", background: r ? (s === "front" ? "#f0faf6" : "#fffbeb") : "#fafbfd" }}
                    >
                      <div className="grid h-[90px] w-[120px] shrink-0 place-items-center overflow-hidden rounded-lg border border-line bg-white">
                        {r
                          ? <img src={r.url} alt={s} className="max-h-full max-w-full object-contain" />
                          : (
                            <div className="text-center px-2">
                              <div className="text-[11px] text-muted leading-snug">
                                {sides[s] ? "Selection drawn\nPress Confirm" : `No ${s} crop`}
                              </div>
                            </div>
                          )}
                      </div>
                      <div className="flex min-w-0 flex-1 flex-col">
                        <div className="flex items-center gap-1.5">
                          <span className="h-2.5 w-2.5 rounded-full" style={{ background: color }} />
                          <span className="text-[14px] font-bold capitalize" style={{ color }}>{s} side</span>
                          {r && <Check size={13} className="text-ok" />}
                        </div>
                        <div className="mt-0.5 text-[12px] text-muted">
                          {r ? `${r.w} × ${r.h} px · page ${r.page}` : "Not confirmed yet"}
                        </div>
                        <div className="mt-auto flex flex-wrap gap-1.5 pt-2">
                          {r ? (
                            <>
                              <button className="btn btn-sm btn-primary" disabled={!!busy} onClick={async () => {
                                const img = await loadImage(r.url);
                                const c = document.createElement("canvas"); c.width = img.naturalWidth; c.height = img.naturalHeight;
                                c.getContext("2d")!.drawImage(img, 0, 0);
                                const b = await blob2promise(c, "image/jpeg", 0.95);
                                downloadBlob(new Blob([patchJpegDpi(new Uint8Array(await b.arrayBuffer()), CROP_DPI)], { type: "image/jpeg" }), `id-${s}-${stamp()}.jpg`);
                                notify(`Saved ${s}.jpg`);
                              }}>
                                <FileDown size={12} /> JPG
                              </button>
                              <button className="btn btn-sm" disabled={!!busy} onClick={async () => {
                                const img = await loadImage(r.url);
                                const c = document.createElement("canvas"); c.width = img.naturalWidth; c.height = img.naturalHeight;
                                c.getContext("2d")!.drawImage(img, 0, 0);
                                const b = await blob2promise(c, "image/png");
                                downloadBlob(new Blob([patchPngDpi(new Uint8Array(await b.arrayBuffer()), CROP_DPI)], { type: "image/png" }), `id-${s}-${stamp()}.png`);
                                notify(`Saved ${s}.png`);
                              }}>
                                <FileImage size={12} /> PNG
                              </button>
                            </>
                          ) : (
                            <button className="btn btn-sm btn-primary" disabled={!!busy || !sides[s]} onClick={() => void confirmSide(s)}>
                              <Check size={12} /> Confirm {s}
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* stacked print panel */}
              <div className="rounded-xl border-2 border-brand/30 bg-[#f0f4ff] p-4">
                <div className="mb-1 text-[15px] font-bold text-ink">Print Stacked — Front on top · Back below</div>
                <div className="mb-3 text-[13px] text-body">Output fits your glossy photo paper exactly</div>
                <div className="flex flex-wrap gap-3">
                  {([{ k: "4x6", l: "4×6 in (10×15 cm)" }, { k: "4x5", l: "4×5 in (10×12.7 cm)" }] as const).map(p => (
                    <div key={p.k} className="min-w-[260px] flex-1 rounded-xl border border-line bg-white p-3">
                      <div className="mb-2 text-[14px] font-bold text-ink">{p.l}</div>
                      <div className="num mb-2 text-[12px] text-muted">
                        {ID_PAPERS[p.k].w * printDpi} × {ID_PAPERS[p.k].h * printDpi} px @ {printDpi} DPI
                      </div>
                      <div className="flex flex-wrap gap-2">
                        <button className="btn btn-primary flex-1" onClick={() => void exportStacked("jpg", p.k)} disabled={!hasFront || !!busy}>
                          <FileDown size={14} /> JPG
                        </button>
                        <button className="btn flex-1" onClick={() => void exportStacked("png", p.k)} disabled={!hasFront || !!busy}>
                          <FileImage size={14} /> PNG
                        </button>
                        <button className="btn btn-sm" onClick={() => void printStacked(p.k)} disabled={!hasFront || !!busy}>
                          <Printer size={13} /> Print
                        </button>
                        <button className="btn btn-sm" onClick={() => void showPreview(p.k)} disabled={!hasFront || !!busy}>
                          Preview
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
                <div className="mt-3 text-[12px] text-muted">
                  Set printer to <strong>100% / Actual size</strong>, no scaling. PDF points are converted to inches exactly.
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ── PREVIEW MODAL ─────────────────────────────── */}
      {previewOpen && previewUrl && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0f1b2d]/60 p-4" onClick={() => setPreviewOpen(false)}>
          <div className="card w-full max-w-[400px] overflow-hidden" onClick={e => e.stopPropagation()}>
            <div className="border-b border-line p-4 font-bold">{previewPaper} Print Preview</div>
            <div className="bg-[#dadde3] p-4">
              <img src={previewUrl} className="mx-auto max-h-[60vh] rounded shadow-xl" />
            </div>
            <div className="flex gap-2 border-t border-line p-4">
              <button className="btn flex-1" onClick={() => setPreviewOpen(false)}>Close</button>
              <button className="btn btn-primary flex-1" onClick={() => void printStacked(previewPaper)} disabled={!!busy}>
                <Printer size={14} /> Print Now
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── PASSWORD MODAL ─────────────────────────────── */}
      {showPassModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0f1b2d]/80 p-4 backdrop-blur-sm">
          <div className="card w-full max-w-[360px] overflow-hidden shadow-2xl">
            <form onSubmit={submitPassword}>
              <div className="border-b border-line p-5 text-center">
                <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-brand/10 text-brand">
                  <Lock size={24} />
                </div>
                <h3 className="text-[17px] font-bold text-ink">Password Protected PDF</h3>
                <p className="mt-1 text-[13px] text-muted">Aadhaar PDFs usually need a password (e.g. SOLA2004)</p>
              </div>
              <div className="p-5">
                <input
                  autoFocus
                  type="password"
                  className="field h-11 w-full text-center text-[18px] tracking-[0.2em]"
                  placeholder="••••••••"
                  value={pdfPassword}
                  onChange={e => setPdfPassword(e.target.value)}
                />
              </div>
              <div className="flex gap-2 border-t border-line bg-[#fcfdfe] p-4">
                <button 
                  type="button" 
                  className="btn flex-1" 
                  onClick={() => { setShowPassModal(false); setPendingPdf(null); }}
                >
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary flex-1">
                  Open PDF
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
