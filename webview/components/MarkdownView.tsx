import { createEffect, createMemo, For, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { CopyIcon } from '../icons';
import { IncrementalMarkdownScanner, type MarkdownBlock, renderMarkdownHtml } from '../markdown';

/**
 * Native Solid 2 fenced code block renderer.
 * Appends streamed code incrementally via Text.appendData() in O(delta) time —
 * zero markdown-it re-parsing, zero innerHTML DOM teardown, preserves selection & scrollLeft.
 */
function CodeBlockView(props: { lang: string; code: string }): JSX.Element {
	const textNode = document.createTextNode('');
	let written = '';
	let rafId = 0;

	const writeCode = (next: string) => {
		if (next === written) {
			return;
		}
		if (written.length > 0 && next.startsWith(written)) {
			const delta = next.slice(written.length);
			if (delta) {
				textNode.appendData(delta);
			}
		} else {
			textNode.data = next;
		}
		written = next;
	};

	createEffect(
		() => props.code,
		(next) => {
			if (next === written) {
				return;
			}
			// First paint synchronously so history / settled code blocks appear in 0 frames.
			if (!written) {
				writeCode(next);
				return;
			}
			// Streaming code updates coalesce on rAF so rapid deltas never thrash paint.
			rafId = requestAnimationFrame(() => {
				rafId = 0;
				writeCode(next);
			});
			return () => {
				if (rafId) {
					cancelAnimationFrame(rafId);
					rafId = 0;
				}
			};
		},
	);

	return (
		<div class="code-frame">
			<div class="code-toolbar">
				<span class="code-lang">{props.lang || 'code'}</span>
				<button
					type="button"
					class="ghost-action copy-message code-copy-btn"
					aria-label="Copy code block"
				>
					<CopyIcon />
					<span>Copy</span>
				</button>
			</div>
			<pre>
				<code
					class={props.lang ? `language-${props.lang}` : undefined}
					ref={(el) => {
						el.append(textNode);
					}}
				/>
			</pre>
		</div>
	);
}

/**
 * Renders a single markdown block.
 * - First paint or stable (committed/settled) blocks render immediately & populate the bounded LRU cache.
 * - Unstable streaming tail blocks defer BOTH markdown parsing AND innerHTML write into requestAnimationFrame,
 *   and skip the LRU cache so ephemeral streaming prefixes never evict history blocks.
 */
function MarkdownBlockView(props: { text: string; stable: boolean }): JSX.Element {
	let container: HTMLDivElement | undefined;
	let renderedText = '';
	let renderedStable = false;
	let rafId = 0;

	createEffect(
		() => ({ text: props.text, stable: props.stable }),
		({ text, stable }) => {
			if (!container) {
				return;
			}
			if (text === renderedText) {
				// If a previously streaming block just became stable, cache its final HTML without touching DOM.
				if (stable && !renderedStable && text) {
					renderMarkdownHtml(text, true);
					renderedStable = true;
				}
				return;
			}

			// First paint or already-committed stable block: render synchronously (0-frame paint).
			if (!renderedText || stable) {
				renderedText = text;
				renderedStable = stable;
				container.innerHTML = renderMarkdownHtml(text, stable);
				return;
			}

			// Streaming tail update: defer BOTH markdown-it parse and DOM write into rAF!
			rafId = requestAnimationFrame(() => {
				rafId = 0;
				if (container) {
					renderedText = text;
					renderedStable = false;
					container.innerHTML = renderMarkdownHtml(text, false);
				}
			});
			return () => {
				if (rafId) {
					cancelAnimationFrame(rafId);
					rafId = 0;
				}
			};
		},
	);

	return (
		<div
			class="md-block"
			ref={(el) => {
				container = el;
			}}
		/>
	);
}

export function MarkdownView(props: { text: string; settled?: boolean }): JSX.Element {
	// Per-instance incremental scanner keeps cursor state across streaming deltas.
	const scanner = new IncrementalMarkdownScanner();
	const blocks = createMemo<MarkdownBlock[]>(() => scanner.update(props.text, Boolean(props.settled)));

	return (
		<div class="entry-body markdown" hidden={!props.text}>
			<For each={blocks()} keyed={false}>
				{block => (
					<Show
						when={block().kind === 'code'}
						fallback={
							<MarkdownBlockView
								text={block().kind === 'markdown' ? (block() as Extract<MarkdownBlock, { kind: 'markdown' }>).text : ''}
								stable={block().stable}
							/>
						}
					>
						<CodeBlockView
							lang={block().kind === 'code' ? (block() as Extract<MarkdownBlock, { kind: 'code' }>).lang : ''}
							code={block().kind === 'code' ? (block() as Extract<MarkdownBlock, { kind: 'code' }>).code : ''}
						/>
					</Show>
				)}
			</For>
		</div>
	);
}
