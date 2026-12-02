(() => {
	'use strict';

	const vscode = acquireVsCodeApi();
	const scroll = document.getElementById('scroll');
	const transcript = document.getElementById('transcript');
	const empty = document.getElementById('empty');
	const markdown = window.markdownit({ html: false, linkify: true });
	markdown.validateLink = url => {
		if (/^https?:\/\//i.test(url)) {
			return true;
		}
		if (/^(?:command|javascript|vbscript|data|file|vscode(?:-insiders)?):/i.test(url)) {
			return false;
		}
		const file = url.replace(/:\d+(?::\d+)?$/, '');
		return !/^[\\/]{2}/.test(file) && (!/^[a-z][a-z\d+.-]*:/i.test(file) || /^[a-z]:[\\/]/i.test(file));
	};
	markdown.renderer.rules.link_open = (tokens, index, options, _env, renderer) => {
		const token = tokens[index];
		token.attrSet('data-href', token.attrGet('href'));
		token.attrSet('href', '#');
		return renderer.renderToken(tokens, index, options);
	};
	const approvals = document.getElementById('approvals');
	const history = document.getElementById('history');
	const reference = document.getElementById('reference');
	const skill = document.getElementById('skill');
	const permissions = document.getElementById('permissions');
	const newChat = document.getElementById('new-chat');
	const chatActions = document.getElementById('chat-actions');
	const chatTitle = document.getElementById('chat-title');
	const contextUsage = document.getElementById('context-usage');
	const older = document.getElementById('older');
	const composer = document.getElementById('composer');
	const attachments = document.getElementById('attachments');
	const status = document.getElementById('status');
	const error = document.getElementById('error');
	const prompt = document.getElementById('prompt');
	const model = document.getElementById('model');
	const queued = document.getElementById('queued');
	const steer = document.getElementById('steer');
	const stop = document.getElementById('stop');
	const send = document.getElementById('send');
	const entries = new Map();
	const dirtyMarkdown = new Set();
	const approvalCards = new Map();
	let state;
	const saved = vscode.getState();
	let pendingDraft = saved?.pending;
	let chat = saved?.chat;
	let receivedDraft = false;
	let stopping = false;
	let loadingOlder = false;
	let loadingHistory = false;
	let choosingModel = false;
	let choosingPermission = false;

	let following = true;
	let lastQueue = '';
	const queueEdits = new Map();

	prompt.value = saved?.draft ?? '';
	const postMessage = message => vscode.postMessage(message);
	const images = window.chatImages.create({
		changed: () => postMessage({ type: 'draftImages', images: images.items }),
		controlsChanged: refreshControls,
	});
	const receiveImage = window.chatImages.installMarkdownImages(markdown, transcript, postMessage);
	const completion = window.createChatCompletion({
		prompt, container: document.getElementById('composer-box'), postMessage,
		dollarSkills: document.body.dataset.files === 'enabled',
		enabled: kind => Boolean(state && !pendingDraft && (!state.busy || (kind === 'reference' && state.canQueue))),
	});
	transcript.setAttribute('aria-label', 'Conversation');

	function persistDraft(report = true) {
		vscode.setState({ draft: prompt.value, chat, pending: pendingDraft });
		if (report) {
			vscode.postMessage({ type: 'draft', text: prompt.value });
		}
	}

	function refreshControls() {
		const waiting = !state || state.busy || pendingDraft !== undefined;
		const actionInProgress = loadingHistory || loadingOlder || choosingModel || choosingPermission || completion.isPending();
		const canSubmit = state && (!state.busy || state.canQueue) && pendingDraft === undefined
			&& !actionInProgress && !images.reading && (Boolean(prompt.value.trim()) || images.items.length > 0);
		send.disabled = !canSubmit;
		send.textContent = state?.canQueue ? 'Queue' : '↑';
		send.title = state?.canQueue ? 'Queue message' : 'Send message';
		send.setAttribute('aria-label', send.title);
		steer.disabled = !canSubmit || !state?.canSteer;
		steer.hidden = !state?.canSteer;
		history.disabled = waiting || actionInProgress;
		chatActions.disabled = waiting || actionInProgress;
		transcript.classList.toggle('chat-busy', Boolean(state?.busy));
		transcript.classList.toggle('can-fork', Boolean(state?.canFork));
		reference.disabled = (!state?.canQueue && waiting) || actionInProgress;
		skill.disabled = waiting || actionInProgress;
		permissions.disabled = waiting || actionInProgress;
		permissions.textContent = state?.permission ?? 'Permissions';
		if (model) {
			model.disabled = waiting || actionInProgress;
			const selection = state?.model;
			model.textContent = selection ? [selection.model, selection.effort].filter(Boolean).join(' · ') : 'Model';
		}
		older.disabled = waiting || actionInProgress;
		older.hidden = !state?.hasOlder;
		stop.disabled = stopping;
		stop.hidden = !state?.canStop;
		images.setAvailable(state?.canImages !== false, Boolean(state && !pendingDraft && (!state.busy || state.canQueue)));
	}

	function node(tag, className, value) {
		const element = document.createElement(tag);
		if (className) {
			element.className = className;
		}
		if (value) {
			element.textContent = value;
		}
		return element;
	}

	function updateActivityLabel(group) {
		const count = group.lastElementChild.childElementCount;
		group.firstElementChild.textContent = `Activity · ${count} ${count === 1 ? 'step' : 'steps'}`;
	}

	function appendEntry(destination, element, folded) {
		if (!folded) {
			destination.append(element);
			return;
		}
		let group = destination.lastElementChild;
		if (!group?.classList.contains('activity')) {
			group = node('details', 'activity');
			group.append(node('summary'), node('div', 'activity-steps'));
			destination.append(group);
		}
		group.lastElementChild.append(element);
		updateActivityLabel(group);
	}

	function upsert(row, destination) {
		let entry = entries.get(row.id);
		if (!entry) {
			const user = row.label === 'You';
			const renderMarkdown = !row.folded && !user;
			const element = node(row.folded ? 'details' : 'article', row.folded ? 'entry step' : user ? 'entry user' : 'entry reply');
			const heading = node(row.folded ? 'summary' : 'div', 'entry-heading');
			const label = node('span', 'entry-label', row.label);
			const badge = node('span', 'entry-status');
			const body = node('div', renderMarkdown ? 'entry-body markdown' : 'entry-body');
			const detail = node('pre', 'entry-detail');
			const detailText = document.createTextNode('');
			detail.append(detailText);
			heading.append(label, badge);
			const media = node('div', 'message-media');
			media.hidden = true;
			element.append(heading, media, body, detail);
			const actions = node('div', 'message-actions');
			const action = (className, label, callback) => {
				const button = node('button', className, label);
				button.type = 'button';
				button.addEventListener('click', callback);
				actions.append(button);
				return button;
			};
			if (renderMarkdown) {
				const copy = action('copy-message', 'Copy', () => postMessage({ type: 'copyResponse', text: entry.text }));
				copy.setAttribute('aria-label', 'Copy response as Markdown');
			}
			if (!row.folded) {
				action('row-fork', 'Fork', () => postMessage({ type: 'rowFork', id: row.id }));
				if (user) {
					action('row-fork', 'Rewind', () => postMessage({ type: 'rowRewind', id: row.id }));
				}
			}
			const diff = action('secondary', 'Open diff', () => postMessage({ type: 'openDiff', id: row.id }));
			diff.hidden = true;
			element.append(actions);
			entry = { label, badge, body, detail, detailText, media, actions, diff, text: '', renderMarkdown };
			entries.set(row.id, entry);
			appendEntry(destination, element, row.folded);
		}
		entry.label.textContent = row.label;
		entry.actions.classList.toggle('has-turn', Boolean(row.turnId));
		entry.diff.hidden = !row.hasDiff;
		if (row.images?.length && !entry.media.childElementCount) {
			const thumbnails = row.images.filter(url => /^data:image\/(?:png|jpeg|gif|webp);base64,/.test(url)).map(url => {
				const picture = node('img', 'chat-transcript-image');
				picture.src = url;
				picture.alt = 'Attached image';
				picture.loading = 'lazy';
				return picture;
			});
			entry.media.replaceChildren(...thumbnails);
			entry.media.hidden = !thumbnails.length;
		}
		entry.badge.textContent = row.status ?? '';
		setText(entry, row.text);
		entry.detailText.data = row.detail ?? '';
		entry.detail.hidden = !row.detail;
	}

	function setText(entry, text) {
		if (entry.text !== text) {
			entry.text = text;
			if (entry.renderMarkdown) {
				dirtyMarkdown.add(entry);
			} else {
				entry.body.textContent = text;
			}
		}
		entry.body.hidden = !text;
	}

	function appendDelta(delta) {
		const entry = entries.get(delta.id);
		if (!entry) {
			return;
		}
		if (delta.text) {
			setText(entry, entry.text + delta.text);
		}
		if (delta.detail) {
			entry.detailText.appendData(delta.detail);
			entry.detail.hidden = false;
		}
	}

	function renderMarkdown() {
		for (const entry of dirtyMarkdown) {
			entry.body.innerHTML = markdown.render(entry.text);
			for (const code of entry.body.querySelectorAll('pre > code')) {
				const frame = node('div', 'code-frame');
				const bar = node('div', 'code-toolbar');
				const language = [...code.classList].find(name => name.startsWith('language-'));
				const label = node('span', '', language?.slice(9) || 'Code');
				const copy = node('button', 'copy-message', 'Copy');
				copy.type = 'button';
				copy.setAttribute('aria-label', 'Copy code block');
				copy.addEventListener('click', () => postMessage({ type: 'copyResponse', text: code.textContent }));
				bar.append(label, copy);
				const pre = code.parentElement;
				pre.before(frame);
				frame.append(bar, pre);
			}
		}
		dirtyMarkdown.clear();
	}

	transcript.addEventListener('click', event => {
		const link = event.target.closest('.markdown a[data-href]');
		if (link) {
			event.preventDefault();
			vscode.postMessage({ type: 'openLink', href: link.dataset.href });
		}
	});
	transcript.addEventListener('auxclick', event => {
		if (event.target.closest('.markdown a[data-href]')) {
			event.preventDefault();
		}
	});

	function updateQueue(items) {
		const fingerprint = JSON.stringify(items);
		if (fingerprint === lastQueue) {
			return;
		}
		lastQueue = fingerprint;
		queued.hidden = !items.length;
		const present = new Set(items.map(item => item.id));
		for (const id of queueEdits.keys()) {
			if (!present.has(id)) {
				queueEdits.delete(id);
			}
		}
		const cards = items.map((item, index) => {
			const card = node('div', 'queued-message');
			const text = node('textarea', 'queued-text');
			text.value = queueEdits.get(item.id) ?? item.text;
			text.rows = 1;
			text.readOnly = !queueEdits.has(item.id);
			text.setAttribute('aria-label', 'Queued message ' + (index + 1));
			const actions = node('div', 'queued-actions');
			const button = (label, action, title = label) => {
				const control = node('button', 'secondary', label);
				control.type = 'button';
				control.title = title;
				control.setAttribute('aria-label', title);
				control.addEventListener('click', action);
				actions.append(control);
				return control;
			};
			const post = action => vscode.postMessage({ type: 'queue', action, id: item.id, text: text.value });
			const cancelEditing = () => {
				queueEdits.delete(item.id);
				text.value = item.text;
				text.readOnly = true;
				edit.textContent = 'Edit';
				cancel.hidden = true;
				post('editCancel');
			};
			const edit = button(text.readOnly ? 'Edit' : 'Save', () => {
				if (text.readOnly) {
					queueEdits.set(item.id, text.value);
					post('editStart');
					text.readOnly = false;
					text.focus();
					edit.textContent = 'Save';
					cancel.hidden = false;
				} else if (text.value.trim()) {
					queueEdits.delete(item.id);
					text.readOnly = true;
					edit.textContent = 'Edit';
					cancel.hidden = true;
					post('edit');
				}
			});
			const cancel = button('Cancel', cancelEditing, 'Cancel queued edit');
			cancel.hidden = text.readOnly;
			text.addEventListener('input', () => queueEdits.set(item.id, text.value));
			text.addEventListener('keydown', event => {
				if (!text.readOnly && event.key === 'Escape') {
					cancelEditing();
				}
			});
			button('↑', () => post('up'), 'Move earlier').disabled = index === 0;
			button('↓', () => post('down'), 'Move later').disabled = index === items.length - 1;
			button('×', () => post('remove'), 'Remove queued message');
			if (item.failed) {
				button('Resume', () => post('retry'), 'Resume queued message');
			}
			card.append(text, actions);
			return card;
		});
		queued.replaceChildren(...cards);
	}

	function updateApprovals(requests) {
		const remaining = new Set(requests.map(request => request.key));
		for (const [key, card] of approvalCards) {
			if (!remaining.has(key)) {
				card.remove();
				approvalCards.delete(key);
			}
		}
		for (const request of requests) {
			if (approvalCards.has(request.key)) {
				continue;
			}
			const card = node('section', 'approval');
			const choices = node('div', 'approval-actions');
			for (const decision of request.decisions) {
				const button = node('button', 'secondary', decision.label);
				button.type = 'button';
				button.addEventListener('click', () => {
					for (const choice of choices.children) {
						choice.disabled = true;
					}
					vscode.postMessage({ type: 'approve', key: request.key, decision: decision.id });
				});
				choices.append(button);
			}
			card.append(node('strong', undefined, request.title));
			if (request.detail) {
				card.append(node('pre', 'approval-detail', request.detail));
			}
			card.append(choices);
			approvalCards.set(request.key, card);
			approvals.append(card);
		}
	}

	function updateAttachments(files) {
		const chips = files.map(relative => {
			const chip = node('li', 'attachment');
			const label = node('span', undefined, relative);
			label.title = relative;
			const remove = node('button', 'secondary', '×');
			remove.type = 'button';
			remove.setAttribute('aria-label', `Remove ${relative}`);
			remove.addEventListener('click', () => {
				vscode.postMessage({ type: 'removeFile', relative });
				prompt.focus();
			});
			chip.append(label, remove);
			return chip;
		});
		attachments.replaceChildren(...chips);
		attachments.hidden = !chips.length;
	}

	window.addEventListener('message', ({ data: update }) => {
		if (completion.receive(update)) {
			refreshControls();
			return;
		}
		if (update?.type === 'chatImage') {
			receiveImage(update);
			return;
		}
		if (update?.type !== 'update') {
			return;
		}

		if (update.chat) {
			chat = update.chat;
			if (!receivedDraft) {
				if (typeof update.draft === 'string' && (!prompt.value || pendingDraft)) {
					prompt.value = update.draft;
				}
				images.restore(update.draftImages);
			}
			receivedDraft = true;
			persistDraft(false);
		}

		const hasOlderRows = Boolean(update.older?.length);
		const previousHeight = hasOlderRows ? scroll.scrollHeight : 0;
		const previousOffset = hasOlderRows ? scroll.scrollTop : 0;
		if (update.reset) {
			transcript.replaceChildren();
			entries.clear();
			dirtyMarkdown.clear();
			following = true;
		}
		if (hasOlderRows) {
			const fragment = document.createDocumentFragment();
			for (const row of update.older) {
				upsert(row, fragment);
			}
			const lastOlder = fragment.lastElementChild;
			const firstCurrent = transcript.firstElementChild;
			if (lastOlder?.classList.contains('activity') && firstCurrent?.classList.contains('activity')) {
				firstCurrent.lastElementChild.prepend(...lastOlder.lastElementChild.children);
				updateActivityLabel(firstCurrent);
				lastOlder.remove();
			}
			transcript.prepend(fragment);
		}
		for (const row of update.rows ?? []) {
			upsert(row, transcript);
		}
		for (const delta of update.deltas ?? []) {
			appendDelta(delta);
		}

		renderMarkdown();
		if (hasOlderRows && !update.reset) {
			scroll.scrollTop = previousOffset + scroll.scrollHeight - previousHeight;
		}

		if (update.queue) {
			updateQueue(update.queue);
		}
		if (update.approvals) {
			updateApprovals(update.approvals);
		}
		if (update.attachments) {
			updateAttachments(update.attachments);
		}
		if (pendingDraft && update.sent === pendingDraft.id) {
			images.clear(pendingDraft.images ?? []);
			postMessage({ type: 'draftImages', images: images.items });
			if (!pendingDraft.revised) {
				prompt.value = '';
			}
			pendingDraft = undefined;
			persistDraft();
		}
		if (update.state) {
			state = update.state;
			chatTitle.textContent = state.chatName || chatTitle.dataset.branch;
			const usage = state.usage;
			contextUsage.hidden = !usage;
			if (usage) {
				contextUsage.value = Math.min(100, Math.round(100 * usage.used / usage.limit));
				contextUsage.title = usage.used.toLocaleString() + ' / ' + usage.limit.toLocaleString() + ' context tokens';
				contextUsage.setAttribute('aria-valuetext', contextUsage.title);
			}
			if (status.textContent !== (state.busy ? state.status : '')) {
				status.textContent = state.busy ? state.status : '';
			}
			error.hidden = !state.error;
			error.textContent = state.error ?? '';
			if (pendingDraft && (!state.busy || state.error)) {
				pendingDraft = undefined;
				persistDraft();
			}
			if (state.error) {
				for (const button of approvals.querySelectorAll('button:disabled')) {
					button.disabled = false;
				}
			}
			if (!state.canStop || state.error) {
				stopping = false;
			}
			if (!state.busy) {
				loadingOlder = false;
				loadingHistory = false;
				choosingModel = false;
				choosingPermission = false;
			}
		}
		empty.hidden = entries.size > 0 || !state || state.busy || Boolean(state.error);
		refreshControls();
	});

	const resize = new ResizeObserver(() => {
		if (following) {
			scroll.scrollTop = scroll.scrollHeight;
		}
	});
	resize.observe(transcript);
	resize.observe(scroll);
	scroll.addEventListener('scroll', () => {
		following = scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop < 40;
		if (!following && scroll.scrollTop < 48 && !older.hidden && !older.disabled) {
			older.click();
		}
	});
	if (document.body.dataset.files === 'enabled') {
		const uriListTypes = ['application/vnd.code.uri-list', 'text/uri-list'];
		const isFileDrag = transfer => transfer?.types.some(type => type === 'Files' || type === 'resourceurls' || uriListTypes.includes(type));
		for (const name of ['dragenter', 'dragover']) {
			document.addEventListener(name, event => {
				if (isFileDrag(event.dataTransfer)) {
					event.preventDefault();
					event.dataTransfer.dropEffect = 'copy';
					composer.classList.add('file-drag');
				}
			});
		}
		document.addEventListener('dragleave', event => {
			if (!event.relatedTarget) {
				composer.classList.remove('file-drag');
			}
		});
		document.addEventListener('drop', event => {
			composer.classList.remove('file-drag');
			const transfer = event.dataTransfer;
			if (!isFileDrag(transfer)) {
				return;
			}
			event.preventDefault();
			event.stopPropagation();
			const uris = uriListTypes.flatMap(type => transfer.getData(type).split(/\r?\n/).filter(uri => uri.startsWith('file:')));
			const resources = transfer.getData('resourceurls');
			if (resources) {
				try {
					const files = JSON.parse(resources);
					if (Array.isArray(files)) {
						uris.push(...files.filter(uri => typeof uri === 'string' && uri.startsWith('file:')));
					}
				} catch {
					// URI lists also carry the file paths when supplied by the drag source.
				}
			}
			vscode.postMessage({ type: 'dropFiles', uris });
		});
	}
	reference.addEventListener('click', () => completion.open('reference'));
	skill.addEventListener('click', () => completion.open('skill'));
	document.addEventListener('dragover', event => {
		if (!event.dataTransfer?.types.includes('Files')) {
			return;
		}
		event.preventDefault();
	});
	document.addEventListener('drop', event => {
		if (images.drop(event.dataTransfer).length) {
			event.preventDefault();
			event.stopImmediatePropagation();
		}
	}, true);
	permissions.addEventListener('click', () => {
		choosingPermission = true;
		refreshControls();
		vscode.postMessage({ type: 'permissions' });
	});
	newChat.addEventListener('click', () => postMessage({ type: 'newChat' }));
	chatActions.addEventListener('click', () => postMessage({ type: 'chatActions' }));

	prompt.addEventListener('input', () => {
		if (pendingDraft) {
			pendingDraft.revised = true;
		}
		persistDraft();
		refreshControls();
	});
	prompt.addEventListener('keydown', event => {
		if (completion.handleKeydown(event)) {
			refreshControls();
			return;
		}
		if (event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.isComposing && event.keyCode !== 229) {
			event.preventDefault();
			composer.requestSubmit(send);
		}
	});
	function submit(steering) {
		if (steering ? steer.disabled : send.disabled) {
			return;
		}
		completion.close();
		pendingDraft = { id: crypto.randomUUID(), revised: false, images: images.items.map(image => image.id) };
		persistDraft();
		following = true;
		refreshControls();
		prompt.focus();
		vscode.postMessage({ type: 'send', text: prompt.value, submission: pendingDraft.id, steer: steering, images: images.items });
	}
	composer.addEventListener('submit', event => {
		event.preventDefault();
		submit(false);
	});
	steer.addEventListener('click', () => submit(true));
	stop.addEventListener('click', () => {
		stopping = true;
		refreshControls();
		vscode.postMessage({ type: 'stop' });
	});
	model?.addEventListener('click', () => {
		choosingModel = true;
		refreshControls();
		vscode.postMessage({ type: 'model' });
	});
	history.addEventListener('click', () => {
		loadingHistory = true;
		refreshControls();
		vscode.postMessage({ type: 'history' });
	});
	older.addEventListener('click', () => {
		loadingOlder = true;
		following = false;
		refreshControls();
		vscode.postMessage({ type: 'older' });
	});

	refreshControls();
	vscode.postMessage({ type: 'ready' });
})();
