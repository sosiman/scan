/* Pantalla de cámara en vivo: visor getUserMedia, cambio de cámara, linterna,
 * cuadrícula de tercios, nivel de inclinación y modos de disparo
 * (single / batch / dni) con fallbacks de galería e importación.
 *
 * FLUJO DE CAPTURA (fix "al tomar la foto no escanea nada"):
 *  1. El obturador captura el frame a la MÁXIMA resolución disponible
 *     (ImageCapture.takePhoto() sobre el track, con fallback a grabFrame()
 *     y al fotograma nativo del <video> — el visor ya se abre con la escalera
 *     de máxima resolución de cameraStream.ts).
 *  2. Se crea el documento (si no venía uno) y la página raw.
 *  3. Se ejecuta autoProcessRawPages (detectar bordes + warp + filtro) y se
 *     marca el filtro automático de escaneo ("Escaneo Color").
 *  4. Enrutado: modo single → directo al documento; lote/DNI → cola de
 *     recorte (startCropQueue) con las esquinas YA detectadas (CropScreen
 *     reutiliza page.corners y no re-detecta).
 *
 * UI táctil grande y colorida: HUD superior con píldoras de 56 px de colores
 * vivos, dock inferior con pestañas de modo grandes por color, tile de galería
 * violeta, obturador XL con anillo neón pulsante y CTA "Terminar (n)" ámbar.
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ReactNode
} from 'react';
import CameraViewport from './CameraViewport';
import DetectionOverlay from './DetectionOverlay';
import { TiltBubble } from './TiltBubble';
import { applyContinuousFocus, openBestCamera, triggerFocus } from './cameraStream';
import { captureFrame, processShot, composeVertical } from './cameraUtils';
import { addRawPage, createDoc, touchDoc, updatePage } from '../../lib/db';
import { autoProcessRawPages } from '../../lib/detectClient';
import { makeThumb } from '../../lib/filtersClient';
import { useStore } from '../../lib/store';
import { t } from '../../lib/i18n';
import type { FilterId } from '../../types';

type Mode = 'single' | 'batch' | 'dni';

interface Shot {
  blob: Blob;
  width: number;
  height: number;
}

/* Textos locales de esta pantalla (src/lib/i18n.ts tiene agente dueño: los
 * nuevos literales se definen aquí, como ya hacían los banners previos). */
const STR = {
  processing: 'Detectando documento y recortando…',
  noOtherCameras: 'No hay otras cámaras disponibles',
  noImages: 'No se ha seleccionado ninguna imagen válida'
};

/** Filtro automático aplicado a las capturas (preset por defecto "Escaneo Color"). */
const AUTO_FILTER: FilterId = 'original'; // sin filtro automático: la foto sale tal cual

/* Keyframes locales de la pantalla (no se toca CSS compartido): anillo del
 * obturador, flash del disparo y entrada del banner de detección. */
const CAMERA_KEYFRAMES = `
@keyframes pulseRing {
  0%, 100% { box-shadow: 0 0 10px 2px rgba(125, 255, 162, 0.25); border-color: rgba(125, 255, 162, 0.4); }
  50% { box-shadow: 0 0 30px 8px rgba(125, 255, 162, 0.6); border-color: rgba(125, 255, 162, 0.95); }
}
@keyframes flashOut {
  from { opacity: 0.85; }
  to { opacity: 0; }
}
@keyframes bannerIn {
  from { opacity: 0; transform: translateY(-4px); }
  to { opacity: 1; transform: translateY(0); }
}
`;

interface PhotoCapabilitiesLike {
  imageWidth?: { max?: number };
  imageHeight?: { max?: number };
}

interface ImageCaptureLike {
  getPhotoCapabilities?: () => Promise<PhotoCapabilitiesLike>;
  takePhoto?: (photoSettings?: { imageWidth?: number; imageHeight?: number }) => Promise<Blob>;
  grabFrame?: () => Promise<ImageBitmap>;
}

/**
 * Captura a la MÁXIMA resolución disponible: ImageCapture.takePhoto() con la
 * máxima resolución de getPhotoCapabilities() lee el sensor completo en modo
 * foto real (evita el frame de vídeo comprimido), con fallback a takePhoto()
 * sin ajustes, grabFrame() y al fotograma nativo del visor.
 */
