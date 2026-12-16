import { createEffect, createSignal } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { PlusIcon } from '../icons';
import { useChat } from '../store/chatStore';

type PreviewImage = { src: string; name: string };

const MAX_ZOOM = 8;
const ZOOM_STEP = 1.5;

export function ImagePreview(props: { image: PreviewImage | null; close: () => void }): JSX.Element {
	let dialogEl!: HTMLDialogElement;
	let viewport!: HTMLDivElement;
	let imgEl!: HTMLImageElement;
	const [scale, setScale] = createSignal(1);
	const [fitScale, setFitScale] = createSignal(1);
	const fitted = () => scale() === fitScale();
	const zoomLabel = () => {
		if (!fitted()) {
			return 'Fit';
		}
		return scale() < 1 ? '1:1' : '2×';
	};

	let drag: { id: number; x: number; y: number; left: number; top: number } | undefined;
	let dragged = false;

	function applyScale(next: number) {
		imgEl.style.width = `${imgEl.naturalWidth * next}px`;
		setScale(next);
	}

	function zoomTo(requested: number, point?: MouseEvent) {
		const next = Math.max(fitScale(), Math.min(MAX_ZOOM, requested));
		if (next === scale() || !imgEl.naturalWidth) {
			return;
		}
		const bounds = viewport.getBoundingClientRect();
		const image = imgEl.getBoundingClientRect();
		const x = point ? point.clientX - bounds.left : viewport.clientWidth / 2;
		const y = point ? point.clientY - bounds.top : viewport.clientHeight / 2;
		// Keep the same image pixel under the pointer, including when a centered image starts overflowing.
		const ratio = next / scale();
		applyScale(next);
		viewport.scrollLeft = (bounds.left + x - image.left) * ratio - x;
		viewport.scrollTop = (bounds.top + y - image.top) * ratio - y;
	}

	function fitImage() {
		if (!imgEl.naturalWidth || !viewport.offsetWidth || !viewport.offsetHeight) {
			return;
		}
		const fit = Math.min(1, viewport.offsetWidth / imgEl.naturalWidth, viewport.offsetHeight / imgEl.naturalHeight);
		setFitScale(fit);
		applyScale(fit);
	}

	function toggleZoom(point?: MouseEvent) {
		if (fitted()) {
			zoomTo(scale() < 1 ? 1 : 2, point);
		} else {
			fitImage();
		}
	}

	function handleWheel(event: WheelEvent) {
		if (!event.deltaY || event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
			return;
		}
		event.preventDefault();
		const delta = event.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? event.deltaY : event.deltaY * 16;
		zoomTo(scale() * Math.exp(-delta * 0.003), event.target === imgEl ? event : undefined);
	}

	function startDrag(event: PointerEvent) {
		if (!event.isPrimary || event.button !== 0) {
			return;
		}
		dragged = false;
		if (!fitted()) {
			imgEl.setPointerCapture(event.pointerId);
			drag = {
				id: event.pointerId,
				x: event.clientX,
				y: event.clientY,
				left: viewport.scrollLeft,
				top: viewport.scrollTop,
			};
		}
	}

	function moveDrag(event: PointerEvent) {
		if (!drag || drag.id !== event.pointerId) {
			return;
		}
		const dx = event.clientX - drag.x;
		const dy = event.clientY - drag.y;
		if (dragged || Math.hypot(dx, dy) > 3) {
			dragged = true;
			viewport.scrollLeft = drag.left - dx;
			viewport.scrollTop = drag.top - dy;
		}
	}

	createEffect(
		() => props.image,
		(preview) => {
			if (!preview) {
				dialogEl.close();
				return;
			}
			imgEl.src = preview.src;
			imgEl.alt = preview.name;
			dialogEl.showModal();
			const observer = new ResizeObserver(fitImage);
			observer.observe(viewport, { box: 'border-box' });
			return () => observer.disconnect();
		},
	);

	return (
		<dialog
			ref={(el) => { dialogEl = el; }}
			class="chat-image-dialog"
			aria-label="Image preview"
			onClick={(event) => {
				if (event.target === dialogEl || event.target === viewport) {
					dialogEl.close();
				}
			}}
			onClose={() => {
				imgEl.removeAttribute('src');
				props.close();
			}}
		>
			<div class="chat-image-toolbar">
				<button
					type="button"
					class="ghost icon-btn"
					aria-label="Zoom out"
					disabled={fitted()}
					onClick={() => zoomTo(scale() / ZOOM_STEP)}
				>
					−
				</button>
				<span>{Math.round(scale() * 100)}%</span>
				<button
					type="button"
					class="ghost icon-btn"
					aria-label="Zoom in"
					disabled={scale() >= MAX_ZOOM}
					onClick={() => zoomTo(scale() * ZOOM_STEP)}
				>
					<PlusIcon />
				</button>
				<button type="button" class="ghost" onClick={() => toggleZoom()}>
					{zoomLabel()}
				</button>
				<button
					type="button"
					class="ghost icon-btn"
					aria-label="Close image preview"
					autofocus
					onClick={() => dialogEl.close()}
				>
					×
				</button>
			</div>
			<div ref={(el) => { viewport = el; }} class="chat-image-viewport" onWheel={handleWheel}>
				<img
					ref={(el) => { imgEl = el; }}
					alt=""
					draggable={false}
					class={{ zoomed: !fitted() }}
					onLoad={fitImage}
					onPointerDown={startDrag}
					onPointerMove={moveDrag}
					onLostPointerCapture={() => { drag = undefined; }}
					onClick={(event) => {
						if (!dragged) {
							toggleZoom(event);
						}
					}}
				/>
			</div>
		</dialog>
	);
}

export function ImagePreviewDialog(): JSX.Element {
	const chat = useChat();
	return <ImagePreview image={chat.previewImage()} close={() => chat.setPreviewImage(null)} />;
}
