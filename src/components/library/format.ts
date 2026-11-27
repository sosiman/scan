/** Fecha relativa en español: "ahora", "hace 5 min", "hace 3 h", "hace 2 días" o fecha corta. */
export function relDate(ts: number): string {
  const diffMin = Math.floor((Date.now() - ts) / 60000);
  if (diffMin < 1) return 'ahora';
  if (diffMin < 60) return `hace ${diffMin} min`;
  const hours = Math.floor(diffMin / 60);
  if (hours < 24) return `hace ${hours} h`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `hace ${days} ${days === 1 ? 'día' : 'días'}`;
  return new Date(ts).toLocaleDateString('es-ES', { day: '2-digit', month: 'short', year: 'numeric' });
}

const SHORT_MONTHS = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];

/**
 * Fecha compacta estilo panel del mockup: «Hoy, 14:20», «Ayer, 09:03» o
 * «12 mar» (año abreviado si no es el actual).
 */
export function relDateShort(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const hhmm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const sameDay = d.toDateString() === now.toDateString();
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).toDateString() === d.toDateString();
  if (sameDay) return `Hoy, ${hhmm}`;
  if (yesterday) return `Ayer, ${hhmm}`;
  const mes = SHORT_MONTHS[d.getMonth()] ?? '';
  const label = `${pad(d.getDate())} ${mes}`.trim();
  return d.getFullYear() === now.getFullYear() ? label : `${label} ${String(d.getFullYear()).slice(2)}`;
}

/** Título por defecto para documentos nuevos: "Escaneo <fecha local>". */
export function scanTitle(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const fecha = `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
  const hora = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return `Escaneo ${fecha} ${hora}`;
}
