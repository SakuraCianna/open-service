import { defineConfig, type Plugin, type ResolvedConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { lstat, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';

function precompressedAssets(): Plugin {
  const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const compressBrotli = promisify(brotliCompress);
  const compressGzip = promisify(gzip);
  let config: ResolvedConfig;

  async function verifyDirectory(directory: string) {
    const rel = relative(projectRoot, directory);
    if (isAbsolute(rel) || rel === '..' || rel.startsWith('../') || rel.startsWith('..\\')) {
      throw new Error('Build output must stay inside the project directory');
    }
    for (let current = directory; ; current = dirname(current)) {
      if ((await lstat(current)).isSymbolicLink()) throw new Error('Build output cannot contain links');
      if (dirname(current) === current) break;
    }
    if (relative(directory, await realpath(directory)) !== '') {
      throw new Error('Build output cannot resolve through a different directory');
    }
  }

  async function compressDirectory(directory: string) {
    await verifyDirectory(directory);
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = resolve(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error('Build output cannot contain links');
      if (entry.isDirectory()) {
        await compressDirectory(path);
      } else if (entry.isFile() && /\.(?:html|css|js|mjs|json|svg|txt|xml)$/i.test(entry.name)) {
        const source = await readFile(path);
        const variants = await Promise.all([
          compressBrotli(source, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }),
          compressGzip(source, { level: 9 }),
        ]);
        for (const [index, extension] of ['.br', '.gz'].entries()) {
          if (variants[index].length < source.length) {
            await writeFile(path + extension, variants[index], { flag: 'wx' });
          }
        }
      }
    }
  }

  return {
    name: 'precompressed-assets',
    apply: 'build',
    configResolved(resolved) { config = resolved; },
    async closeBundle() {
      await compressDirectory(resolve(config.root, config.build.outDir));
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), precompressedAssets()],
  server: {
    port: 5173,
    proxy: {
      '^/applio/gradio(?:[/?]|$)': {
        target: 'http://127.0.0.1:21021',
        changeOrigin: true,
        ws: true,
      },
      '/api': {
        target: 'http://127.0.0.1:21021',
        changeOrigin: true,
        ws: true,
      },
    },
  },
});
