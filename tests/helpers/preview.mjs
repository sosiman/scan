/* Arranca `vite preview` (build de producción) en :4173 y espera a que
 * responda. Devuelve { stop() }. Usado por tests/acceptance.spec.mjs. */
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PORT = Number(process.env.E2E_PORT ?? 4173);

function portOpen(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const s = net.connect({ port, host });
    s.on('connect', () => {
      s.destroy();
      resolve(true);
    });
    s.on('error', () => resolve(false));
  });
}

export async function startPreview() {
  const yaAbierto = await portOpen(PORT);
  let child = null;
  if (!yaAbierto) {
    child = spawn('npm', ['run', 'preview'], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env }
    });
    child.stdout.on('data', (d) => {
      const s = d.toString();
      if (process.env.E2E_VERBOSE) process.stdout.write('[preview] ' + s);
    });
    child.stderr.on('data', (d) => {
      const s = d.toString();
      if (process.env.E2E_VERBOSE) process.stderr.write('[preview!] ' + s);
    });
  }
  // Espera a que el puerto responda (máx 45 s)
  const t0 = Date.now();
  while (!(await portOpen(PORT))) {
    if (Date.now() - t0 > 45_000) {
      throw new Error(`vite preview no respondió en el puerto ${PORT} en 45 s`);
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  return {
    loArranco: !yaAbierto,
    async stop() {
      if (child) {
        try {
          child.kill('SIGTERM');
          await new Promise((r) => setTimeout(r, 500));
          if (child.pid && !child.killed) child.kill('SIGKILL');
        } catch {
          /* noop */
        }
      }
    }
  };
}
