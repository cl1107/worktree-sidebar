import { createEffect } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { useChat } from '../store/chatStore';

export function ImagePreviewDialog(): JSX.Element {
	const chat = useChat();
	let dialogEl: HTMLDialogElement | undefined;
	let imgEl: HTMLImageElement | undefined;

	createEffect(
		() => chat.previewImage(),
		(preview) => {
			if (!dialogEl || !imgEl) {
				return;
			}
			if (preview) {
				imgEl.src = preview.src;
				imgEl.alt = preview.name;
				if (!dialogEl.open) {
					dialogEl.showModal();
				}
			} else if (dialogEl.open) {
				dialogEl.close();
			}
		},
	);

	return (
		<dialog
			ref={(el) => { dialogEl = el; }}
			class="chat-image-dialog"
			aria-label="Image preview"
			onClick={(event) => {
				if (event.target === dialogEl) {
					dialogEl.close();
				}
			}}
			onClose={() => {
				if (imgEl) {
					imgEl.removeAttribute('src');
				}
				chat.setPreviewImage(null);
			}}
		>
			<button
				type="button"
				class="secondary"
				aria-label="Close image preview"
				autofocus
				onClick={() => dialogEl?.close()}
			>
				×
			</button>
			<img ref={(el) => { imgEl = el; }} alt="" />
		</dialog>
	);
}
