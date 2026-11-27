/* Primitivas de UI compartidas — sistema de diseño "botones gordos" (tema oscuro violeta). */
import {
  type ButtonHTMLAttributes,
  type HTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
  type TextareaHTMLAttributes,
  useEffect
} from 'react';
import { t } from '../../lib/i18n';
import { useStore } from '../../lib/store';

/* ----------------------------------------------------------------
   Button — base táctil: min-h 56-64px, texto lg/xl, radio 14-18px,
   sombra coloreada y estados hover/active/disabled.
   Compatibilidad: variant "danger" = "red" y prop `big` = size "lg".
---------------------------------------------------------------- */
type ButtonVariant = 'primary' | 'amber' | 'green' | 'red' | 'pink' | 'ghost' | 'soft' | 'danger';
type ButtonSize = 'sm' | 'md' | 'lg';

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** @deprecated usar size="lg" */
  big?: boolean;
}

export function Button({ variant = 'primary', size, big = false, className = '', children, ...rest }: ButtonProps) {
  const v: ButtonVariant = variant === 'danger' ? 'red' : variant; // alias retrocompatible
  const s: ButtonSize = big ? 'lg' : (size ?? 'md');
  const base =
    'inline-flex items-center justify-center font-semibold tracking-wide transition-all duration-150 select-none ' +
    'focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-primary/40 ' +
    'disabled:pointer-events-none disabled:opacity-40 disabled:saturate-50 active:scale-[0.97]';
  const sizes: Record<ButtonSize, string> = {
    sm: 'min-h-14 gap-1.5 rounded-btn px-4 text-base', // 56px alto, radio 14px
    md: 'min-h-14 gap-2 rounded-2xl px-6 text-lg', // 56px alto, radio 16px
    lg: 'min-h-16 gap-2.5 rounded-[1.125rem] px-8 text-xl' // 64px alto, radio 18px
  };
  const variants: Record<ButtonVariant, string> = {
    primary:
      'bg-gradient-to-br from-violet-500 to-indigo-600 text-white shadow-btn-primary hover:from-violet-400 hover:to-indigo-500 active:from-violet-600 active:to-indigo-700',
    amber:
      'bg-gradient-to-br from-amber-400 to-amber-500 text-amber-950 shadow-btn-amber hover:from-amber-300 hover:to-amber-400 active:from-amber-500 active:to-amber-600',
    green:
      'bg-gradient-to-br from-emerald-400 to-emerald-500 text-emerald-950 shadow-btn-green hover:from-emerald-300 hover:to-emerald-400 active:from-emerald-500 active:to-emerald-600',
    red: 'bg-gradient-to-br from-rose-500 to-red-500 text-white shadow-btn-red hover:from-rose-400 hover:to-red-400 active:from-rose-600 active:to-red-600',
    pink: 'bg-gradient-to-br from-pink-500 to-fuchsia-500 text-white shadow-btn-pink hover:from-pink-400 hover:to-fuchsia-400 active:from-pink-600 active:to-fuchsia-600',
    ghost: 'border-2 border-white/15 bg-transparent text-zinc-200 hover:bg-white/10 active:bg-white/20',
    soft: 'bg-zinc-800 text-zinc-100 shadow-card hover:bg-zinc-700 active:bg-zinc-600',
    danger: '' // resuelto arriba como alias de "red"
  };
  return (
    <button className={`${base} ${sizes[s]} ${variants[v]} ${className}`} {...rest}>
      {children}
    </button>
  );
}

/* IconButton grande: 56x56px, radio 16px. */
interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  label: string;
  active?: boolean;
}

export function IconButton({ label, active = false, className = '', children, ...rest }: IconButtonProps) {
  return (
    <button
      aria-label={label}
      title={label}
      className={`inline-flex h-14 w-14 items-center justify-center rounded-2xl transition-all duration-150 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-primary/40 active:scale-95 ${
        active ? 'bg-primary-soft text-primary-light' : 'text-zinc-300 hover:bg-white/10 active:bg-white/20'
      } ${className}`}
      {...rest}
    >
      {children}
    </button>
  );
}

/* FAB — botón de acción flotante grande (64px) con glow violeta. */
export function FAB({ label, className = '', children, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { label: string }) {
  return (
    <button
      aria-label={label}
      title={label}
      className={`fixed bottom-24 right-5 z-40 flex h-16 w-16 items-center justify-center rounded-full bg-gradient-to-br from-violet-500 to-indigo-600 text-white shadow-fab transition-all duration-150 hover:scale-105 hover:from-violet-400 hover:to-indigo-500 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-primary/50 active:scale-95 disabled:pointer-events-none disabled:opacity-40 ${className}`}
      {...rest}
    >
      {children ?? (
        <svg viewBox="0 0 24 24" className="h-8 w-8" fill="none" stroke="currentColor" strokeWidth="2.5">
          <path d="M12 5v14M5 12h14" strokeLinecap="round" />
        </svg>
      )}
    </button>
  );
}

/* Tarjeta — contenedor elevado con radio 20px. */
export function Card({ className = '', children, ...rest }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={`rounded-card border border-white/10 bg-surface-raised p-4 shadow-card ${className}`} {...rest}>
      {children}
    </div>
  );
}

/* Inputs grandes (56px) — estilos base en .input (styles.css). */
export function Input({ className = '', ...rest }: InputHTMLAttributes<HTMLInputElement>) {
  return <input className={`input ${className}`} {...rest} />;
}

