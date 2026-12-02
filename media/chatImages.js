(() => {
	'use strict';

	const maxImages = 4;
	const maxBytes = 4 * 1024 * 1024;
	const maxTotalBytes = 8 * 1024 * 1024;
	const mimeTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
	const extensions = new Map([
		['png', 'image/png'], ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'],
		['gif', 'image/gif'], ['webp', 'image/webp'],
	]);
	const dataUrl = image => `data:${image.mimeType};base64,${image.data}`;
	const byteLength = data => data.length * 3 / 4 - (data.endsWith('==') ? 2 : Number(data.endsWith('=')));
	function supportedMime(file) {
		if (mimeTypes.has(file.type)) {
			return file.type;
		}
		if (!file.type || file.type === 'application/octet-stream') {
			return extensions.get(file.name.split('.').pop()?.toLowerCase());
		}
	}
	const isImage = file => file.type.startsWith('image/') || Boolean(supportedMime(file));

	function readFile(file) {
		return new Promise((resolve, reject) => {
			const reader = new FileReader();
			reader.addEventListener('load', () => {
				const result = reader.result;
				if (typeof result !== 'string' || !result.includes(',')) {
					reject(new Error('Could not read the image file.'));
					return;
				}
				resolve(result.slice(result.indexOf(',') + 1));
			}, { once: true });
			reader.addEventListener('error', () => reject(reader.error), { once: true });
			reader.readAsDataURL(file);
		});
	}

	function restoreImages(saved) {
		if (!Array.isArray(saved) || saved.length > maxImages) {
			return [];
		}
		const images = [];
		let total = 0;
		for (const image of saved) {
			if (typeof image?.id !== 'string' || typeof image.name !== 'string' || !mimeTypes.has(image.mimeType)
				|| typeof image.data !== 'string' || image.data.length > Math.ceil(maxBytes / 3) * 4
				|| image.data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(image.data)) {
				continue;
			}
			const size = byteLength(image.data);
			if (size > maxBytes || total + size > maxTotalBytes) {
				continue;
			}
			images.push(image);
			total += size;
		}
		return images;
	}

	let preview;

	function openPreview(source, name) {
		if (!preview) {
			const dialog = document.createElement('dialog');
			dialog.className = 'chat-image-dialog';
			dialog.setAttribute('aria-label', 'Image preview');
			const close = document.createElement('button');
			close.type = 'button';
			close.className = 'secondary';
			close.textContent = '×';
			close.setAttribute('aria-label', 'Close image preview');
			close.autofocus = true;
			close.addEventListener('click', () => dialog.close());
			dialog.addEventListener('click', event => {
				if (event.target === dialog) {
					dialog.close();
				}
			});
			const image = document.createElement('img');
			dialog.addEventListener('close', () => {
				if (!dialog.open) {
					image.removeAttribute('src');
				}
			});
			dialog.append(close, image);
			document.body.append(dialog);
			preview = { dialog, image };
		}
		const { dialog, image } = preview;
		image.src = source;
		image.alt = name;
		dialog.showModal();
	}

	function thumbnail(source, name, inTranscript = false) {
		const button = document.createElement('button');
		button.type = 'button';
		button.className = 'chat-image-thumbnail';
		button.setAttribute('aria-label', 'Enlarge ' + name);
		const image = document.createElement('img');
		image.src = source;
		image.alt = '';
		if (inTranscript) {
			image.className = 'chat-transcript-image';
			image.loading = 'lazy';
		}
		button.append(image);
		button.addEventListener('click', () => openPreview(source, name));
		return button;
	}

	function create({ saved, changed, controlsChanged }) {
		const list = document.getElementById('chat-images');
		const picker = document.getElementById('chat-image-input');
		const add = document.getElementById('chat-image-add');
		const error = document.getElementById('chat-image-error');
		const prompt = document.getElementById('prompt');
		let images = restoreImages(saved);
		let pickingDisabled = false;
		let reading = false;

		picker.accept = [...mimeTypes, ...Array.from(extensions.keys(), ext => '.' + ext)].join(',');

		function showError(message) {
			error.textContent = message ?? '';
			error.hidden = !message;
		}

		function render() {
			list.replaceChildren(...images.map(image => {
				const item = document.createElement('li');
				item.className = 'chat-image-attachment';
				const name = document.createElement('span');
				name.className = 'chat-image-name';
				name.textContent = image.name;
				name.title = image.name;
				const remove = document.createElement('button');
				remove.type = 'button';
				remove.textContent = '×';
				remove.className = 'secondary';
				remove.setAttribute('aria-label', `Remove ${image.name}`);
				remove.addEventListener('click', () => {
					images = images.filter(item => item.id !== image.id);
					showError();
					render();
					changed();
					prompt.focus();
				});
				item.append(thumbnail(dataUrl(image), image.name), name, remove);
				return item;
			}));
			list.hidden = !images.length;
		}

		async function addFiles(files) {
			if (!files.length || pickingDisabled || reading) {
				return;
			}
			reading = true;
			controlsChanged();
			let problem;
			let attached = false;
			try {
				for (const file of files) {
					if (images.length >= maxImages) {
						problem = 'Attach up to 4 images.';
						break;
					}
					const mimeType = supportedMime(file);
					if (!mimeType) {
						problem = 'Attach a PNG, JPEG, GIF, or WebP image.';
						continue;
					}
					if (!file.size || file.size > maxBytes) {
						problem = 'Each image must be between 1 byte and 4 MiB.';
						continue;
					}
					const used = images.reduce((total, image) => total + byteLength(image.data), 0);
					if (used + file.size > maxTotalBytes) {
						problem = 'Images must total 8 MiB or less.';
						continue;
					}
					const name = file.name || 'Clipboard image';
					try {
						const image = { id: crypto.randomUUID(), name, mimeType, data: await readFile(file) };
						const preview = new Image();
						preview.src = dataUrl(image);
						await preview.decode();
						images.push(image);
						attached = true;
					} catch {
						problem = `Could not read image ${name}.`;
					}
				}
			} finally {
				reading = false;
				showError(problem);
				if (attached) {
					render();
					changed();
				}
				controlsChanged();
			}
		}

		add.addEventListener('click', () => picker.click());
		picker.addEventListener('change', () => {
			const files = Array.from(picker.files);
			picker.value = '';
			void addFiles(files);
			prompt.focus();
		});
		prompt.addEventListener('paste', event => {
			const files = Array.from(event.clipboardData?.files ?? []).filter(isImage);
			if (!files.length || pickingDisabled || reading) {
				return;
			}
			event.preventDefault();
			void addFiles(files);
		});

		render();
		return {
			get reading() { return reading; },
			get items() { return images; },
			restore(saved) { images = restoreImages(saved); render(); },
			setAvailable(available, enabled) {
				pickingDisabled = !available || !enabled;
				add.hidden = !available;
				add.disabled = pickingDisabled || reading;
			},
			drop(transfer) {
				const files = Array.from(transfer?.files ?? []).filter(isImage);
				if (files.length && !pickingDisabled) {
					void addFiles(files);
				}
				return files;
			},
			clear(ids) {
				const sent = new Set(ids);
				images = images.filter(image => !sent.has(image.id));
				showError();
				render();
			},
		};
	}

	function installMarkdownImages(markdown, transcript, postMessage) {
		const escape = markdown.utils.escapeHtml;
		const pending = new Map();
		markdown.renderer.rules.image = (tokens, index, options, _env, renderer) => {
			const token = tokens[index];
			const alt = escape(renderer.renderInlineAsText(token.children ?? [], options, {}));
			const src = token.attrGet('src');
			if (!src || src.length > 4096 || src.startsWith('#') || /^[\\/]{2}/.test(src)
				|| (/^[a-z][a-z\d+.-]*:/i.test(src) && !/^[a-z]:[\\/]/i.test(src))) {
				return alt;
			}
			return `<button type="button" class="secondary chat-image-preview" data-image-source="${escape(src)}" data-image-alt="${alt}">${alt ? 'Preview ' + alt : 'Preview image'}</button>`;
		};

		transcript.addEventListener('click', event => {
			const button = event.target.closest('.chat-image-preview');
			if (!button || pending.size >= maxImages) {
				return;
			}
			const request = crypto.randomUUID();
			button.disabled = true;
			const timer = setTimeout(() => {
				pending.delete(request);
				button.disabled = false;
			}, 15000);
			pending.set(request, { button, timer });
			postMessage({ type: 'readChatImage', request, source: button.dataset.imageSource });
		});
		return update => {
			if (update?.type !== 'chatImage') {
				return;
			}
			const entry = pending.get(update.request);
			if (!entry) {
				return;
			}
			pending.delete(update.request);
			clearTimeout(entry.timer);
			const { button } = entry;
			if (typeof update.src !== 'string' || !/^data:image\/(?:png|jpeg|gif|webp);base64,/.test(update.src)) {
				button.disabled = false;
				button.textContent = 'Image unavailable. Retry';
				return;
			}
			const image = document.createElement('img');
			image.className = 'chat-transcript-image';
			image.alt = button.dataset.imageAlt;
			image.addEventListener('error', () => {
				button.disabled = false;
				button.textContent = 'Image unavailable. Retry';
				image.replaceWith(button);
			}, { once: true });
			image.src = update.src;
			image.loading = 'lazy';
			button.replaceWith(image);
		};
	}

	window.chatImages = { create, installMarkdownImages, thumbnail, dataUrl };
})();