async function captureMaxResolution(
  video: HTMLVideoElement,
  track: MediaStreamTrack | null
): Promise<Blob> {
  const IC = (
    window as unknown as { ImageCapture?: new (t: MediaStreamTrack) => ImageCaptureLike }
  ).ImageCapture;
  if (IC && track) {
    try {
      const ic = new IC(track);
      if (typeof ic.takePhoto === 'function') {
        if (typeof ic.getPhotoCapabilities === 'function') {
          try {
            const pc = await ic.getPhotoCapabilities();
            const maxW = pc?.imageWidth?.max;
            const maxH = pc?.imageHeight?.max;
            if (maxW && maxH) {
              const hiRes = await ic.takePhoto({ imageWidth: maxW, imageHeight: maxH });
              if (hiRes && hiRes.size > 0) return hiRes;
            }
          } catch {
            /* intentar takePhoto() sin photoSettings */
          }
        }
        const photo = await ic.takePhoto();
        if (photo && photo.size > 0) return photo;
      }
    } catch {
      /* WebView sin takePhoto: probar grabFrame */
    }
    try {
      const ic = new IC(track);
      if (typeof ic.grabFrame === 'function') {
        const bmp = await ic.grabFrame();
        try {
          if (bmp && bmp.width > 0 && bmp.height > 0) {
            const canvas = document.createElement('canvas');
            canvas.width = bmp.width;
            canvas.height = bmp.height;
            const ctx = canvas.getContext('2d');
            if (ctx) {
              ctx.drawImage(bmp, 0, 0);
              const blob = await new Promise<Blob | null>((res) =>
                canvas.toBlob((b) => res(b), 'image/jpeg', 0.97)
              );
              if (blob) return blob;
            }
          }
        } finally {
          bmp.close();
        }
      }
    } catch {
      /* fallback al fotograma del <video> */
    }
  }
  return captureFrame(video, track);
}

/** Espera (hasta timeoutMs) a que el <video> entregue fotogramas reales. */
async function waitForVideo(video: HTMLVideoElement, timeoutMs = 2500): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) return;
    await new Promise((r) => setTimeout(r, 60));
  }
}