export function Textarea({ className = '', ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea className={`input ${className}`} {...rest} />;
}

export function TopBar({
  title,
  onBack,
  actions
}: {
  title: string;
  onBack?: () => void;
  actions?: ReactNode;
}) {
  return (
    <header className="pt-safe sticky top-0 z-30 flex h-16 items-center gap-2 border-b border-white/10 bg-surface/95 px-2 backdrop-blur">
      {onBack && (
        <IconButton label={t('common.back')} onClick={onBack}>
          <svg viewBox="0 0 24 24" className="h-7 w-7" fill="none" stroke="currentColor" strokeWidth="2.5">
            <path d="M15 18l-6-6 6-6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </IconButton>
      )}
      <h1 className="min-w-0 flex-1 truncate px-1 font-display text-xl font-bold">{title}</h1>
      {actions && <div className="flex items-center gap-1 pr-1">{actions}</div>}
    </header>
  );
}

export function Modal({
  open,
  onClose,
  title,
  children,
  wide = false
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  wide?: boolean;
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-0 sm:items-center sm:p-4" onClick={onClose}>
      <div
        className={`max-h-[92dvh] w-full overflow-y-auto rounded-t-[1.75rem] border border-white/10 bg-surface-raised p-5 shadow-2xl sm:rounded-panel ${
          wide ? 'sm:max-w-3xl' : 'sm:max-w-md'
        }`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between">
          <h2 className="font-display text-lg font-bold">{title}</h2>
          <IconButton label={t('common.close')} onClick={onClose}>
            <svg viewBox="0 0 24 24" className="h-6 w-6" fill="none" stroke="currentColor" strokeWidth="2.5">
              <path d="M6 6l12 12M18 6L6 18" strokeLinecap="round" />
            </svg>
          </IconButton>
        </div>
        {children}
      </div>
    </div>
  );
}

export function Spinner({ className = 'h-6 w-6' }: { className?: string }) {
  return (
    <svg className={`animate-spin text-primary ${className}`} viewBox="0 0 24 24" fill="none">
      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
      <path className="opacity-90" fill="currentColor" d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z" />
    </svg>
  );
}

export function Slider({
  label,
  value,
  min = 0,
  max = 100,
  step = 1,
  onChange
}: {
  label: string;
  value: number;
  min?: number;
  max?: number;
  step?: number;
  onChange: (v: number) => void;
}) {
  return (
    <label className="block">
      <div className="mb-2 flex items-center justify-between text-sm font-medium text-zinc-400">
        <span>{label}</span>
        <span className="rounded-full bg-primary-soft px-2.5 py-0.5 text-sm font-semibold tabular-nums text-primary-light">{value}</span>
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
      />
    </label>
  );
}

export function Chip({
  active,
  onClick,
  children
}: {
  active?: boolean;
  onClick?: () => void;
  children: ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      className={`min-h-11 shrink-0 rounded-full border-2 px-5 text-sm font-semibold transition-all duration-150 active:scale-95 ${
        active
          ? 'border-primary bg-primary-soft text-primary-light shadow-btn-primary'
          : 'border-white/10 bg-zinc-900 text-zinc-300 hover:border-white/30 hover:text-white'
      }`}
    >
      {children}
    </button>
  );
}

export function EmptyState({ icon, text }: { icon?: ReactNode; text: string }) {
  return (
    <div className="flex flex-col items-center justify-center gap-4 px-8 py-20 text-center">
      {icon ?? (
        <svg viewBox="0 0 24 24" className="h-16 w-16 text-zinc-700" fill="none" stroke="currentColor" strokeWidth="1.5">
          <path d="M4 7V5a1 1 0 011-1h2M17 4h2a1 1 0 011 1v2M20 17v2a1 1 0 01-1 1h-2M7 20H5a1 1 0 01-1-1v-2" strokeLinecap="round" />
          <path d="M8 12h8" strokeLinecap="round" />
        </svg>
      )}
      <p className="text-base text-zinc-400">{text}</p>
    </div>
  );
}

/* Toaster — toasts grandes (min 48px), radios 16px y colores vivos por kind. */
export function Toaster() {
  const toasts = useStore((s) => s.toasts);
  const dismiss = useStore((s) => s.dismissToast);
  const kindStyles: Record<string, string> = {
    error: 'bg-gradient-to-r from-rose-600 to-red-600 text-white shadow-btn-red',
    success: 'bg-gradient-to-r from-emerald-500 to-emerald-600 text-white shadow-btn-green',
    info: 'border border-white/10 bg-zinc-800 text-zinc-100 shadow-card'
  };
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-28 z-[60] flex flex-col items-center gap-2.5 px-4">
      {toasts.map((toast) => (
        <button
          key={toast.id}
          onClick={() => dismiss(toast.id)}
          className={`pointer-events-auto flex min-h-12 max-w-md items-center gap-2.5 rounded-2xl px-5 py-3 text-left text-base font-medium transition-transform active:scale-95 ${
            kindStyles[toast.kind] ?? kindStyles.info
          }`}
        >
          <span
            className={`h-2.5 w-2.5 shrink-0 rounded-full ${
              toast.kind === 'error' ? 'bg-white' : toast.kind === 'success' ? 'bg-white' : 'bg-primary'
            }`}
          />
          {toast.msg}
        </button>
      ))}
    </div>
  );
}
