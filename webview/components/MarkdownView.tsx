import { createEffect, createMemo, For } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { renderMarkdownHtml, splitMarkdownBlocks } from '../markdown';

function MarkdownBlock(props: { source: string }): JSX.Element {
	let container: HTMLDivElement | undefined;
	let renderedSource = '';
	let rafId = 0;

	const html = createMemo(() => renderMarkdownHtml(props.source));

	createEffect(
		() => ({ source: props.source, content: html() }),
		({ source, content }) => {
			if (!container || renderedSource === source) {
				return;
			}
			// First paint synchronously so history / settled messages appear in 0 frames;
			// subsequent rapid streaming updates on the same block coalesce cleanly on rAF.
			if (!renderedSource) {
				renderedSource = source;
				container.innerHTML = content;
				return;
			}
			if (rafId) {
				cancelAnimationFrame(rafId);
			}
			rafId = requestAnimationFrame(() => {
				rafId = 0;
				if (container) {
					renderedSource = source;
					container.innerHTML = content;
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

export function MarkdownView(props: { text: string }): JSX.Element {
	const blocks = createMemo(() => splitMarkdownBlocks(props.text));

	return (
		<div class="entry-body markdown" hidden={!props.text}>
			<For each={blocks()} keyed={false}>
				{block => <MarkdownBlock source={block()} />}
			</For>
		</div>
	);
}
