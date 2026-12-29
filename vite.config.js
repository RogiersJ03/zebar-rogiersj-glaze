import { join } from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';
import solid from 'vite-plugin-solid';
import { nerdIcons } from './icons.js';

const pages = ['topbar', 'calendar', 'github', 'azure-devops', 'health', 'media'];

export default defineConfig({
  root: 'src',
  base: './',
  plugins: [solid(), tailwindcss()],
  css: { postcss: { plugins: [nerdIcons()] } },
  build: {
    outDir: '../dist',
    emptyOutDir: true,
    license: { fileName: 'third-party-licenses.md' },
    rollupOptions: { input: pages.map(page => join(import.meta.dirname, 'src', `${page}.html`)) },
  },
});
