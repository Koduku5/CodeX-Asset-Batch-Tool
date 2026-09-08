import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { resolve } from 'node:path';
const root=resolve(import.meta.dirname,'../../..');
const server=await createServer({configFile:false,root,plugins:[react(),tailwindcss()],resolve:{alias:{'@':resolve(root,'src/ui')}},server:{host:'127.0.0.1',port:4244,strictPort:true}});
await server.listen(); console.log('UI14 browser capability verification: http://127.0.0.1:4244/.scratch/ui-interaction/verification14/gallery.html');
process.on('SIGINT',async()=>{await server.close();process.exit(0)});
