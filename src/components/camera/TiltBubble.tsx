/* Píldora de NIVEL DE INCLINACIÓN para el HUD de cámara.
 * Muestra los grados reales de inclinación y una mini barra de nivel (la burbuja
 * se desplaza según el ángulo). Color por umbrales: verde < 5°, ámbar < 20°,
 * rojo ≥ 20°.
 * Lógica de sensor intacta respecto a la burbuja original:
 *  - En iOS 13+ pide permiso con DeviceOrientationEvent.requestPermission()
 *    dentro de try/catch.
 *  - Se oculta a sí misma si no hay sensor (2 s sin eventos), si el permiso
 *    se deniega o si DeviceOrientationEvent no existe.
 */
import { useEffect, useState } from 'react';
import { t } from '../../lib/i18n';

interface TiltState {
  x: number; // gamma: -90..90 (izquierda/derecha)
  y: number; // beta: -180..180 (frontal/trasera)
}

/* Umbrales de inclinación en grados para el color del nivel. */
const LEVEL_OK_DEG = 5;
const LEVEL_WARN_DEG = 20;

type Level = 'ok' | 'warn' | 'bad';

export function TiltBubble() {
  const [tilt, setTilt] = useState<TiltState | null>(null);
  const [hidden, setHidden] = useState(false);

  useEffect(() => {
    if (typeof DeviceOrientationEvent === 'undefined') {
      setHidden(true);
      return;
    }

    let alive = true;
    let gotEvents = false;

    const onOrient = (e: DeviceOrientationEvent) => {
      gotEvents = true;
      setTilt({ x: e.gamma ?? 0, y: e.beta ?? 0 });
    };

    const enable = async () => {
      try {
        const DOE = DeviceOrientationEvent as unknown as {
          requestPermission?: () => Promise<'granted' | 'denied'>;
        };
        if (typeof DOE?.requestPermission === 'function') {
          const res = await DOE.requestPermission();
          if (res !== 'granted') {
            setHidden(true);
            return;
          }
        }
      } catch {
        setHidden(true);
        return;
      }
      window.addEventListener('deviceorientation', onOrient);
      // Sin eventos en 2 s (sensor ausente) → la píldora se oculta sola.
      window.setTimeout(() => {
        if (alive && !gotEvents) {
          setHidden(true);
          window.removeEventListener('deviceorientation', onOrient);
        }
      }, 2000);
    };

    void enable();

    return () => {
      alive = false;
      window.removeEventListener('deviceorientation', onOrient);
    };
  }, []);

  if (hidden || !tilt) return null;

  // Eje de inclinación según la orientación de la pantalla:
  // en vertical (portrait) manda gamma (inclinación izquierda/derecha al
  // fotografiar un documento apaisado en vertical); en apaisado manda beta.
  const landscape =
    typeof window.screen?.orientation?.type === 'string' &&
    window.screen.orientation.type.startsWith('landscape');
  const raw = landscape ? tilt.y : tilt.x;
  const deg = Math.min(90, Math.abs(raw));
  const level: Level = deg < LEVEL_OK_DEG ? 'ok' : deg < LEVEL_WARN_DEG ? 'warn' : 'bad';
  // Desplazamiento de la burbuja en la barra: -1..1 (limitado a ±45°).
  const shift = Math.max(-1, Math.min(1, raw / 45));

  const pillClasses =
    level === 'ok'
      ? 'border-emerald-400/40 bg-black/55 text-neon-green'
      : level === 'warn'
        ? 'border-neon-amber/40 bg-black/55 text-neon-amber'
        : 'border-red-400/40 bg-black/55 text-red-400';
  const dotClass = level === 'ok' ? 'bg-neon-green' : level === 'warn' ? 'bg-neon-amber' : 'bg-red-400';
  const label = level === 'ok' ? t('camera.level') : t('camera.tilted');

  return (
    <span
      className={`inline-flex h-10 shrink-0 items-center gap-2 rounded-full border px-3 font-mono text-xs font-semibold tracking-wider backdrop-blur-md transition-colors ${pillClasses}`}
      title={label}
      aria-label={`${label}: ${deg.toFixed(1)}°`}
    >
      {/* Mini nivel de burbuja: la burbuja se desplaza según la inclinación. */}
      <span className="relative h-2 w-10 shrink-0 overflow-hidden rounded-full bg-white/10" aria-hidden="true">
        <span className="absolute inset-y-0 left-1/2 w-px bg-white/30" />
        <span
          className={`absolute top-1/2 h-2.5 w-2.5 -translate-y-1/2 rounded-full shadow ${dotClass}`}
          style={{ left: `calc(${(50 + shift * 50).toFixed(1)}% - 5px)` }}
        />
      </span>
      <span className={`h-1.5 w-1.5 rounded-full ${dotClass}`} />
      {deg.toFixed(1)}°
    </span>
  );
}
