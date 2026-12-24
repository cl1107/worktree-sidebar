import { createMemo, createSignal, For, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { ChevronRightIcon, CopyIcon, FileIcon } from '../icons';
import { flashCopiedButton } from '../markdown';
import { useChat } from '../store/chatStore';
import { parseUserMessage } from '../userMessage';
import { activityDescription, isAnswerEntry, statusCategory } from '../utils';
import { MarkdownView } from './MarkdownView';

export function EntryView(props: { id: string }): JSX.Element {
	const chat = useChat();
	const entry = createMemo(() => chat.store.entries[props.id]);

	const isUser = createMemo(() => entry()?.label === 'You');
	const isFolded = createMemo(() => Boolean(entry()?.folded));
	const isMarkdown = createMemo(() => !isFolded() && !isUser());
	const isSettled = createMemo(() => {
		const turnId = entry()?.turnId;
		return !turnId || chat.effectiveActiveTurn() !== turnId;
	});
	const [stepExpanded, setStepExpanded] = createSignal(false);
	const tone = createMemo(() => statusCategory(entry()?.status));
	const description = createMemo(() => {
		const current = entry();
		return current && current.folded ? activityDescription(current, tone()) : '';
	});
	const isAnswer = createMemo(() => {
		const current = entry();
		return current ? isAnswerEntry(current) : false;
	});
	const parsedUser = createMemo(() => {
		const current = entry();
		if (!current || current.label !== 'You') {
			return null;
		}
		return parseUserMessage(current.text, current.images, current.imagePaths, current.imageNames);
	});

	let copyBtn: HTMLButtonElement | undefined;
	let copyLabel: HTMLSpanElement | undefined;

	const renderMedia = () => (
		<Show when={entry()?.images.length}>
			<div class="message-media">
				<For each={entry()?.images ?? []}>
					{src => (
						<button
							type="button"
							class="chat-image-thumbnail"
							aria-label="Enlarge attached image"
							onClick={() => chat.setPreviewImage({ src, name: 'attached image' })}
						>
							<img class="chat-transcript-image" src={src} alt="" loading="lazy" />
						</button>
					)}
				</For>
			</div>
		</Show>
	);

	const renderUserAttachments = () => (
		<Show when={(parsedUser()?.images.length ?? 0) > 0 || (parsedUser()?.files.length ?? 0) > 0}>
			<div class={['user-attachments', { 'has-images': (parsedUser()?.images.length ?? 0) > 0 }]}>
				<For each={parsedUser()?.images ?? []}>
					{image => (
						<button
							type="button"
							class="user-image-thumb"
							aria-label={`Enlarge ${image.name}`}
							title={image.name}
							onClick={() => chat.setPreviewImage({ src: image.src, name: image.name })}
						>
							<img src={image.src} alt={image.name} loading="lazy" />
						</button>
					)}
				</For>
				<For each={parsedUser()?.files ?? []}>
					{file => (
						<Show
							when={(parsedUser()?.images.length ?? 0) > 0}
							fallback={
								<button
									type="button"
									class="user-file-pill"
									title={file.lines ? `${file.path} (lines ${file.lines})` : file.path}
									onClick={() => chat.postMessage({ type: 'openLink', href: file.href })}
								>
									<FileIcon class="icon user-file-pill-icon" />
									<span class="user-file-pill-name">{file.name}</span>
									<Show when={file.lines}>
										{lines => <span class="user-file-pill-lines">{lines()}</span>}
									</Show>
								</button>
							}
						>
							<button
								type="button"
								class="user-file-card"
								title={file.lines ? `${file.path} (lines ${file.lines})` : file.path}
								onClick={() => chat.postMessage({ type: 'openLink', href: file.href })}
							>
								<span class="user-file-badge" aria-hidden="true">
									<Show when={file.ext} fallback={<FileIcon class="icon" />}>
										{ext => ext()}
									</Show>
								</span>
								<span class="user-file-card-meta">
									<span class="user-file-card-name">{file.displayName}</span>
									<Show when={file.lines}>
										{lines => <span class="user-file-card-lines">{lines()}</span>}
									</Show>
								</span>
							</button>
						</Show>
					)}
				</For>
			</div>
		</Show>
	);

	const renderBodyAndDetail = () => (
		<>
			<Show
				when={isMarkdown()}
				fallback={
					<div class="entry-body" hidden={!entry()?.text}>
						{entry()?.text ?? ''}
					</div>
				}
			>
				<MarkdownView text={entry()?.text ?? ''} settled={isSettled()} />
			</Show>
			<Show when={entry()?.detail}>
				{detail => <pre class="entry-detail">{detail()}</pre>}
			</Show>
		</>
	);

	const renderActions = () => (
		<div class={['message-actions', { 'has-turn': Boolean(entry()?.turnId) && !entry()?.optimistic }]}>
			<Show when={isMarkdown()}>
				<button
					ref={(el) => { copyBtn = el; }}
					type="button"
					class="ghost-action copy-message"
					aria-label="Copy response as Markdown"
					onClick={() => {
						const current = entry();
						if (!current) {
							return;
						}
						chat.postMessage({ type: 'copyResponse', text: current.text });
						if (copyBtn) {
							flashCopiedButton(copyBtn, copyLabel ?? null, 'Copy');
						}
					}}
				>
					<CopyIcon />
					<span ref={(el) => { copyLabel = el; }}>Copy</span>
				</button>
			</Show>
			<Show when={!isFolded()}>
				<button
					type="button"
					class="ghost-action row-fork"
					onClick={() => chat.postMessage({ type: 'rowFork', id: props.id })}
				>
					<span>Fork</span>
				</button>
				<Show when={isUser()}>
					<button
						type="button"
						class="ghost-action row-fork"
						onClick={() => chat.postMessage({ type: 'rowRewind', id: props.id })}
					>
						<span>Rewind</span>
					</button>
				</Show>
			</Show>
			<button
				type="button"
				class="ghost-action diff-action"
				hidden={!entry()?.hasDiff}
				onClick={() => chat.postMessage({ type: 'openDiff', id: props.id })}
			>
				<span>Open diff</span>
			</button>
		</div>
	);

	return (
		<Show when={entry()}>
			<Show
				when={isFolded()}
				fallback={
					<Show
						when={isUser()}
						fallback={
							<article
								class={['entry', 'reply', { optimistic: Boolean(entry()?.optimistic) }]}
								data-phase={entry()?.phase ?? ''}
								data-answer={String(isAnswer())}
							>
								<div class="entry-heading">
									<span class="entry-label">{entry()?.label ?? ''}</span>
									<span class="step-preview" />
									<span class="entry-status" data-tone={tone()}>{entry()?.status ?? ''}</span>
								</div>
								{renderMedia()}
								{renderBodyAndDetail()}
								{renderActions()}
							</article>
						}
					>
						<article
							class={['entry', 'user', { optimistic: Boolean(entry()?.optimistic) }]}
							data-phase={entry()?.phase ?? ''}
							data-answer="false"
						>
							<div class="entry-heading">
								<span class="entry-label">{entry()?.label ?? ''}</span>
								<span class="step-preview" />
								<span class="entry-status" data-tone={tone()}>{entry()?.status ?? ''}</span>
							</div>
							{renderUserAttachments()}
							<Show when={parsedUser()?.text || entry()?.detail}>
								<div class="user-bubble">
									<div class="entry-body" hidden={!parsedUser()?.text}>
										{parsedUser()?.text ?? ''}
									</div>
									<Show when={entry()?.detail}>
										{detail => <pre class="entry-detail">{detail()}</pre>}
									</Show>
								</div>
							</Show>
							{renderActions()}
						</article>
					</Show>
				}
			>
				<details
					class="entry step"
					data-phase={entry()?.phase ?? ''}
					data-answer="false"
					data-description={description()}
					data-tone={tone()}
					onToggle={(event) => {
						if (event.currentTarget.open && !stepExpanded()) {
							setStepExpanded(true);
						}
					}}
				>
					<summary class="entry-heading" title={description()}>
						<ChevronRightIcon />
						<span class="entry-label">{entry()?.label ?? ''}</span>
						<span class="step-preview">{description()}</span>
						<span class="entry-status" data-tone={tone()}>{entry()?.status ?? ''}</span>
					</summary>
					<Show when={stepExpanded()}>
						{renderMedia()}
						{renderBodyAndDetail()}
						{renderActions()}
					</Show>
				</details>
			</Show>
		</Show>
	);
}
