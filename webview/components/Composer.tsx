import { WorktreePicker } from './WorktreePicker';
import { createEffect, createMemo, For, onSettled, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import {
	ArrowUpIcon,
	AtIcon,
	CloseIcon,
	FileIcon,
	ImageIcon,
	SkillIcon,
	SteerIcon,
	StopIcon,
} from '../icons';
import { useChat } from '../store/chatStore';
import { IMAGE_ACCEPT, RING_CIRCUMFERENCE, imageDataUrl, isImageFile } from '../utils';
import { type CompletionController, CompletionPopup } from './CompletionPopup';
import { AgentPicker } from './AgentPicker';
import { ModelPickers } from './ModelPickers';
import { PermissionPicker } from './PermissionPicker';
import { QueuedList } from './QueuedList';

export function Composer(): JSX.Element {
	const chat = useChat();

	let promptEl: HTMLTextAreaElement | undefined;
	let fileInputEl: HTMLInputElement | undefined;
	let ringFillEl: SVGCircleElement | undefined;
	let completionCtrl: CompletionController | undefined;

	const usageMeta = createMemo(() => {
		const usage = chat.store.serverState?.usage;
		if (!usage) {
			return null;
		}
		const percent = Math.max(0, Math.min(100, Math.round((100 * usage.used) / usage.limit)));
		const label = `${usage.used.toLocaleString()} / ${usage.limit.toLocaleString()} context tokens (${percent}%)`;
		return {
			percent,
			label,
			critical: percent >= 85,
			offset: RING_CIRCUMFERENCE * (1 - percent / 100),
		};
	});

	// CSP-safe CSSOM stroke updates (avoids inline style="" attributes blocked by strict CSP).
	createEffect(
		() => usageMeta(),
		(meta) => {
			if (!ringFillEl || !meta) {
				return;
			}
			ringFillEl.style.strokeDasharray = `${RING_CIRCUMFERENCE}`;
			ringFillEl.style.strokeDashoffset = `${meta.offset}`;
		},
	);

	// Keep textarea value synchronized cleanly without disturbing caret while typing.
	createEffect(
		() => chat.promptText(),
		(value) => {
			if (promptEl && promptEl.value !== value) {
				promptEl.value = value;
			}
		},
	);

	onSettled(() => {
		chat.hooks.setPromptFocus(() => promptEl?.focus());

		// Image drop handler (capture phase, same precedence as original codex.js)
		const onDocDragOver = (event: DragEvent) => {
			if (event.dataTransfer?.types.includes('Files')) {
				event.preventDefault();
			}
		};
		const onDocImageDrop = (event: DragEvent) => {
			if (chat.handleDroppedFiles(event.dataTransfer)) {
				event.preventDefault();
				event.stopImmediatePropagation();
			}
		};
		document.addEventListener('dragover', onDocDragOver);
		document.addEventListener('drop', onDocImageDrop, true);

		// Worktree file drag-and-drop
		const cleanupFileDrag: Array<() => void> = [];
		if (chat.boot.files) {
			const uriListTypes = ['application/vnd.code.uri-list', 'text/uri-list'];
			const isFileDrag = (transfer: DataTransfer | null) =>
				Boolean(transfer?.types.some(type => type === 'Files' || type === 'resourceurls' || uriListTypes.includes(type)));

			const onDragEnterOver = (event: DragEvent) => {
				if (chat.canDropFiles() && isFileDrag(event.dataTransfer)) {
					event.preventDefault();
					if (event.dataTransfer) {
						event.dataTransfer.dropEffect = 'copy';
					}
					chat.setFileDragging(true);
				}
			};
			const onDragLeave = (event: DragEvent) => {
				if (!event.relatedTarget) {
					chat.setFileDragging(false);
				}
			};
			const onFileDrop = (event: DragEvent) => {
				chat.setFileDragging(false);
				const transfer = event.dataTransfer;
				if (!chat.canDropFiles() || !isFileDrag(transfer) || !transfer) {
					return;
				}
				event.preventDefault();
				event.stopPropagation();
				const uris = uriListTypes.flatMap(type =>
					transfer.getData(type).split(/\r?\n/).filter(uri => uri.startsWith('file:')),
				);
				const resources = transfer.getData('resourceurls');
				if (resources) {
					try {
						const files: unknown = JSON.parse(resources);
						if (Array.isArray(files)) {
							for (const uri of files) {
								if (typeof uri === 'string' && uri.startsWith('file:')) {
									uris.push(uri);
								}
							}
						}
					} catch {
						// URI lists also carry the file paths when supplied by the drag source.
					}
				}
				chat.postMessage({ type: 'dropFiles', uris });
			};

			document.addEventListener('dragenter', onDragEnterOver);
			document.addEventListener('dragover', onDragEnterOver);
			document.addEventListener('dragleave', onDragLeave);
			document.addEventListener('drop', onFileDrop);
			cleanupFileDrag.push(() => {
				document.removeEventListener('dragenter', onDragEnterOver);
				document.removeEventListener('dragover', onDragEnterOver);
				document.removeEventListener('dragleave', onDragLeave);
				document.removeEventListener('drop', onFileDrop);
			});
		}

		return () => {
			document.removeEventListener('dragover', onDocDragOver);
			document.removeEventListener('drop', onDocImageDrop, true);
			for (const fn of cleanupFileDrag) {
				fn();
			}
		};
	});

	const toolsDisabled = createMemo(() => chat.isComposeBlocked() || chat.isActionInProgress());
	const isQueueMode = createMemo(() => Boolean(chat.store.serverState?.canQueue));
	const sendTitle = createMemo(() => (isQueueMode() ? 'Queue message' : 'Send message'));
	const imageAvailability = () => chat.canAttachImages();

	return (
		<form
			id="composer"
			class={{ 'file-drag': chat.fileDragging() }}
			onSubmit={(event) => {
				event.preventDefault();
				chat.submit(false);
			}}
		>
			<div id="chat-status">
				<div id="status" role="status" data-active={String(Boolean(chat.statusText()))}>
					{chat.statusText()}
				</div>
				<div
					id="context-usage"
					class="context-usage"
					role="meter"
					aria-label="Context usage"
					aria-valuemin={0}
					aria-valuemax={100}
					aria-valuenow={usageMeta()?.percent ?? 0}
					aria-valuetext={usageMeta()?.label}
					title={usageMeta()?.label}
					data-critical={String(Boolean(usageMeta()?.critical))}
					hidden={!usageMeta()}
				>
					<svg class="context-ring" viewBox="0 0 16 16" aria-hidden="true">
						<circle class="context-ring-track" cx="8" cy="8" r="6" />
						<circle ref={(el) => { ringFillEl = el; }} class="context-ring-fill" cx="8" cy="8" r="6" />
					</svg>
					<span id="context-usage-text" class="context-usage-text">
						{usageMeta() ? `${usageMeta()!.percent}%` : ''}
					</span>
				</div>
			</div>

			<div id="error" role="alert" hidden={!chat.displayError()}>
				{chat.displayError()}
			</div>

			<QueuedList />

			<div id="composer-box" class="chat-completion-anchor">
				<ul id="chat-images" aria-label="Image attachments" hidden={!chat.draftImages().length}>
					<For each={chat.draftImages()} keyed={image => image.id}>
						{(image) => {
							const src = createMemo(() => imageDataUrl(image()));
							return (
								<li class="chat-image-attachment">
									<button
										type="button"
										class="chat-image-thumbnail"
										aria-label={`Enlarge ${image().name}`}
										onClick={() => chat.setPreviewImage({ src: src(), name: image().name })}
									>
										<img src={src()} alt="" />
									</button>
									<span class="chat-image-name" title={image().name}>{image().name}</span>
									<button
										type="button"
										class="secondary"
										aria-label={`Remove ${image().name}`}
										onClick={() => chat.removeDraftImage(image().id)}
									>
										×
									</button>
								</li>
							);
						}}
					</For>
				</ul>

				<div id="chat-image-error" role="alert" hidden={!chat.imageError()}>
					{chat.imageError()}
				</div>

				<ul id="attachments" aria-label="Attached worktree files" hidden={!chat.store.attachments.length}>
					<For each={chat.store.attachments}>
						{relative => (
							<li class="attachment">
								<FileIcon />
								<span class="attachment-name" title={relative}>{relative}</span>
								<button
									type="button"
									class="ghost icon-btn attachment-remove"
									aria-label={`Remove ${relative}`}
									onClick={() => chat.removeAttachment(relative)}
								>
									<CloseIcon />
								</button>
							</li>
						)}
					</For>
				</ul>

				<textarea
					id="prompt"
					ref={(el) => {
						promptEl = el;
					}}
					aria-label={`Message ${chat.activeAgentLabel()}`}
					aria-autocomplete="list"
					aria-controls="chat-completion-list"
					placeholder={`Message ${chat.activeAgentLabel()}…`}
					rows={2}
					onInput={(event) => {
						chat.updatePromptText(event.currentTarget.value, true);
						completionCtrl?.handleInput();
					}}
					onBlur={() => {
						chat.flushDraftPersist(true);
						completionCtrl?.handleBlur();
					}}
					onCompositionStart={() => completionCtrl?.handleCompositionStart()}
					onCompositionEnd={() => completionCtrl?.handleCompositionEnd()}
					onPaste={(event) => {
						const files = Array.from(event.clipboardData?.files ?? []).filter(isImageFile);
						const avail = imageAvailability();
						if (!files.length || !avail.available || !avail.enabled || chat.readingImages()) {
							return;
						}
						event.preventDefault();
						void chat.addImageFiles(files);
					}}
					onKeyDown={(event) => {
						if (completionCtrl?.handleKeyDown(event)) {
							return;
						}
						if (event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.isComposing && event.keyCode !== 229) {
							event.preventDefault();
							chat.submit(false);
						}
					}}
				/>

				<div id="actions">
					<Show when={chat.boot.sidebarId}>
						<WorktreePicker worktrees={chat.worktrees()} cwd={chat.boot.cwd} newChat
							onSelect={cwd => chat.postMessage({ type: 'selectWorktree', cwd })} />
					</Show>
					<div class="composer-tools">
						<button
							id="chat-image-add"
							class="ghost icon-btn"
							type="button"
							aria-label="Attach images"
							title="Attach images"
							hidden={!imageAvailability().available}
							disabled={!imageAvailability().available || !imageAvailability().enabled || chat.readingImages()}
							onClick={() => fileInputEl?.click()}
						>
							<ImageIcon />
						</button>
						<input
							id="chat-image-input"
							ref={(el) => { fileInputEl = el; }}
							type="file"
							multiple
							accept={IMAGE_ACCEPT}
							hidden
							onChange={(event) => {
								const files = Array.from(event.currentTarget.files ?? []);
								event.currentTarget.value = '';
								void chat.addImageFiles(files);
								promptEl?.focus();
							}}
						/>
						<button
							id="reference"
							class="ghost icon-btn"
							type="button"
							aria-label="Reference a file or symbol (@)"
							title="Reference a file or symbol (@)"
							disabled={toolsDisabled()}
							onClick={() => chat.hooks.openCompletion('reference')}
						>
							<AtIcon />
						</button>
						<button
							id="skill"
							class="ghost tool-btn"
							type="button"
							aria-label="Choose a skill or command"
							title="Choose a skill or command"
							disabled={toolsDisabled()}
							onClick={() => chat.hooks.openCompletion('skill')}
						>
							<SkillIcon />
							<span>Skill</span>
						</button>
						<PermissionPicker
							id="permissions"
							picker={chat.permissionPicker()}
							fallbackLabel={chat.store.serverState?.permission}
							disabled={toolsDisabled()}
							open={chat.openMenu() === 'permission'}
							openMenu={() => {
								chat.hooks.closeCompletion();
								chat.setOpenMenu('permission');
							}}
							closeMenu={() => {
								if (chat.openMenu() === 'permission') chat.setOpenMenu(null);
							}}
							choose={chat.choosePermission}
						/>
					</div>

					<div class="composer-right">
						<div class="picker-group">
							<AgentPicker />
							<Show when={chat.boot.model}>
								<ModelPickers disabled={toolsDisabled()} />
							</Show>
						</div>
						<div class="submit-actions">
							<button
								id="steer"
								class="ghost tool-btn steer-btn"
								type="button"
								title="Send to the running turn"
								hidden={!chat.store.serverState?.canSteer}
								disabled={!chat.canSteer()}
								onClick={() => chat.submit(true)}
							>
								<SteerIcon />
								<span>Steer</span>
							</button>
							<button
								id="stop"
								class="stop-btn"
								type="button"
								aria-label="Stop"
								title="Stop"
								hidden={!chat.store.serverState?.canStop}
								disabled={chat.stopping()}
								onClick={() => chat.stopTurn()}
							>
								<StopIcon />
							</button>
							<button
								id="send"
								type="submit"
								aria-label={sendTitle()}
								title={sendTitle()}
								disabled={!chat.canSubmit()}
							>
								<Show when={isQueueMode()} fallback={<ArrowUpIcon />}>
									Queue
								</Show>
							</button>
						</div>
					</div>
				</div>

				<CompletionPopup
					getPromptEl={() => promptEl}
					onReady={(ctrl) => {
						completionCtrl = ctrl;
					}}
				/>
			</div>
		</form>
	);
}
