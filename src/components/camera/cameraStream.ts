/* Apertura de cámara a MÁXIMA resolución con escalera 4K → Full HD.
 *
 * Estrategia:
 *  1. Nivel 0 pide 3840x2160 "ideal" con facingMode environment (cámara trasera).
 *     "ideal" no fuerza: el navegador entrega lo mejor que pueda, por eso se
 *     comprueba después con track.getSettings().
 *  2. Si el track entrega menos de Full HD, el nivel 1 reintenta con 1920x1080
 *     "ideal" fijando el deviceId EXACTO de la cámara trasera ya conseguida:
 *     así ninguna resolución fuerza un cambio de cámara a mitad de escalera.
 *  3. Si el llamador indicó deviceId (switchCamera), ese constraint exact se
 *     aplica en TODOS los niveles.
 *  4. Fallbacks finales: cualquier cámara a 1920x1080 ideal y, por último, sin
 *     resolución forzada (desktop / cámaras limitadas).
 *  5. Se conserva SIEMPRE el mejor stream por número de píxeles y la escalera se
 *     detiene en cuanto se alcanza Full HD o más en el lado mayor.
 *  6. Cada intento registra en consola la resolución conseguida (depuración en
 *     móvil real).
 *
 * El enfoque continuo (focusMode 'continuous') se solicita en un try/catch
 * silencioso solo si el track declara soportarlo en getCapabilities().
 */

export interface OpenedCamera {
  stream: MediaStream;
  track: MediaStreamTrack;
  /** Resolución real entregada por el track (0 si getSettings() no la informa). */
  width: number;
  height: number;
  /** Nivel de la escalera con el que se consiguió (0 = 4K ideal). */
  level: number;
}

export interface OpenCameraOptions {
  /** Al cambiar de cámara concreta, fija deviceId exact en todos los niveles. */
  deviceId?: string;
  /** Señal de vida (admite un ref de React): si current pasa a false, se
   *  detienen los tracks y se aborta sin montar el stream. */
  alive?: { current: boolean };
}

interface LadderStep {
  label: string;
  video: MediaTrackConstraints;
}

const RES_LADDER: LadderStep[] = [
  {
    label: '4K+ 4:3 (4096x3072) ideal — cámara trasera',
    video: {
      width: { ideal: 4096 },
      height: { ideal: 3072 },
      facingMode: 'environment'
    }
  },
  {
    label: '4K Ultra HD (3840x2160) ideal — trasera con deviceId exact',
    video: {
      width: { ideal: 3840 },
      height: { ideal: 2160 },
      facingMode: 'environment'
    }
  },
  {
    label: 'Full HD (1920x1080) ideal — trasera con deviceId exact',
    video: {
      width: { ideal: 1920 },
      height: { ideal: 1080 },
      facingMode: 'environment'
    }
  },
  {
    label: 'Full HD (1920x1080) ideal — cualquier cámara',
    video: { width: { ideal: 1920 }, height: { ideal: 1080 } }
  },
  {
    label: 'cualquier cámara (sin resolución forzada)',
    video: {}
  }
];

function isPermissionError(err: unknown): boolean {
  const name = (err as DOMException)?.name ?? '';
  return name === 'NotAllowedError' || name === 'SecurityError';
}

function trackPixelSize(track: MediaStreamTrack | null): { w: number; h: number } {
  const settings = track?.getSettings?.() ?? {};
  return { w: settings.width ?? 0, h: settings.height ?? 0 };
}

/**
 * Abre la cámara trasera probando la escalera 4K → 1080p y devuelve el MEJOR
 * stream obtenido. Lanza el último error si ningún nivel consigue stream
 * (el llamador mantiene su fallback de importación por fichero).
 */
