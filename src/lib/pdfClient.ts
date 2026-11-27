/*
 * Cliente RPC del worker de ensamblado PDF (src/workers/pdf.worker.ts).
 *
 * - assemblePdf(req): ensambla el PDF real multipágina en el worker con
 *   pdf-lib (presets Auto/A4/Carta, márgenes, 3 niveles de compresión, título
 *   editable como metadato y capa de texto OCR invisible) y devuelve los bytes
 *   + tamaño real. Firma estable usada por ExportScreen y batchActions.
 * - estimatePdf(req): tamaño ESTIMADO rápido (sin ensamblar) devuelto por el
 *   worker, en bytes y ya formateado en KB/MB, para el nivel pedido y para
 *   los tres niveles a la vez (byLevel).
 * - estimatePdfSize(req): envoltorio mínimo que devuelve solo los bytes
 *   estimados (p. ej. para mostrar «≈ 1,2 MB» sin construir el PDF).
 */
import { createWorkerClient, type WorkerClient } from './rpc';
import { formatBytes } from '../types';
import type { AssemblePdfReq, AssemblePdfRes, CompressionLevel } from '../types';

/** Respuesta del método RPC 'pdf.estimate' (definida aquí, no en types.ts). */
export interface EstimatePdfRes {
  /** tamaño estimado del PDF final para el nivel pedido, en bytes */
  estimatedBytes: number;
  /** idem formateado en KB/MB (p. ej. "≈ 1,24 MB" sin el ≈; usa formatBytes) */
  estimatedText: string;
  pageCount: number;
  /** estimación para cada nivel de compresión, en bytes */
  byLevel: Record<CompressionLevel, number>;
}

let client: WorkerClient | null = null;

function getClient(): WorkerClient {
  if (!client) {
    client = createWorkerClient(
      () => new Worker(new URL('../workers/pdf.worker.ts', import.meta.url), { type: 'module' })
    );
  }
  return client;
}

/** Ensambla el PDF real en el worker y devuelve bytes + tamaño + nº de páginas. */
export async function assemblePdf(req: AssemblePdfReq): Promise<AssemblePdfRes> {
  const res = await getClient().call<AssemblePdfRes>('pdf.assemble', req);
  return res;
}

/** Estimación rápida del tamaño final (KB/MB) sin ensamblar el PDF. */
export async function estimatePdf(req: AssemblePdfReq): Promise<EstimatePdfRes> {
  return getClient().call<EstimatePdfRes>('pdf.estimate', req);
}

/** Solo los bytes estimados (la UI los formatea con formatBytes → KB/MB). */
export async function estimatePdfSize(req: AssemblePdfReq): Promise<number> {
  const res = await estimatePdf(req);
  return res.estimatedBytes;
}

/** Texto legible del tamaño estimado, p. ej. para un chip «≈ 840 KB». */
export function formatEstimate(bytes: number): string {
  return formatBytes(bytes);
}
