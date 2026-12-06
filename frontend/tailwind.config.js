/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  darkMode: 'class',
  theme: {
    extend: {
      colors: {
        jy: {
          bg: '#0D0E10',
          panel: '#16171A',
          card: '#1E2025',
          hover: '#262930',
          border: '#2A2D34',
          accent: '#00D4DA',
          accentHover: '#22E5EA',
        },
      },
    },
  },
  plugins: [],
}