export async function openBestCamera(options: OpenCameraOptions = {}): Promise<OpenedCamera> {
  const { deviceId, alive } = options;
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('getUserMedia no disponible');
  }

  let best: { stream: MediaStream; track: MediaStreamTrack; w: number; h: number; level: number } | null =
    null;
  let lastError: unknown = null;
  // deviceId de la trasera detectada en cuanto se consigue el primer stream:
  // a partir de ahí se usa constraint EXACT para que bajar de resolución no
  // cambie de cámara.
  let rearDeviceId: string | null = deviceId ?? null;

  for (let level = 0; level < RES_LADDER.length; level++) {
    const step = RES_LADDER[level];
    if (alive && !alive.current) break;

    const video: MediaTrackConstraints = { ...step.video };
    if (rearDeviceId) video.deviceId = { exact: rearDeviceId };

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video });
    } catch (err) {
      lastError = err;
      console.warn(`[camera] nivel ${level + 1}/${RES_LADDER.length} (${step.label}) falló:`, err);
      // Sin permiso no ayuda reintentar con otra resolución: abortar ya.
      if (isPermissionError(err)) throw err;
      continue;
    }

    if (alive && !alive.current) {
      stream.getTracks().forEach((tr) => tr.stop());
      break;
    }

    const track = stream.getVideoTracks()[0] ?? null;
    const { w, h } = trackPixelSize(track);
    const realDeviceId = track?.getSettings?.().deviceId;
    if (realDeviceId) rearDeviceId = realDeviceId;
    console.info(
      `[camera] nivel ${level + 1}/${RES_LADDER.length} (${step.label}): resolución conseguida ${w}x${h}`
    );

    if (!best || w * h > best.w * best.h) {
      // Cierra el stream anterior, peor que este.
      if (best) best.stream.getTracks().forEach((tr) => tr.stop());
      best = { stream, track: track as MediaStreamTrack, w, h, level };
    } else {
      stream.getTracks().forEach((tr) => tr.stop());
    }

    // Con Full HD o más (en horizontal o vertical) ya no puede mejorar un nivel inferior: parar aquí.
    if (Math.max(w, h) >= 1920) break;
  }

  if (!best) throw lastError ?? new Error('No se pudo abrir la cámara');

  console.info(
    `[camera] resolución final: ${best.w}x${best.h} (nivel ${best.level + 1}: ${RES_LADDER[best.level].label})`
  );
  return { stream: best.stream, track: best.track, width: best.w, height: best.h, level: best.level };
}

/**
 * Solicita enfoque continuo si el track lo soporta. Silencioso a propósito:
 * devuelve true solo si se aplicó con éxito.
 */
export async function applyContinuousFocus(track: MediaStreamTrack | null): Promise<boolean> {
  if (!track) return false;
  try {
    const caps = (track.getCapabilities?.() ?? {}) as unknown as Record<string, unknown>;
    const modes = caps.focusMode;
    if (!Array.isArray(modes) || !modes.includes('continuous')) return false;
    await track.applyConstraints({
      advanced: [{ focusMode: 'continuous' }]
    } as unknown as MediaTrackConstraints);
    console.info('[camera] focusMode continuous aplicado');
    return true;
  } catch {
    return false; // silencioso: algunos navegadores no implementan focusMode
  }
}

/**
 * Dispara enfoque puntual (tap-to-focus) en el punto normalizado (0..1) si el
 * track soporta pointsOfInterest / focusMode 'single-shot', y vuelve a continuo.
 */
export async function triggerFocus(
  track: MediaStreamTrack | null,
  point?: { x: number; y: number }
): Promise<boolean> {
  if (!track) return false;
  try {
    const caps = (track.getCapabilities?.() ?? {}) as unknown as Record<string, unknown>;
    const modes = Array.isArray(caps.focusMode) ? (caps.focusMode as string[]) : [];
    const constraint: Record<string, unknown> = {};
    if (modes.includes('single-shot')) constraint.focusMode = 'single-shot';
    else if (modes.includes('continuous')) constraint.focusMode = 'continuous';
    if (point && 'pointsOfInterest' in caps) {
      constraint.pointsOfInterest = [{ x: Math.min(1, Math.max(0, point.x)), y: Math.min(1, Math.max(0, point.y)) }];
    }
    if (Object.keys(constraint).length === 0) return false;
    await track.applyConstraints({
      advanced: [constraint]
    } as unknown as MediaTrackConstraints);
    return true;
  } catch {
    return applyContinuousFocus(track);
  }
}
