/* Visor de cámara: <video> a pantalla completa con overlays flotantes.
 * El stream lo gestiona el padre (CameraScreen); aquí solo se muestra con
 * object-fit: cover SIEMPRE (inline, no negociable por CSS externo): el preview
 * llena el visor sin bandas negras ni distorsión, recortando por los lados.
 * También monta la cuadrícula de tercios opcional (botón del HUD) y el banner de
 * mensajes (avisos de modo DNI). El HUD y el dock los compone el padre como
 * children, anclados a este contenedor.
 */
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from 'react';

interface CameraViewportProps {
  stream: MediaStream | null;
  videoRef: RefObject<HTMLVideoElement>;
  /** Cuadrícula de tercios opcional (la enciende el botón del HUD). */
  grid: boolean;
  banner: string | null;
  /** Tap-to-focus: recibe coordenadas normalizadas (0..1) respecto al visor. */
  onTapFocus?: (point: { x: number; y: number }) => void;
  children?: ReactNode;
}

export default function CameraViewport({
  stream,
  videoRef,
  grid,
  banner,
  onTapFocus,
  children
}: CameraViewportProps) {
  const [focusRing, setFocusRing] = useState<{ x: number; y: number; key: number } | null>(null);
  const ringTimerRef = useRef(0);

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    if (el.srcObject !== stream) el.srcObject = stream;
    // object-fit: cover forzado en cada montaje/cambio de stream.
    el.style.objectFit = 'cover';
    el.muted = true;
    el.setAttribute('playsinline', 'true');
    void el.play().catch(() => {
      /* autoplay bloqueado: el atributo autoPlay lo reintenta solo */
    });
  }, [stream, videoRef]);

  useEffect(() => () => window.clearTimeout(ringTimerRef.current), []);

  const handleStageTap = (e: ReactPointerEvent<HTMLVideoElement>) => {
    // Sólo toques directos sobre el visor (no en botones/dock/HUD).
    if (!onTapFocus || e.target !== e.currentTarget) return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const x = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    const y = Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height));
    setFocusRing({ x: e.clientX - rect.left, y: e.clientY - rect.top, key: Date.now() });
    window.clearTimeout(ringTimerRef.current);
    ringTimerRef.current = window.setTimeout(() => setFocusRing(null), 750);
    onTapFocus({ x, y });
  };

  return (
    <div className="relative flex-1 overflow-hidden bg-black">
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted
        disablePictureInPicture
        onPointerDown={handleStageTap}
        className="absolute inset-0 h-full w-full object-cover"
        style={{ objectFit: 'cover' }}
      />
      {focusRing && (
        <span
          key={focusRing.key}
          aria-hidden="true"
          className="pointer-events-none absolute z-20 h-16 w-16 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-neon-green shadow-[0_0_16px_rgba(125,255,162,0.75)] transition-transform duration-300"
          style={{ left: focusRing.x, top: focusRing.y }}
        />
      )}
      {grid && <GridOverlay />}
      {banner && (
        <div className="pointer-events-none absolute inset-x-0 top-[4.5rem] z-20 flex justify-center px-4">
          <div className="flex items-center gap-2 rounded-full border border-neon-amber/40 bg-black/60 px-4 py-2 text-sm font-medium text-neon-amber shadow-lg backdrop-blur-md">
            {banner}
          </div>
        </div>
      )}
      {children}
    </div>
  );
}

/* Cuadrícula de tercios + cruz central de enfoque (estilo mockup: líneas finas
 * blancas sobre el vídeo). */
function GridOverlay() {
  return (
    <div className="pointer-events-none absolute inset-0 z-[5]" aria-hidden="true">
      <div className="absolute inset-y-0 left-1/3 w-px bg-white/20" />
      <div className="absolute inset-y-0 left-2/3 w-px bg-white/20" />
      <div className="absolute inset-x-0 top-1/3 h-px bg-white/20" />
      <div className="absolute inset-x-0 top-2/3 h-px bg-white/20" />
      {/* Cruz central de enfoque. */}
      <div className="absolute left-1/2 top-1/2 h-6 w-6 -translate-x-1/2 -translate-y-1/2">
        <div className="absolute inset-x-0 top-1/2 h-px bg-neon-green/70" />
        <div className="absolute inset-y-0 left-1/2 w-px bg-neon-green/70" />
      </div>
    </div>
  );
}
