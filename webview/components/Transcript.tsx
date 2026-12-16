import { createMemo, For, Match, onSettled, Switch } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { flashCopiedButton } from '../markdown';
import { useChat } from '../store/chatStore';
import type { EntryRecord } from '../types';
import { DATA_IMAGE_URL_RE } from '../utils';
import { EntryView } from './EntryView';
import { ActivityGroupView, TurnView } from './TurnView';

const MAX_INLINE_IMAGE_PREVIEWS = 4;

type RenderTopItem =
	| { kind: 'turn'; id: string }
	| { kind: 'entry'; id: string }
	| { kind: 'activity'; id: string; stepIds: string[] };

export function Transcript(): JSX.Element {
	const chat = useChat();

	let scrollEl: HTMLElement | undefined;
	let transcriptEl: HTMLDivElement | undefined;
	let following = true;
	let scrollRaf = 0;

	const pendingInlineImages = new Map<string, { button: HTMLButtonElement; timer: ReturnType<typeof setTimeout> }>();

	// Group consecutive standalone folded entries cleanly at top level.
	const topItems = createMemo<RenderTopItem[]>(() => {
		const result: RenderTopItem[] = [];
		const entries = chat.store.entries;
		for (const item of chat.store.topOrder) {
			if (item.kind === 'turn') {
				result.push(item);
				continue;
			}
			const entry: EntryRecord | undefined = entries[item.id];
			if (entry?.folded) {
				const prev = result.at(-1);
				if (prev && prev.kind === 'activity') {
					prev.stepIds.push(item.id);
				} else {
					result.push({ kind: 'activity', id: `top-activity:${item.id}`, stepIds: [item.id] });
				}
			} else {
				result.push(item);
			}
		}
		return result;
	});

	function scheduleScrollToBottom(force = false): void {
		if (force) {
			following = true;
		}
		if (!following || !scrollEl || scrollRaf) {
			return;
		}
		scrollRaf = requestAnimationFrame(() => {
			scrollRaf = 0;
			if (following && scrollEl) {
				scrollEl.scrollTop = scrollEl.scrollHeight;
			}
		});
	}

	onSettled(() => {
		chat.hooks.setScrollHooks({
			beforeOlder: () => {
				transcriptEl?.classList.add('measuring');
				return {
					height: scrollEl?.scrollHeight ?? 0,
					offset: scrollEl?.scrollTop ?? 0,
				};
			},
			afterOlder: ({ height, offset }) => {
				if (scrollEl) {
					scrollEl.scrollTop = offset + scrollEl.scrollHeight - height;
				}
				transcriptEl?.classList.remove('measuring');
			},
			scrollToBottom: (force = false) => scheduleScrollToBottom(force),
			resetScroll: () => {
				following = true;
			},
		});

		chat.hooks.setChatImageReceiver((update) => {
			const pending = pendingInlineImages.get(update.request);
			if (!pending) {
				return;
			}
			pendingInlineImages.delete(update.request);
			clearTimeout(pending.timer);
			const { button } = pending;
			if (typeof update.src !== 'string' || !DATA_IMAGE_URL_RE.test(update.src)) {
				button.disabled = false;
				button.textContent = 'Image unavailable. Retry';
				return;
			}
			const image = document.createElement('img');
			image.className = 'chat-transcript-image';
			image.alt = button.dataset.imageAlt ?? '';
			image.addEventListener(
				'error',
				() => {
					button.disabled = false;
					button.textContent = 'Image unavailable. Retry';
					image.replaceWith(button);
				},
				{ once: true },
			);
			image.src = update.src;
			image.loading = 'lazy';
			button.replaceWith(image);
		});

		const onScroll = () => {
			if (!scrollEl) {
				return;
			}
			following = scrollEl.scrollHeight - scrollEl.clientHeight - scrollEl.scrollTop < 40;
			if (
				!following
				&& scrollEl.scrollTop < 48
				&& chat.store.serverState?.hasOlder
				&& !chat.isWaiting()
				&& !chat.isActionInProgress()
			) {
				chat.loadOlder();
			}
		};

		scrollEl?.addEventListener('scroll', onScroll, { passive: true });

		const resizeObserver = new ResizeObserver(() => {
			if (following) {
				scheduleScrollToBottom(false);
			}
		});
		if (transcriptEl) {
			resizeObserver.observe(transcriptEl);
		}
		if (scrollEl) {
			resizeObserver.observe(scrollEl);
		}

		return () => {
			scrollEl?.removeEventListener('scroll', onScroll);
			resizeObserver.disconnect();
			if (scrollRaf) {
				cancelAnimationFrame(scrollRaf);
				scrollRaf = 0;
			}
			for (const entry of pendingInlineImages.values()) {
				clearTimeout(entry.timer);
			}
			pendingInlineImages.clear();
		};
	});

	function handleTranscriptClick(event: MouseEvent): void {
		const target = event.target as HTMLElement | null;
		if (!target) {
			return;
		}

		const link = target.closest<HTMLAnchorElement>('.markdown a[data-href]');
		if (link && link.dataset.href) {
			event.preventDefault();
			chat.postMessage({ type: 'openLink', href: link.dataset.href });
			return;
		}

		const copyBtn = target.closest<HTMLButtonElement>('.code-copy-btn');
		if (copyBtn) {
			const frame = copyBtn.closest('.code-frame');
			const code = frame?.querySelector('pre > code');
			if (code) {
				chat.postMessage({ type: 'copyResponse', text: code.textContent ?? '' });
				flashCopiedButton(copyBtn, copyBtn.querySelector('span'), 'Copy');
			}
			return;
		}

		const previewBtn = target.closest<HTMLButtonElement>('.chat-image-preview');
		if (previewBtn && !previewBtn.disabled && pendingInlineImages.size < MAX_INLINE_IMAGE_PREVIEWS) {
			const source = previewBtn.dataset.imageSource;
			if (!source) {
				return;
			}
			const request = crypto.randomUUID();
			previewBtn.disabled = true;
			const timer = setTimeout(() => {
				pendingInlineImages.delete(request);
				previewBtn.disabled = false;
			}, 15000);
			pendingInlineImages.set(request, { button: previewBtn, timer });
			chat.postMessage({ type: 'readChatImage', request, source });
		}
	}

	function handleTranscriptAuxClick(event: MouseEvent): void {
		const target = event.target as HTMLElement | null;
		if (target?.closest('.markdown a[data-href]')) {
			event.preventDefault();
		}
	}

	return (
		<main id="scroll" ref={(el) => { scrollEl = el; }}>
			<button
				id="older"
				class="ghost older-btn"
				type="button"
				hidden={!chat.store.serverState?.hasOlder}
				disabled={chat.isWaiting() || chat.isActionInProgress()}
				onClick={() => {
					following = false;
					chat.loadOlder();
				}}
			>
				Load earlier messages
			</button>

			<div id="empty" hidden={!chat.isEmptyVisible()}>
				<div class="empty-card">
					<div class="empty-agent">{chat.activeAgentLabel()}</div>
					<p class="empty-title">
						Start a conversation on <span>{chat.boot.branch}</span>
					</p>
					<p class="empty-hint">
						Type <kbd>@</kbd> to reference worktree files or <kbd>/</kbd> for skills and commands
					</p>
				</div>
			</div>

			<div
				id="transcript"
				ref={(el) => { transcriptEl = el; }}
				aria-label="Conversation"
				class={{
					'chat-busy': Boolean(chat.store.serverState?.busy),
					'can-fork': Boolean(chat.store.serverState?.canFork),
				}}
				onClick={handleTranscriptClick}
				onAuxClick={handleTranscriptAuxClick}
			>
				<For each={topItems()} keyed={item => item.id}>
					{item => (
						<Switch>
							<Match when={item().kind === 'turn'}>
								<TurnView id={item().id} />
							</Match>
							<Match when={item().kind === 'activity'}>
								<ActivityGroupView
									stepIds={item().kind === 'activity' ? (item() as Extract<RenderTopItem, { kind: 'activity' }>).stepIds : []}
									live={false}
									isTail={false}
								/>
							</Match>
							<Match when={item().kind === 'entry'}>
								<EntryView id={item().id} />
							</Match>
						</Switch>
					)}
				</For>
			</div>
		</main>
	);
}