export default function CameraScreen() {
  const docId = useStore((s) => (s.screen.name === 'camera' ? s.screen.docId : undefined));

  const [mode, setMode] = useState<Mode>('single');
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [failed, setFailed] = useState(false);
  const [grid, setGrid] = useState(false);
  const [torchOn, setTorchOn] = useState(false);
  const [torchSupported, setTorchSupported] = useState(false);
  const [busy, setBusy] = useState(false);
  const [count, setCount] = useState(0);
  const [dniFront, setDniFront] = useState<Shot | null>(null);
  const [dragOver, setDragOver] = useState(false);
  /* UI: detección viva (banner) y flash del disparo. */
  const [docDetected, setDocDetected] = useState(false);
  const [flashing, setFlashing] = useState(false);
  const [banner, setBanner] = useState<string | null>(null);

  const videoRef = useRef<HTMLVideoElement>(null);
  const trackRef = useRef<MediaStreamTrack | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const idsRef = useRef<string[]>([]);
  const activeDocIdRef = useRef<string | undefined>(docId);
  const aliveRef = useRef(true);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const flashTimerRef = useRef(0);

  const startStream = useCallback(async () => {
    setFailed(false);
    setTorchSupported(false);
    setTorchOn(false);
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('getUserMedia no disponible');
      // Máxima resolución disponible con escalera 4K → Full HD → facingMode.
      const opened = await openBestCamera({ alive: aliveRef });
      if (!aliveRef.current) {
        opened.stream.getTracks().forEach((tr) => tr.stop());
        return;
      }
      streamRef.current = opened.stream;
      trackRef.current = opened.track;
      const caps = opened.track?.getCapabilities?.() as unknown as
        | Record<string, unknown>
        | undefined;
      setTorchSupported(Boolean(caps && 'torch' in caps));
      void applyContinuousFocus(opened.track);
      setStream(opened.stream);
    } catch {
      setFailed(true);
      useStore.getState().toast(t('camera.permission'), 'error');
    }
  }, []);

  const stopStream = useCallback(() => {
    streamRef.current?.getTracks().forEach((tr) => tr.stop());
    streamRef.current = null;
    trackRef.current = null;
    setStream(null);
    setTorchSupported(false);
    setTorchOn(false);
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    void startStream();
    return () => {
      aliveRef.current = false;
      window.clearTimeout(flashTimerRef.current);
      stopStream();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const toggleTorch = useCallback(async () => {
    const track = trackRef.current;
    if (!track) return;
    const next = !torchOn;
    try {
      await track.applyConstraints({ advanced: [{ torch: next }] } as unknown as MediaTrackConstraints);
      setTorchOn(next);
    } catch {
      useStore.getState().toast(t('camera.flash'), 'error');
    }
  }, [torchOn]);

  const switchCamera = useCallback(async () => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    setBusy(true);
    try {
      const devices = await navigator.mediaDevices.enumerateDevices().catch(
        () => [] as MediaDeviceInfo[]
      );
      const videoinputs = devices.filter((d) => d.kind === 'videoinput');
      if (videoinputs.length <= 1) {
        useStore.getState().toast(STR.noOtherCameras, 'info');
        return;
      }
      const currentId = trackRef.current?.getSettings().deviceId;
      const idx = videoinputs.findIndex((d) => d.deviceId === currentId);
      const next = videoinputs[(idx + 1) % videoinputs.length];
      stopStream();
      // Misma escalera de resolución, fijando la cámara elegida.
      const opened = await openBestCamera({ deviceId: next.deviceId, alive: aliveRef });
      if (!aliveRef.current) {
        opened.stream.getTracks().forEach((tr) => tr.stop());
        return;
      }
      streamRef.current = opened.stream;
      trackRef.current = opened.track;
      const caps = opened.track?.getCapabilities?.() as unknown as
        | Record<string, unknown>
        | undefined;
      setTorchSupported(Boolean(caps && 'torch' in caps));
      setTorchOn(false);
      void applyContinuousFocus(opened.track);
      setStream(opened.stream);
    } catch {
      setFailed(true);
      useStore.getState().toast(t('camera.permission'), 'error');
    } finally {
      setBusy(false);
    }
  }, []);

  function ensureDoc(): Promise<string> {
    if (activeDocIdRef.current) return Promise.resolve(activeDocIdRef.current);
    if (docId) {
      activeDocIdRef.current = docId;
      return Promise.resolve(docId);
    }
    const fecha = new Date().toLocaleDateString('es-ES', {
      day: 'numeric',
      month: 'short',
      year: 'numeric'
    });
    return createDoc(`Escaneo ${fecha}`).then((d) => {
      activeDocIdRef.current = d.id;
      return d.id;
    });
  }

  /**
   * Procesa las páginas recién capturadas (autoProcessRawPages: detectar bordes +
   * warp de perspectiva + filtro) y enruta el resultado:
   *  - modo single → directo al documento (navega a 'doc');
   *  - lote / DNI → cola de recorte (startCropQueue) con las esquinas YA
   *    detectadas: CropScreen lee page.corners y no vuelve a detectar.
   * Además marca el filtro automático de escaneo en cada página.
   */
  const processAndRoute = useCallback(
    async (pageIds: string[]) => {
      const ids = [...pageIds];
      if (ids.length === 0) return;
      const targetDocId = activeDocIdRef.current ?? docId;
      setBanner(STR.processing);
      setBusy(true);
      try {
        // detectar + warp + estado 'ready' (misma tubería que Library/DocEditor)
        await autoProcessRawPages(ids);
        // Filtro automático por defecto en las capturas de cámara
        for (const id of ids) {
          try {
            await updatePage(id, { filterId: AUTO_FILTER });
          } catch {
            /* el filtro es un extra: nunca bloquea el flujo */
          }
        }
        if (!targetDocId) {
          useStore.getState().navigate({ name: 'library' });
          return;
        }
        // Siempre abrir el editor de recorte con las esquinas detectadas: permite
        // confirmar/ajustar en 1 toque y enderezar el papel (evita fotos torcidas).
        useStore.getState().startCropQueue(ids);
      } catch {
        useStore.getState().toast(t('common.error'), 'error');
        // Aunque falle el auto-proceso las páginas existen: abrir recorte manual
        if (targetDocId) {
          useStore.getState().startCropQueue(ids);
        } else {
          useStore.getState().navigate({ name: 'library' });
        }
      } finally {
        setBanner(null);
        setBusy(false);
      }
    },
    [mode, docId]
  );

  /** Terminar (lote/DNI/importación): procesa todas las páginas pendientes y enruta. */
  const finishSession = useCallback(async () => {
    const pageIds = [...idsRef.current];
    idsRef.current = [];
    setCount(0);
    await processAndRoute(pageIds);
  }, [processAndRoute]);

  /** Captura 1 foto (single): captura a máxima resolución, crea doc/página,
   *  procesa (detectar + warp + filtro) y va directo al documento. */
  const captureOnce = useCallback(async () => {
    const video = videoRef.current;
    if (!video || busy) return;
    setBusy(true);
    try {
      await waitForVideo(video);
      if (await triggerFocus(trackRef.current)) {
        await new Promise((r) => setTimeout(r, 220));
      }
      const raw = await captureMaxResolution(video, trackRef.current);
      const shot = await processShot(raw);
      const finalDocId = docId ?? (await ensureDoc());
      activeDocIdRef.current = finalDocId;
      const page = await addRawPage(finalDocId, shot.blob, shot.width, shot.height);
      idsRef.current = [page.id];
      setCount(1);
      await processAndRoute([page.id]);
    } catch {
      useStore.getState().toast(t('common.error'), 'error');
    } finally {
      setBusy(false);
    }
  }, [busy, docId, processAndRoute]);

  /** Lote: captura continua a máxima resolución; el usuario decide cuándo terminar. */
  const captureBatch = useCallback(async () => {
    const video = videoRef.current;
    if (!video || busy) return;
    setBusy(true);
    try {
      await waitForVideo(video);
      if (await triggerFocus(trackRef.current)) {
        await new Promise((r) => setTimeout(r, 220));
      }
      const raw = await captureMaxResolution(video, trackRef.current);
      const shot = await processShot(raw);
      const finalDocId = docId ?? (await ensureDoc());
      activeDocIdRef.current = finalDocId;
      const page = await addRawPage(finalDocId, shot.blob, shot.width, shot.height);
      idsRef.current = [...idsRef.current, page.id];
      setCount((c) => c + 1);
    } catch {
      useStore.getState().toast(t('common.error'), 'error');
    } finally {
      setBusy(false);
    }
  }, [busy, docId]);

  /** DNI: 1ª pulsación captura el frente; 2ª el reverso, se componen en 1 página,
   *  se procesa y se envía a la cola de recorte. */
  const captureDni = useCallback(async () => {
    const video = videoRef.current;
    if (!video || busy) return;
    setBusy(true);
    try {
      await waitForVideo(video);
      if (await triggerFocus(trackRef.current)) {
        await new Promise((r) => setTimeout(r, 220));
      }
      const raw = await captureMaxResolution(video, trackRef.current);
      const shot = await processShot(raw);
      if (!dniFront) {
        setDniFront(shot);
        setBanner(t('camera.dniSecondSide'));
        return;
      }
      // La hoja DNI ya está compuesta (2 caras centradas en A4 vertical):
      // NO pasa por detección/warp automático, que recortaba solo una cara y
      // degradaba la imagen. Se marca 'ready' directa y se abre el documento.
      const composed = await composeVertical([dniFront.blob, shot.blob]);
      const final = await processShot(composed);
      const finalDocId = docId ?? (await ensureDoc());
      activeDocIdRef.current = finalDocId;
      const page = await addRawPage(finalDocId, final.blob, final.width, final.height);
      const thumb = await makeThumb({ blob: final.blob, maxDim: 1200, quality: 0.9 });
      await updatePage(page.id, {
        processedBlob: final.blob,
        processedWidth: final.width,
        processedHeight: final.height,
        thumbBlob: thumb.blob,
        filterId: AUTO_FILTER,
        status: 'ready'
      });
      await touchDoc(finalDocId);
      idsRef.current = [...idsRef.current, page.id];
      setCount((c) => c + 1);
      setDniFront(null);
      setBanner(null);
      useStore.getState().navigate({ name: 'doc', docId: finalDocId });
    } catch {
      useStore.getState().toast(t('common.error'), 'error');
    } finally {
      setBusy(false);
    }
  }, [busy, dniFront, docId]);

  /** Fallback: importar ficheros (galería, arrastrar y soltar). */
  const importFiles = useCallback(
    async (files: File[]) => {
      const imgs = files.filter((f) => f.type.startsWith('image/'));
      if (imgs.length === 0) {
        useStore.getState().toast(STR.noImages, 'info');
        return;
      }
      setBusy(true);
      try {
        const newIds: string[] = [];
        for (const file of imgs) {
          const shot = await processShot(file);
          const finalDocId = docId ?? (await ensureDoc());
          activeDocIdRef.current = finalDocId;
          const page = await addRawPage(finalDocId, shot.blob, shot.width, shot.height);
          idsRef.current = [...idsRef.current, page.id];
          newIds.push(page.id);
          setCount((c) => c + 1);
        }
        await processAndRoute(newIds);
      } catch {
        useStore.getState().toast(t('common.error'), 'error');
      } finally {
        setBusy(false);
      }
    },
    [docId, processAndRoute]
  );

  const openPicker = useCallback((withCapture: boolean) => {
    const input = fileInputRef.current;
    if (!input) return;
    if (withCapture) input.setAttribute('capture', 'environment');
    else input.removeAttribute('capture');
    input.click();
  }, []);

  const onFilesPicked = useCallback(
    (e: ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(e.target.files ?? []);
      e.target.value = '';
      void importFiles(files);
    },
    [importFiles]
  );

  const shoot = useCallback(() => {
    if (mode === 'single') void captureOnce();
    else if (mode === 'batch') void captureBatch();
    else void captureDni();
    // Flash táctil del disparo (feedback visual).
    setFlashing(true);
    window.clearTimeout(flashTimerRef.current);
    flashTimerRef.current = window.setTimeout(() => setFlashing(false), 320);
  }, [mode, captureOnce, captureBatch, captureDni]);

  /* ---------- Render ---------- */

  if (failed) {
    return (
      <div
        className={`flex min-h-dvh flex-col items-center justify-center gap-6 bg-surface p-6 text-center ${
          dragOver ? 'border-2 border-dashed border-accent' : ''
        }`}
        onDragOver={(e) => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragOver(false);
          void importFiles(Array.from(e.dataTransfer.files));
        }}
      >
        <p className="max-w-md text-sm text-zinc-300">{t('camera.permission')}</p>
        {count > 0 && (
          <button
            type="button"
            onClick={finishSession}
            className="flex h-14 items-center gap-2 rounded-2xl bg-gradient-to-r from-amber-400 to-orange-500 px-6 text-base font-extrabold text-zinc-950 shadow-[0_6px_20px_rgba(245,158,11,0.45)] active:scale-95"
          >
            {t('camera.finish', { n: count })}
            <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="2.5">
              <path d="M9 5l7 7-7 7" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        )}
        <div className="flex flex-wrap items-center justify-center gap-3">
          <button
            type="button"
            onClick={() => openPicker(false)}
            className="flex h-14 items-center gap-2 rounded-2xl bg-gradient-to-r from-violet-500 to-fuchsia-600 px-6 text-base font-bold text-white shadow-[0_6px_18px_rgba(168,85,247,0.45)] active:scale-95"
          >
            <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="2">
              <rect x="3" y="3" width="18" height="18" rx="3" />
              <circle cx="8.5" cy="8.5" r="1.5" />
              <path d="M21 15l-5-5L5 21" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            {t('camera.gallery')}
          </button>
          <button
            type="button"
            onClick={() => openPicker(true)}
            className="flex h-14 items-center gap-2 rounded-2xl bg-gradient-to-r from-emerald-400 to-green-600 px-6 text-base font-bold text-zinc-950 shadow-[0_6px_18px_rgba(52,211,153,0.4)] active:scale-95"
          >
            <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="2.2">
              <path d="M12 3v12m0-12l-4 4m4-4l4 4" strokeLinecap="round" strokeLinejoin="round" />
              <path d="M4 17v2a2 2 0 002 2h12a2 2 0 002-2v-2" strokeLinecap="round" />
            </svg>
            {t('library.import')}
          </button>
        </div>
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          multiple
          className="hidden"
          onChange={onFilesPicked}
        />
      </div>
    );
  }

  /* Pestañas de modo: grandes (≥56 px), icono + texto y color vivo por modo. */
  const MODES: { id: Mode; label: string; activeClass: string; icon: ReactNode }[] = [
    {
      id: 'single',
      label: t('camera.single'),
      activeClass: 'border-cyan-300 bg-accent text-zinc-950 shadow-neon',
      icon: (
        <svg viewBox="0 0 24 24" className="h-5 w-5 shrink-0" fill="none" stroke="currentColor" strokeWidth="2.2">
          <path d="M14 3H7a2 2 0 00-2 2v14a2 2 0 002 2h10a2 2 0 002-2V8z" strokeLinejoin="round" />
          <path d="M14 3v5h5" strokeLinejoin="round" />
        </svg>
      )
    },
    {
      id: 'batch',
      label: t('camera.batch'),
      activeClass: 'border-green-200 bg-neon-green text-[#06281a] shadow-neonGreen',
      icon: (
        <svg viewBox="0 0 24 24" className="h-5 w-5 shrink-0" fill="none" stroke="currentColor" strokeWidth="2.2">
          <rect x="8" y="8" width="13" height="13" rx="2" />
          <path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1" strokeLinecap="round" />
        </svg>
      )
    },
    {
      id: 'dni',
      label: t('camera.dni'),
      activeClass: 'border-amber-200 bg-neon-amber text-zinc-950 shadow-[0_0_16px_rgba(255,176,104,0.55)]',
      icon: (
        <svg viewBox="0 0 24 24" className="h-5 w-5 shrink-0" fill="none" stroke="currentColor" strokeWidth="2.2">
          <rect x="2.5" y="5" width="19" height="14" rx="2.5" />
          <circle cx="8.5" cy="11" r="2" />
          <path d="M5.5 16c.6-1.6 1.7-2.4 3-2.4s2.4.8 3 2.4M14 9.5h5M14 13h5" strokeLinecap="round" />
        </svg>
      )
    }
  ];

  return (
    <div
      className={`relative flex h-dvh flex-col overflow-hidden bg-black ${
        dragOver ? 'ring-2 ring-inset ring-accent' : ''
      }`}
      onDragOver={(e) => {
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragOver(false);
        void importFiles(Array.from(e.dataTransfer.files));
      }}
    >
      <style>{CAMERA_KEYFRAMES}</style>

      <CameraViewport
        stream={stream}
        videoRef={videoRef}
        grid={grid}
        banner={banner}
        onTapFocus={(pt) => {
          void triggerFocus(trackRef.current, pt);
        }}
      >
        {/* Vista previa en vivo del documento detectado (no bloquea toques).
            Avisa del estado de detección para el banner superior. */}
        {stream && !busy && (
          <DetectionOverlay videoRef={videoRef} active onVisibleChange={setDocDetected} />
        )}

        {/* (1) HUD superior flotante: botones/píldoras de 56 px con color vivo. */}
        <div className="absolute inset-x-0 top-0 z-30 flex items-start justify-between gap-2 p-3 pt-[max(0.75rem,env(safe-area-inset-top))]">
          <button
            type="button"
            aria-label={t('common.close')}
            onClick={() => useStore.getState().back()}
            className="flex h-14 w-14 shrink-0 items-center justify-center rounded-full border-2 border-white/10 bg-zinc-900/70 text-white shadow-lg backdrop-blur-md transition-transform active:scale-95"
          >
            <svg viewBox="0 0 24 24" className="h-6 w-6" fill="none" stroke="currentColor" strokeWidth="2.4">
              <path d="M6 18L18 6M6 6l12 12" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>

          <div className="flex items-center gap-2">
            {torchSupported && (
              <button
                type="button"
                aria-label={t('camera.flash')}
                aria-pressed={torchOn}
                onClick={() => void toggleTorch()}
                className={`flex h-14 items-center gap-2 rounded-full border-2 px-4 shadow-lg backdrop-blur-md transition-transform active:scale-95 ${
                  torchOn
                    ? 'border-neon-amber bg-neon-amber text-zinc-950 shadow-[0_0_18px_rgba(255,176,104,0.6)]'
                    : 'border-white/10 bg-zinc-900/70 text-neon-amber'
                }`}
              >
                <svg viewBox="0 0 24 24" className="h-5 w-5 fill-current">
                  <path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z" />
                </svg>
                <span className="text-xs font-extrabold uppercase tracking-wider">
                  {t('camera.flash')}
                </span>
              </button>
            )}

            <button
              type="button"
              aria-label={t('camera.grid')}
              aria-pressed={grid}
              onClick={() => setGrid((g) => !g)}
              className={`flex h-14 w-14 items-center justify-center rounded-full border-2 shadow-lg backdrop-blur-md transition-transform active:scale-95 ${
                grid
                  ? 'border-accent bg-accent text-zinc-950 shadow-neon'
                  : 'border-white/10 bg-zinc-900/70 text-accent'
              }`}
            >
              <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="2.2">
                <path d="M4 4h16v16H4V4zm5 0v16m6-16v16M4 9h16M4 15h16" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>

            <button
              type="button"
              aria-label={t('camera.switchCam')}
              disabled={busy}
              onClick={() => void switchCamera()}
              className="flex h-14 w-14 items-center justify-center rounded-full border-2 border-white/10 bg-zinc-900/70 text-violet-300 shadow-lg backdrop-blur-md transition-transform active:scale-95 disabled:opacity-40"
            >
              <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="2.2">
                <path d="M4 8a8 8 0 0114-3M20 16a8 8 0 01-14 3" strokeLinecap="round" />
                <path d="M18 3v4h-4M6 21v-4h4" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>

            {/* Nivel de inclinación: píldora mono (verde nivelado / ámbar). */}
            <TiltBubble />
          </div>
        </div>

        {/* (2) Banner "Documento detectado" (estado del DetectionOverlay)
               + contador de lote. El banner del modo DNI (instrucción)
               tiene prioridad y lo muestra CameraViewport. */}
        {!banner && (
          <div className="pointer-events-none absolute inset-x-0 top-[calc(5.25rem+env(safe-area-inset-top))] z-20 flex flex-col items-center gap-2 px-4">
            {docDetected && (
              <div className="flex items-center gap-2 rounded-full border border-neon-green/40 bg-obsidian-raised/80 py-2 pl-3 pr-4 shadow-lg shadow-emerald-950/40 backdrop-blur-md [animation:bannerIn_0.25s_ease-out]">
                <span className="relative flex h-2 w-2">
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-neon-green opacity-75" />
                  <span className="relative inline-flex h-2 w-2 rounded-full bg-neon-green" />
                </span>
                <svg viewBox="0 0 24 24" className="h-4 w-4 text-neon-green" fill="none" stroke="currentColor" strokeWidth="2.5">
                  <path d="M5 13l4 4L19 7" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                <span className="text-xs font-semibold tracking-wide text-emerald-100">
                  Documento detectado
                </span>
              </div>
            )}
            {mode === 'batch' && count > 0 && (
              <div className="rounded-full border border-white/10 bg-zinc-900/70 px-4 py-1.5 font-mono text-xs tracking-wider text-zinc-100 backdrop-blur-md">
                {t('library.pages', { n: count })}
              </div>
            )}
          </div>
        )}

        {/* (3) Dock inferior táctil: pestañas de modo grandes por color,
               tile de galería violeta, obturador XL neón y "Terminar (n)". */}
        <footer className="absolute inset-x-0 bottom-0 z-30 rounded-t-[2.5rem] border-t-2 border-neon-green/25 bg-gradient-to-t from-black via-obsidian/95 to-obsidian/85 pb-[max(1rem,env(safe-area-inset-bottom))] pt-4 shadow-[0_-16px_44px_rgba(0,210,255,0.16)] backdrop-blur-xl">
          {/* Pestañas de modo (visibles mientras no hay capturas pendientes). */}
          {count === 0 && (
            <nav className="mb-4 flex items-stretch justify-center gap-2 px-3" aria-label={t('camera.title')}>
              {MODES.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => setMode(m.id)}
                  aria-pressed={mode === m.id}
                  className={`flex min-h-[56px] flex-1 items-center justify-center gap-2 rounded-2xl border-2 px-3 text-sm font-extrabold tracking-wide transition-all active:scale-95 sm:flex-none sm:px-6 ${
                    mode === m.id
                      ? m.activeClass
                      : 'border-white/10 bg-white/5 text-white/60 hover:bg-white/10 hover:text-white'
                  }`}
                >
                  {m.icon}
                  {m.label}
                </button>
              ))}
            </nav>
          )}

          <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2 px-3">
            {/* Galería / importación: tile violeta grande con contador. */}
            <div className="justify-self-start">
              <button
                type="button"
                aria-label={t('camera.gallery')}
                onClick={() => openPicker(false)}
                className="flex flex-col items-center gap-1.5 transition-transform active:scale-95"
              >
                <span className="relative flex h-16 w-16 items-center justify-center rounded-2xl border-2 border-white/25 bg-gradient-to-br from-violet-500 to-fuchsia-600 text-white shadow-[0_6px_18px_rgba(168,85,247,0.45)]">
                  <svg viewBox="0 0 24 24" className="h-7 w-7" fill="none" stroke="currentColor" strokeWidth="1.8">
                    <rect x="3" y="3" width="18" height="18" rx="3" />
                    <circle cx="8.5" cy="8.5" r="1.5" />
                    <path d="M21 15l-5-5L5 21" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                  {count > 0 && (
                    <span className="absolute -right-1.5 -top-1.5 flex h-6 min-w-6 items-center justify-center rounded-full border-2 border-black bg-neon-green px-1 text-[11px] font-extrabold text-[#06281a] shadow">
                      {count}
                    </span>
                  )}
                </span>
                <span className="text-[11px] font-bold text-white/80">{t('camera.gallery')}</span>
              </button>
            </div>

            {/* Obturador XL: disco blanco degradado + anillo neón esmeralda pulsante. */}
            <div className="justify-self-center">
              <div className="relative flex h-28 w-28 items-center justify-center">
                <span className="pointer-events-none absolute inset-0 rounded-full border-[3px] border-neon-green/60 [animation:pulseRing_2.2s_ease-in-out_infinite]" />
                <button
                  type="button"
                  aria-label={t('camera.capture')}
                  disabled={busy}
                  onClick={shoot}
                  className="relative flex h-24 w-24 items-center justify-center rounded-full bg-gradient-to-b from-white to-zinc-300 shadow-[0_0_34px_rgba(125,255,162,0.5)] transition-transform active:scale-90 disabled:opacity-40"
                >
                  <span className="flex h-14 w-14 items-center justify-center rounded-full border-4 border-neon-green/80 bg-white">
                    <span className="h-6 w-6 rounded-full bg-gradient-to-br from-neon-green to-emerald-500" />
                  </span>
                </button>
              </div>
            </div>

            {/* Terminar (n) cuando hay capturas; si no, Cámara nativa HD (HDR+ / 50MP del móvil). */}
            <div className="justify-self-end">
              {count > 0 ? (
                <button
                  type="button"
                  aria-label={t('camera.finish', { n: count })}
                  onClick={finishSession}
                  className="flex h-16 items-center gap-2 rounded-2xl bg-gradient-to-r from-amber-400 to-orange-500 px-4 font-display text-base font-extrabold text-zinc-950 shadow-[0_6px_20px_rgba(245,158,11,0.5)] transition-transform active:scale-95"
                >
                  <span>{t('camera.finish', { n: count })}</span>
                  <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="2.8">
                    <path d="M9 5l7 7-7 7" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </button>
              ) : (
                <button
                  type="button"
                  aria-label="Cámara nativa HD"
                  disabled={busy}
                  onClick={() => openPicker(true)}
                  className="flex flex-col items-center gap-1.5 transition-transform active:scale-95 disabled:opacity-40"
                >
                  <span className="flex h-16 w-16 items-center justify-center rounded-2xl border-2 border-white/25 bg-gradient-to-br from-cyan-400 to-blue-600 text-white shadow-[0_6px_18px_rgba(34,211,238,0.45)]">
                    <svg viewBox="0 0 24 24" className="h-7 w-7" fill="none" stroke="currentColor" strokeWidth="2">
                      <path d="M4 7h3l2-2h6l2 2h3a2 2 0 012 2v9a2 2 0 01-2 2H4a2 2 0 01-2-2V9a2 2 0 012-2z" strokeLinejoin="round" />
                      <circle cx="12" cy="13" r="3.5" />
                    </svg>
                  </span>
                  <span className="text-[11px] font-bold text-white/80">Cámara HD</span>
                </button>
              )}
            </div>
          </div>
        </footer>
      </CameraViewport>

      {/* Flash blanco del disparo (feedback visual). */}
      {flashing && (
        <div className="pointer-events-none absolute inset-0 z-40 bg-white/85 [animation:flashOut_0.3s_ease-out_forwards]" />
      )}

      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        multiple
        className="hidden"
        onChange={onFilesPicked}
      />
    </div>
  );
}
