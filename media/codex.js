(() => {
	'use strict';

	const vscode = acquireVsCodeApi();
	const scroll = document.getElementById('scroll');
	const transcript = document.getElementById('transcript');
	const approvals = document.getElementById('approvals');
	const history = document.getElementById('history');
	const older = document.getElementById('older');
	const composer = document.getElementById('composer');
	const attachments = document.getElementById('attachments');
	const status = document.getElementById('status');
	const error = document.getElementById('error');
	const prompt = document.getElementById('prompt');
	const model = document.getElementById('model');
	const stop = document.getElementById('stop');
	const send = document.getElementById('send');
	const entries = new Map();
	const approvalCards = new Map();
	let state;
	const saved = vscode.getState();
	let pendingDraft = saved?.pending;
	let stopping = false;
	let loadingOlder = false;
	let loadingHistory = false;
	let choosingModel = false;
	let following = true;

	prompt.value = saved?.draft ?? '';
	transcript.setAttribute('aria-label', 'Conversation');

	function persistDraft() {
		vscode.setState({ draft: prompt.value, pending: pendingDraft });
	}

	function refreshControls() {
		const waiting = !state || state.busy || pendingDraft !== undefined;
		const actionInProgress = loadingHistory || loadingOlder || choosingModel;
		send.disabled = waiting || actionInProgress || !prompt.value.trim();
		history.disabled = waiting || actionInProgress;
		if (model) {
			model.disabled = waiting || actionInProgress;
			const selection = state?.model;
			model.textContent = selection ? [selection.model, selection.effort].filter(Boolean).join(' · ') : 'Model';
		}
		older.disabled = waiting || actionInProgress;
		older.hidden = !state?.hasOlder;
		stop.disabled = stopping;
		stop.hidden = !state?.canStop;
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

	function upsert(row, destination) {
		let entry = entries.get(row.id);
		if (!entry) {
			const element = node(row.folded ? 'details' : 'article', 'entry');
			const heading = node(row.folded ? 'summary' : 'div', 'entry-heading');
			const label = node('span', 'entry-label');
			const badge = node('span', 'entry-status');
			const body = node('div', 'entry-body');
			const detail = node('pre', 'entry-detail');
			const bodyText = document.createTextNode('');
			const detailText = document.createTextNode('');
			body.append(bodyText);
			detail.append(detailText);
			heading.append(label, badge);
			element.append(heading, body, detail);
			entry = { label, badge, body, bodyText, detail, detailText };
			entries.set(row.id, entry);
			destination.append(element);
		}
		entry.label.textContent = row.label;
		entry.badge.textContent = row.status ?? '';
		entry.bodyText.data = row.text;
		entry.body.hidden = !row.text;
		entry.detailText.data = row.detail ?? '';
		entry.detail.hidden = !row.detail;
	}

	function appendDelta(delta) {
		const entry = entries.get(delta.id);
		if (!entry) {
			return;
		}
		if (delta.text) {
			entry.bodyText.appendData(delta.text);
			entry.body.hidden = false;
		}
		if (delta.detail) {
			entry.detailText.appendData(delta.detail);
			entry.detail.hidden = false;
		}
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
		if (update?.type !== 'update') {
			return;
		}

		const hasOlderRows = Boolean(update.older?.length);
		const previousHeight = hasOlderRows ? scroll.scrollHeight : 0;
		const previousOffset = hasOlderRows ? scroll.scrollTop : 0;
		if (update.reset) {
			transcript.replaceChildren();
			entries.clear();
			following = true;
		}
		if (hasOlderRows) {
			const fragment = document.createDocumentFragment();
			for (const row of update.older) {
				upsert(row, fragment);
			}
			transcript.prepend(fragment);
			if (!update.reset) {
				scroll.scrollTop = previousOffset + scroll.scrollHeight - previousHeight;
			}
		}
		for (const row of update.rows ?? []) {
			upsert(row, transcript);
		}
		for (const delta of update.deltas ?? []) {
			appendDelta(delta);
		}

		if (update.approvals) {
			updateApprovals(update.approvals);
		}
		if (update.attachments) {
			updateAttachments(update.attachments);
		}
		if (pendingDraft && update.sent === pendingDraft.id) {
			if (!pendingDraft.revised) {
				prompt.value = '';
			}
			pendingDraft = undefined;
			persistDraft();
		}
		if (update.state) {
			state = update.state;
			if (status.textContent !== state.status) {
				status.textContent = state.status;
			}
			error.hidden = !state.error;
			error.textContent = state.error ?? '';
			if (pendingDraft && !state.busy) {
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
			}
		}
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
	prompt.addEventListener('input', () => {
		if (pendingDraft) {
			pendingDraft.revised = true;
		}
		persistDraft();
		refreshControls();
	});
	prompt.addEventListener('keydown', event => {
		if (event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.isComposing && event.keyCode !== 229) {
			event.preventDefault();
			composer.requestSubmit(send);
		}
	});
	composer.addEventListener('submit', event => {
		event.preventDefault();
		if (send.disabled) {
			return;
		}
		pendingDraft = { id: crypto.randomUUID(), revised: false };
		persistDraft();
		following = true;
		refreshControls();
		prompt.focus();
		vscode.postMessage({ type: 'send', text: prompt.value, submission: pendingDraft.id });
	});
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
