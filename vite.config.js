import { defineConfig } from 'vite';
import solid from 'vite-plugin-solid';
import { nerdIcons } from './icons.js';

export default defineConfig({
  base: './',
  plugins: [solid()],
  css: { postcss: { plugins: [nerdIcons()] } },
  build: {
    license: { fileName: 'third-party-licenses.md' },
    rollupOptions: {
      input: ['glazewm.html', 'calendar.html', 'github.html', 'azure-devops.html', 'health.html', 'media.html'],
    },
  },
});
