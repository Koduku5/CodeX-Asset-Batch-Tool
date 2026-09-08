import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { resolve } from 'node:path';
const root = resolve(import.meta.dirname, '../../..');
const server = await createServer({ configFile: false, root, plugins: [react(), tailwindcss()], resolve: { alias: { '@': resolve(root, 'src/ui') } }, server: { host: '127.0.0.1', port: 4228, strictPort: true } });
await server.listen(); console.log('Series gallery fixture: http://127.0.0.1:4228/.scratch/ui-interaction/verification08/gallery.html');
