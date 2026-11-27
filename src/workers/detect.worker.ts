/*
 * Worker de detección y perspectiva: sirve 'detect.corners' y 'detect.warp' vía RPC.
 * Al arrancar precalienta OpenCV.js (import dinámico del paquete bundleado por Vite,
 * 100% offline) para que la primera detección no pague la carga del WASM.
 * Dentro del worker detectClient ejecuta en proceso (no vuelve a delegar).
 */
import { serveWorker } from '../lib/rpc';
import { detectCorners, prewarmDetection, warpPerspective } from '../lib/detectClient';
import type { DetectCornersReq, DetectCornersRes, WarpReq, WarpRes } from '../types';

// Precalienta OpenCV dentro del worker en segundo plano.
void prewarmDetection();

serveWorker({
  'detect.corners': (payload: DetectCornersReq): Promise<DetectCornersRes> => detectCorners(payload),
  'detect.warp': (payload: WarpReq): Promise<WarpRes> => warpPerspective(payload)
});
