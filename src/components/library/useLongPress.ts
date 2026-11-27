import { useEffect, useRef } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';

interface LongPressHandlers {
  onPointerDown: (e: ReactPointerEvent) => void;
  onPointerMove: (e: ReactPointerEvent) => void;
  onPointerUp: (e: ReactPointerEvent) => void;
  onPointerCancel: (e: ReactPointerEvent) => void;
  onPointerLeave: (e: ReactPointerEvent) => void;
}

/**
 * Pulsación larga (menú contextual táctil). Esparcir `handlers` sobre el
 * elemento y consultar `didLongPress()` en onClick para no navegar tras
 * abrir el menú. El click derecho se gestiona aparte con onContextMenu.
 */
export function useLongPress(onLongPress: () => void, ms = 500): { handlers: LongPressHandlers } & { didLongPress(): boolean } {
  const cbRef = useRef(onLongPress);
  const firedRef = useRef(false);
  const timerRef = useRef<number | null>(null);
  const originRef = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    cbRef.current = onLongPress;
  });

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const clearTimer = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  const onPointerDown = (e: ReactPointerEvent) => {
    if (e.button !== 0) return;
    firedRef.current = false;
    originRef.current = { x: e.clientX, y: e.clientY };
    clearTimer();
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      firedRef.current = true;
      cbRef.current();
    }, ms);
  };

  const onPointerMove = (e: ReactPointerEvent) => {
    const o = originRef.current;
    if (!o || timerRef.current === null) return;
    const dx = e.clientX - o.x;
    const dy = e.clientY - o.y;
    if (dx * dx + dy * dy > 100) clearTimer(); // scroll/drag: cancelar
  };

  return {
    handlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp: clearTimer,
      onPointerLeave: clearTimer,
      onPointerCancel: clearTimer
    },
    didLongPress: () => firedRef.current
  };
}
