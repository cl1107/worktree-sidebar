import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import solidPlugin from '@solidjs/vite-plugin';

export default defineConfig({
	plugins: [solidPlugin()],
	base: './',
	build: {
		outDir: resolve(import.meta.dirname, 'media'),
		emptyOutDir: false,
		cssCodeSplit: false,
		sourcemap: false,
		minify: 'oxc',
		lib: {
			entry: resolve(import.meta.dirname, 'webview/index.tsx'),
			name: 'WorktreeSidebarWebview',
			formats: ['iife'],
			fileName: () => 'webview.js',
		},
		rollupOptions: {
			output: {
				assetFileNames: (assetInfo) => {
					const name = assetInfo.names?.[0] ?? assetInfo.name ?? '';
					if (name.endsWith('.css')) {
						return 'webview.css';
					}
					return '[name][extname]';
				},
			},
		},
	},
});
