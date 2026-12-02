(() => {
	'use strict';

	const markers = { reference: '@', skill: '/' };

	function tokenAtCaret(prompt, dollarSkills) {
		if (prompt.selectionStart !== prompt.selectionEnd) {
			return;
		}
		const caret = prompt.selectionEnd;
		const before = prompt.value.slice(0, caret);
		const after = prompt.value.slice(caret);
		const reference = /(?:^|\s)@([^\s@]*)$/.exec(before);
		if (reference) {
			return {
				kind: 'reference', query: reference[1], start: caret - reference[1].length - 1,
				end: caret + (/^[^\s@]*/.exec(after)[0].length),
			};
		}
		const skill = (dollarSkills ? /(?:^|\s)[/$]([\p{L}\p{N}_-]*)$/u : /(?:^|\s)\/([\p{L}\p{N}_-]*)$/u).exec(before);
		if (skill && !/^[/.]/.test(after)) {
			return {
				kind: 'skill', query: skill[1], start: caret - skill[1].length - 1,
				end: caret + (/^[\p{L}\p{N}_-]*/u.exec(after)[0].length),
			};
		}
	}

	function sameToken(a, b) {
		return a && b && a.kind === b.kind && a.start === b.start && a.end === b.end && a.query === b.query;
	}

	function node(tag, className, content) {
		const element = document.createElement(tag);
		element.className = className;
		if (content) {
			element.textContent = content;
		}
		return element;
	}

	const glyphs = {
		file: '▤',
		symbol: '◇',
		directory: '▱',
		skill: '✦',
		command: '/',
	};

	function validItem(item) {
		return item && Object.hasOwn(glyphs, item.kind)
			&& typeof item.id === 'string' && typeof item.label === 'string'
			&& (item.detail === undefined || typeof item.detail === 'string');
	}

	window.createChatCompletion = function ({ prompt, container, postMessage, enabled, dollarSkills = false }) {
		container.classList.add('chat-completion-anchor');
		const popup = node('div', 'chat-completion');
		popup.hidden = true;
		const title = node('div', 'chat-completion-title');
		const list = node('div', 'chat-completion-list');
		list.id = 'chat-completion-list';
		list.setAttribute('role', 'listbox');
		const status = node('div', 'chat-completion-status');
		status.setAttribute('role', 'status');
		popup.append(title, list, status);
		container.append(popup);
		prompt.setAttribute('aria-autocomplete', 'list');
		prompt.setAttribute('aria-controls', list.id);

		let active;
		let selection;
		let dismissed;
		let composing = false;
		let timer;

		function close() {
			clearTimeout(timer);
			active = undefined;
			popup.hidden = true;
			list.replaceChildren();
			prompt.removeAttribute('aria-activedescendant');
		}

		function highlight(index, scroll) {
			if (!active?.items.length) {
				return;
			}
			active.index = index;
			for (let i = 0; i < list.children.length; i++) {
				list.children[i].setAttribute('aria-selected', String(i === index));
			}
			const item = list.children[index];
			prompt.setAttribute('aria-activedescendant', item.id);
			if (scroll) {
				item.scrollIntoView({ block: 'nearest' });
			}
		}

		function choose(item) {
			if (!active || !enabled(active.token.kind) || !sameToken(active.token, tokenAtCaret(prompt, dollarSkills))) {
				close();
				return;
			}
			const request = crypto.randomUUID();
			selection = { request, token: active.token, draft: prompt.value };
			close();
			postMessage({ type: 'completionSelect', request, kind: item.kind, id: item.id });
		}

		function replace(start, end, text) {
			prompt.setRangeText(text, start, end, 'end');
			prompt.dispatchEvent(new Event('input', { bubbles: true }));
		}

		function render(items, message) {
			list.replaceChildren();
			active.items = items;
			status.textContent = message;
			status.hidden = !message;
			list.hidden = items.length === 0;
			prompt.removeAttribute('aria-activedescendant');
			for (const [index, item] of items.entries()) {
				const row = node('div', 'chat-completion-item');
				row.id = list.id + '-' + index;
				row.setAttribute('role', 'option');
				if (item.detail) {
					row.title = item.detail;
				}
				const icon = node('span', 'chat-completion-icon', glyphs[item.kind]);
				icon.setAttribute('aria-hidden', 'true');
				row.append(icon, node('span', 'chat-completion-label', item.label));
				if (item.detail && item.detail !== item.label) {
					row.append(node('span', 'chat-completion-detail', item.detail));
				}
				row.addEventListener('mousemove', () => highlight(index, false));
				row.addEventListener('mousedown', event => event.preventDefault());
				row.addEventListener('click', () => choose(item));
				list.append(row);
			}
			highlight(0, false);
		}

		function update() {
			const token = tokenAtCaret(prompt, dollarSkills);
			if (selection || composing || document.activeElement !== prompt || !token || !enabled(token.kind)) {
				close();
				return;
			}
			if (sameToken(token, dismissed) || sameToken(token, active?.token)) {
				return;
			}
			dismissed = undefined;
			clearTimeout(timer);
			const request = crypto.randomUUID();
			active = { request, token, items: [], index: 0 };
			title.textContent = token.kind === 'reference' ? 'Worktree files and folders' : 'Skills and commands';
			list.setAttribute('aria-label', title.textContent);
			popup.hidden = false;
			render([], 'Loading…');
			timer = setTimeout(() => {
				postMessage({ type: 'completionSearch', request, kind: token.kind, query: token.query });
			}, token.query ? 70 : 0);
		}

		function receive(message) {
			if (message?.type === 'completionResults') {
				if (active?.request === message.request) {
					const items = Array.isArray(message.items) ? message.items.filter(validItem) : [];
					const empty = active.token.kind === 'reference' ? 'No matching worktree paths' : 'No matching skills or commands';
					render(items, typeof message.error === 'string' ? message.error : items.length ? '' : empty);
				}
				return true;
			}
			if (message?.type === 'completionSelected') {
				if (selection?.request === message.request) {
					const { token, draft } = selection;
					selection = undefined;
					if (typeof message.inserted === 'string' && prompt.value === draft && sameToken(token, tokenAtCaret(prompt, dollarSkills))) {
						const removeExtraSpace = !message.inserted && draft[token.start - 1] === ' ' && draft[token.end] === ' ';
						replace(token.start, token.end + Number(removeExtraSpace), message.inserted);
					} else {
						dismissed = token;
						update();
					}
				}
				return true;
			}
			return false;
		}

		function open(kind) {
			if (selection || !enabled(kind)) {
				return;
			}
			prompt.focus();
			dismissed = undefined;
			if (tokenAtCaret(prompt, dollarSkills)?.kind === kind) {
				update();
				return;
			}
			const { selectionStart: start, selectionEnd: end } = prompt;
			const leading = start > 0 && !/\s/.test(prompt.value[start - 1]) ? ' ' : '';
			const trailing = end < prompt.value.length && !/\s/.test(prompt.value[end]) ? ' ' : '';
			replace(start, end, leading + markers[kind] + trailing);
			if (trailing) {
				prompt.setSelectionRange(start + leading.length + 1, start + leading.length + 1);
				update();
			}
		}

		function handleKeydown(event) {
			if (event.isComposing || composing || event.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) {
				return false;
			}
			if (selection && event.key === 'Enter') {
				event.preventDefault();
				return true;
			}
			if (!active) {
				return false;
			}
			switch (event.key) {
				case 'Escape':
					dismissed = active.token;
					close();
					break;
				case 'ArrowDown':
				case 'ArrowUp': {
					const length = active.items.length;
					if (!length) {
						return false;
					}
					const delta = event.key === 'ArrowDown' ? 1 : -1;
					highlight((active.index + delta + length) % length, true);
					break;
				}
				case 'Enter':
				case 'Tab': {
					const item = active.items[active.index];
					if (item) {
						choose(item);
						break;
					}
					if (event.key === 'Tab') {
						return false;
					}
					break;
				}
				default:
					return false;
			}
			event.preventDefault();
			return true;
		}

		prompt.addEventListener('compositionstart', () => {
			composing = true;
			close();
		});
		prompt.addEventListener('compositionend', () => {
			composing = false;
			update();
		});
		prompt.addEventListener('input', () => {
			dismissed = undefined;
			update();
		});
		prompt.addEventListener('blur', close);
		document.addEventListener('selectionchange', update);
		return { open, update, close, receive, handleKeydown, isPending: () => Boolean(selection) };
	};
})();
