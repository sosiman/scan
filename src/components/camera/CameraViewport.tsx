/* Visor de cámara: <video> a pantalla completa con overlays flotantes.
 * El stream lo gestiona el padre (CameraScreen); aquí solo se muestra con
 * object-fit: cover SIEMPRE (inline, no negociable por CSS externo): el preview
 * llena el visor sin bandas negras ni distorsión, recortando por los lados.
 * También monta la cuadrícula de tercios opcional (botón del HUD) y el banner de
 * mensajes (avisos de modo DNI). El HUD y el dock los compone el padre como
 * children, anclados a este contenedor.
 */
import { useEffect, type ReactNode, type RefObject } from 'react';

interface CameraViewportProps {
  stream: MediaStream | null;
  videoRef: RefObject<HTMLVideoElement>;
  /** Cuadrícula de tercios opcional (la enciende el botón del HUD). */
  grid: boolean;
  banner: string | null;
  children?: ReactNode;
}

export default function CameraViewport({
  stream,
  videoRef,
  grid,
  banner,
  children
}: CameraViewportProps) {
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

  return (
    <div className="relative flex-1 overflow-hidden bg-black">
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted
        disablePictureInPicture
        className="absolute inset-0 h-full w-full object-cover"
        style={{ objectFit: 'cover' }}
      />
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
