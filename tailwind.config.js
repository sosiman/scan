/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  darkMode: 'class',
  theme: {
    extend: {
      fontFamily: {
        sans: ['"Inter Variable"', 'system-ui', 'sans-serif'],
        display: ['"Space Grotesk Variable"', '"Inter Variable"', 'sans-serif'],
        mono: ['"JetBrains Mono Variable"', 'ui-monospace', 'monospace']
      },
      colors: {
        /* Tokens v1 (compatibilidad) — re-mapeados al tema violeta */
        surface: {
          DEFAULT: '#0A0E1A',
          raised: '#121A33',
          overlay: '#1A2347'
        },
        /* Primario violeta/índigo */
        primary: {
          light: '#C4B5FD',
          DEFAULT: '#8B5CF6',
          dark: '#6D28D9',
          soft: 'rgba(139, 92, 246, 0.16)'
        },
        accent: {
          DEFAULT: '#8B5CF6',
          soft: 'rgba(139, 92, 246, 0.16)'
        },
        obsidian: {
          DEFAULT: '#0A0E1A',
          card: '#121A33',
          raised: '#1A2347'
        },
        neon: {
          cyan: '#22D3EE',
          cyanSoft: '#67E8F9',
          green: '#34D399',
          amber: '#FBBF24'
        }
      },
      borderRadius: {
        btn: '0.875rem', // 14px — mínimo táctil
        card: '1.25rem', // 20px
        panel: '1.5rem' // 24px
      },
      boxShadow: {
        'btn-primary': '0 6px 22px rgba(139, 92, 246, 0.40)',
        'btn-amber': '0 6px 22px rgba(251, 191, 36, 0.35)',
        'btn-green': '0 6px 22px rgba(52, 211, 153, 0.32)',
        'btn-red': '0 6px 22px rgba(251, 113, 133, 0.38)',
        'btn-pink': '0 6px 22px rgba(236, 72, 153, 0.38)',
        fab: '0 12px 32px rgba(139, 92, 246, 0.50)',
        card: '0 10px 34px rgba(0, 0, 0, 0.45)',
        neon: '0 0 12px rgba(139, 92, 246, 0.45)',
        neonGreen: '0 0 12px rgba(52, 211, 153, 0.40)'
      },
      minHeight: {
        touch: '3.5rem' // 56px — altura mínima táctil de botón
      }
    }
  },
  plugins: []
};
