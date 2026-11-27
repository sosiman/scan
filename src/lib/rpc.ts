/**
 * RPC minimalista sobre postMessage para Web Workers.
 * Los workers se registran con `serveWorker`; el hilo principal usa `createWorkerClient`.
 */
import type { RpcRequest, RpcResponse } from '../types';

export interface WorkerClient {
  call<T>(method: string, payload?: unknown, transfer?: Transferable[]): Promise<T>;
  terminate(): void;
  raw(): Worker;
}

export function createWorkerClient(factory: () => Worker): WorkerClient {
  const worker = factory();
  let nextId = 1;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  worker.addEventListener('message', (ev: MessageEvent<RpcResponse>) => {
    const data = ev.data;
    if (!data || typeof data.id !== 'number') return;
    const p = pending.get(data.id);
    if (!p) return;
    pending.delete(data.id);
    if (data.ok) p.resolve(data.result);
    else p.reject(new Error(data.error));
  });

  worker.addEventListener('error', (ev: ErrorEvent) => {
    const err = new Error(ev.message || 'worker error');
    for (const p of pending.values()) p.reject(err);
    pending.clear();
  });

  return {
    call<T>(method: string, payload?: unknown, transfer?: Transferable[]): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
        const req: RpcRequest = { id, method, payload };
        if (transfer && transfer.length > 0) (worker as unknown as Worker).postMessage(req, transfer);
        else worker.postMessage(req);
      });
    },
    terminate() {
      for (const p of pending.values()) p.reject(new Error('worker terminated'));
      pending.clear();
      worker.terminate();
    },
    raw: () => worker
  };
}

type Handler = (payload: any, req: RpcRequest) => Promise<unknown> | unknown;

/** Lado worker: despacha métodos y responde con el sobre RPC. */
export function serveWorker(handlers: Record<string, Handler>): void {
  const scope = self as unknown as {
    addEventListener(type: 'message', cb: (ev: MessageEvent<RpcRequest>) => void): void;
    postMessage(msg: RpcResponse): void;
  };
  scope.addEventListener('message', async (ev) => {
    const { id, method, payload } = ev.data ?? ({} as RpcRequest);
    if (typeof id !== 'number' || typeof method !== 'string') return;
    try {
      const handler = handlers[method];
      if (!handler) throw new Error(`método desconocido: ${method}`);
      const result = await handler(payload, ev.data);
      scope.postMessage({ id, ok: true, result });
    } catch (e) {
      scope.postMessage({ id, ok: false, error: String((e as Error)?.message ?? e) });
    }
  });
}
