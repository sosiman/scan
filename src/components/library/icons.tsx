/** Iconos de trazo (stroke) usados en la biblioteca. Sin fuentes de iconos. */
import type { ReactNode } from 'react';

function Svg({ className, children }: { className: string; children: ReactNode }) {
  return (
    <svg
      viewBox="0 0 24 24"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

/** Cámara: escanear un documento nuevo. */
export function IconCamera({ className = 'h-6 w-6' }: { className?: string }) {
  return (
    <Svg className={className}>
      <path d="M14.5 4h-5L7.5 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-2.5Z" />
      <circle cx="12" cy="13" r="3.2" />
    </Svg>
  );
}

/** Imagen con «+»: importar fotos de la galería. */
export function IconImagePlus({ className = 'h-6 w-6' }: { className?: string }) {
  return (
    <Svg className={className}>
      <path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h6" />
      <path d="M19 2v6M16 5h6" />
      <circle cx="9" cy="10" r="1.8" />
      <path d="m21 15.5-4.3-4.3a2 2 0 0 0-2.8 0L4 21" />
    </Svg>
  );
}

export function IconImage({ className = 'h-6 w-6' }: { className?: string }) {
  return (
    <Svg className={className}>
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <circle cx="9" cy="9" r="2" />
      <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
    </Svg>
  );
}

export function IconPdf({ className = 'h-6 w-6' }: { className?: string }) {
  return (
    <Svg className={className}>
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z" />
      <path d="M14 2v6h6" />
      <path d="M16 13H8" />
      <path d="M16 17H8" />
    </Svg>
  );
}

export function IconFolderPlus({ className = 'h-6 w-6' }: { className?: string }) {
  return (
    <Svg className={className}>
      <path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
      <path d="M12 10v6" />
      <path d="M9 13h6" />
    </Svg>
  );
}

export function IconPencil({ className = 'h-5 w-5' }: { className?: string }) {
  return (
    <Svg className={className}>
      <path d="M17 3a2.85 2.85 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
      <path d="m15 5 4 4" />
    </Svg>
  );
}

export function IconTrash({ className = 'h-5 w-5' }: { className?: string }) {
  return (
    <Svg className={className}>
      <path d="M3 6h18" />
      <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
      <path d="M10 11v6" />
      <path d="M14 11v6" />
    </Svg>
  );
}

export function IconSearch({ className = 'h-5 w-5' }: { className?: string }) {
  return (
    <Svg className={className}>
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </Svg>
  );
}

export function IconMore({ className = 'h-5 w-5' }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="currentColor" aria-hidden="true">
      <circle cx="12" cy="5.5" r="1.7" />
      <circle cx="12" cy="12" r="1.7" />
      <circle cx="12" cy="18.5" r="1.7" />
    </svg>
  );
}

export function IconMerge({ className = 'h-5 w-5' }: { className?: string }) {
  return (
    <Svg className={className}>
      <path d="M9 5a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2" />
      <rect x="5" y="7" width="10" height="14" rx="2" />
      <path d="M8 12h4" />
      <path d="M8 16h4" />
    </Svg>
  );
}

/** Casilla de selección (modo selección por lotes). */
export function IconSelect({ className = 'h-5 w-5' }: { className?: string }) {
  return (
    <Svg className={className}>
      <rect x="3" y="3" width="18" height="18" rx="5" />
      <path d="m8 12.5 2.5 2.5L16 9" />
    </Svg>
  );
}

/** Capas apiladas: unir PDFs / combinar documentos. */
export function IconLayers({ className = 'h-6 w-6' }: { className?: string }) {
  return (
    <Svg className={className}>
      <path d="m12 2 9 5-9 5-9-5 9-5Z" />
      <path d="m3 12 9 5 9-5" />
      <path d="m3 17 9 5 9-5" />
    </Svg>
  );
}

/* ---------- Iconos del restyling 01-inicio ---------- */

/** Página con marcas de escaneo: tarjeta «Escanear». */
export function IconScanDoc({ className = 'h-6 w-6' }: { className?: string }) {
  return (
    <Svg className={className}>
      <path d="M8 3H6a3 3 0 0 0-3 3v2" />
      <path d="M16 3h2a3 3 0 0 1 3 3v2" />
      <path d="M21 16v2a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3v-2" />
      <path d="M8 9.5h8" />
      <path d="M8 13.5h8" />
      <path d="M11 17h2" />
    </Svg>
  );
}

/** Lista con marcas: gestión múltiple / seleccionar. */
export function IconChecklist({ className = 'h-6 w-6' }: { className?: string }) {
  return (
    <Svg className={className}>
      <path d="m3 6 1.6 1.6L7.4 5.3" />
      <path d="m3 12.5 1.6 1.6L7.4 11.8" />
      <path d="m3 19 1.6 1.6L7.4 18.3" />
      <path d="M11 6.5h10" />
      <path d="M11 13h10" />
      <path d="M11 19.5h10" />
    </Svg>
  );
}

/** Flecha derecha: «entrar» en tarjetas de acción. */
export function IconArrowRight({ className = 'h-5 w-5' }: { className?: string }) {
  return (
    <Svg className={className}>
      <path d="M4 12h15" />
      <path d="m13 6 6 6-6 6" />
    </Svg>
  );
}

/** Círculo con check: OCR completado. */
export function IconCheckCircle({ className = 'h-4 w-4' }: { className?: string }) {
  return (
    <Svg className={className}>
      <circle cx="12" cy="12" r="9" />
      <path d="m8.5 12.5 2.4 2.4 4.6-4.8" />
    </Svg>
  );
}

/** Engranaje de ajustes (minimal, estilo tuerca). */
export function IconGear({ className = 'h-6 w-6' }: { className?: string }) {
  return (
    <Svg className={className}>
      <circle cx="12" cy="12" r="3.2" />
      <circle cx="12" cy="12" r="7.2" />
      <path d="M12 2.6v3M12 18.4v3M2.6 12h3M18.4 12h3M5.2 5.2l2.1 2.1M16.7 16.7l2.1 2.1M5.2 18.8l2.1-2.1M16.7 18.8l2.1-2.1" />
    </Svg>
  );
}

/** Abrir: flecha que entra en un marco (acción principal de tarjeta). */
export function IconOpen({ className = 'h-5 w-5' }: { className?: string }) {
  return (
    <Svg className={className}>
      <path d="M14 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4" />
      <path d="M3 12h11" />
      <path d="m10 8 4 4-4 4" />
    </Svg>
  );
}

/** Exportar: documento PDF con flecha de descarga. */
export function IconExport({ className = 'h-5 w-5' }: { className?: string }) {
  return (
    <Svg className={className}>
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z" />
      <path d="M14 2v6h6" />
      <path d="M12 11v6" />
      <path d="m9 14.5 3 3 3-3" />
    </Svg>
  );
}

/** OCR: líneas de texto con lupa (extraer texto de la imagen). */
export function IconText({ className = 'h-5 w-5' }: { className?: string }) {
  return (
    <Svg className={className}>
      <path d="M4 6h16" />
      <path d="M4 10h9" />
      <circle cx="15.5" cy="15.5" r="3.5" />
      <path d="m18.2 18.2 2.8 2.8" />
    </Svg>
  );
}
