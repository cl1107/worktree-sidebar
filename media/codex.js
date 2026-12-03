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
		if (/^file:\/\/\/[^/\\?#]/i.test(url)) {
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
	const permissionsLabel = document.getElementById('permissions-label');
	const newChat = document.getElementById('new-chat');
	const chatActions = document.getElementById('chat-actions');
	const chatTitle = document.getElementById('chat-title');
	const contextUsage = document.getElementById('context-usage');
	const contextUsageText = document.getElementById('context-usage-text');
	const contextRingFill = contextUsage?.querySelector('.context-ring-fill');
	const older = document.getElementById('older');
	const composer = document.getElementById('composer');
	const attachments = document.getElementById('attachments');
	const status = document.getElementById('status');
	const error = document.getElementById('error');
	const prompt = document.getElementById('prompt');
	const modelPicker = document.getElementById('model-picker');
	const model = document.getElementById('model');
	const modelLabel = document.getElementById('model-label');
	const modelMenu = document.getElementById('model-menu');
	const modelSearchWrap = document.getElementById('model-search-wrap');
	const modelSearch = document.getElementById('model-search');
	const modelList = document.getElementById('model-list');
	const modelEmpty = document.getElementById('model-empty');
	const effortPicker = document.getElementById('effort-picker');
	const effort = document.getElementById('effort');
	const effortLabel = document.getElementById('effort-label');
	const effortMenu = document.getElementById('effort-menu');
	const effortHeader = document.getElementById('effort-header');
	const effortList = document.getElementById('effort-list');
	const queued = document.getElementById('queued');
	const steer = document.getElementById('steer');
	const stop = document.getElementById('stop');
	const send = document.getElementById('send');
	const sendDefaultHtml = send.innerHTML;

	const svgNS = 'http://www.w3.org/2000/svg';
	const ringCircumference = 2 * Math.PI * 6;
	const entries = new Map();
	const turns = new Map();
	const dirtyTurns = new Set();
	let activeTurn;
	let elapsedTimer;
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
	let choosingPermission = false;

	let following = true;
	let lastQueue = '';
	const queueEdits = new Map();

	let openMenu = null;
	let modelQuery = '';
	let activeOptionIndex = -1;
	let optimisticModel = null;
	let optimisticEffort = null;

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
		enabled: () => Boolean(state && !pendingDraft && (!state.busy || state.canQueue)),
	});
	transcript.setAttribute('aria-label', 'Conversation');

	function svgIcon(paths, className = 'icon') {
		const svg = document.createElementNS(svgNS, 'svg');
		svg.setAttribute('class', className);
		svg.setAttribute('viewBox', '0 0 16 16');
		svg.setAttribute('aria-hidden', 'true');
		for (const d of paths) {
			const path = document.createElementNS(svgNS, 'path');
			path.setAttribute('d', d);
			svg.append(path);
		}
		return svg;
	}

	const checkIcon = () => svgIcon(['M3.5 8.5 6.5 11.5 12.5 5'], 'icon picker-check');
	const chevronRightIcon = () => svgIcon(['M6 4.25 10 8l-4 3.75'], 'icon disclosure-chevron');
	const copyIcon = () => svgIcon([
		'M5.75 5.75h6.5a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1h-6.5a1 1 0 0 1-1-1v-6.5a1 1 0 0 1 1-1Z',
		'M10.25 5.75V3.75a1 1 0 0 0-1-1h-5.5a1 1 0 0 0-1 1v5.5a1 1 0 0 0 1 1h2',
	]);
	const fileIcon = () => svgIcon([
		'M4.25 2.5h4.5l3 3v8a1 1 0 0 1-1 1h-6.5a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z',
		'M8.75 2.5v3h3',
	]);
	const closeIcon = () => svgIcon(['M4.5 4.5 11.5 11.5', 'M11.5 4.5 4.5 11.5']);
	const arrowUpIcon = () => svgIcon(['M8 12.25V3.75', 'M4.5 7.25 8 3.75l3.5 3.5']);
	const arrowDownIcon = () => svgIcon(['M8 3.75v8.5', 'M4.5 8.75 8 12.25l3.5-3.5']);
	const alertIcon = () => svgIcon([
		'M8 2.25 13.75 12.5a.75.75 0 0 1-.65 1.12H2.9a.75.75 0 0 1-.65-1.12L8 2.25Z',
		'M8 6.25v3',
		'M8 11.25h.01',
	], 'icon approval-icon');

	function persistDraft(report = true) {
		vscode.setState({ draft: prompt.value, chat, pending: pendingDraft });
		if (report) {
			vscode.postMessage({ type: 'draft', text: prompt.value });
		}
	}

	function normalizeEffortTier(value) {
		if (!value) {
			return '';
		}
		const lower = String(value).toLowerCase().trim();
		if (lower === 'none' || lower === 'off') {
			return 'none';
		}
		if (lower === 'minimal' || lower === 'min') {
			return 'minimal';
		}
		if (lower === 'low') {
			return 'low';
		}
		if (lower === 'medium' || lower === 'med' || lower === 'balanced' || lower === 'default') {
			return 'medium';
		}
		if (lower === 'high') {
			return 'high';
		}
		if (lower === 'xhigh' || lower === 'extra_high' || lower === 'extra high' || lower === 'max' || lower === 'maximum') {
			return 'max';
		}
		return 'medium';
	}

	function currentPickerState() {
		const picker = state?.modelPicker;
		if (picker) {
			return picker;
		}
		const fallback = state?.model;
		return {
			loading: false,
			busy: false,
			model: fallback?.model ? { value: fallback.model, label: fallback.model } : undefined,
			effort: fallback?.effort ? { value: fallback.effort, label: fallback.effort } : undefined,
			models: [],
			efforts: [],
			effortLabel: 'Reasoning effort',
		};
	}

	function closePickers(restoreFocus = false) {
		const previous = openMenu;
		openMenu = null;
		activeOptionIndex = -1;
		if (modelMenu) {
			modelMenu.hidden = true;
			modelMenu.style.removeProperty('--menu-shift');
		}
		if (model) {
			model.setAttribute('aria-expanded', 'false');
		}
		if (effortMenu) {
			effortMenu.hidden = true;
			effortMenu.style.removeProperty('--menu-shift');
		}
		if (effort) {
			effort.setAttribute('aria-expanded', 'false');
		}
		if (restoreFocus) {
			if (previous === 'model') {
				model?.focus();
			} else if (previous === 'effort') {
				effort?.focus();
			}
		}
	}

	function positionMenu(menu) {
		if (!menu || menu.hidden) {
			return;
		}
		menu.style.setProperty('--menu-shift', '0px');
		const rect = menu.getBoundingClientRect();
		const margin = 10;
		let shift = 0;
		if (rect.left < margin) {
			shift = margin - rect.left;
		} else if (rect.right > window.innerWidth - margin) {
			shift = window.innerWidth - margin - rect.right;
		}
		if (shift !== 0) {
			menu.style.setProperty('--menu-shift', `${Math.round(shift)}px`);
		}
	}

	function setHighlighted(list, index) {
		const options = list ? [...list.querySelectorAll('.picker-option')] : [];
		if (!options.length) {
			activeOptionIndex = -1;
			return;
		}
		activeOptionIndex = Math.max(0, Math.min(index, options.length - 1));
		for (let i = 0; i < options.length; i++) {
			options[i].dataset.highlighted = String(i === activeOptionIndex);
		}
		options[activeOptionIndex].scrollIntoView({ block: 'nearest' });
	}

	function renderModelMenu() {
		if (!modelMenu || !modelList || !modelEmpty) {
			return;
		}
		const picker = currentPickerState();
		const models = picker.models ?? [];
		const activeValue = optimisticModel ?? picker.model?.value;
		const showSearch = models.length >= 7;
		if (modelSearchWrap) {
			modelSearchWrap.hidden = !showSearch;
		}
		const query = showSearch ? modelQuery.trim().toLowerCase() : '';
		const filtered = query
			? models.filter(item =>
				item.label.toLowerCase().includes(query)
				|| item.value.toLowerCase().includes(query)
				|| (item.description ?? '').toLowerCase().includes(query))
			: models;

		modelList.replaceChildren();
		if (picker.loading && !models.length) {
			modelList.hidden = true;
			modelEmpty.hidden = false;
			modelEmpty.textContent = 'Loading models…';
			return;
		}
		if (!filtered.length) {
			modelList.hidden = true;
			modelEmpty.hidden = false;
			modelEmpty.textContent = models.length ? 'No matching models' : 'No models available';
			return;
		}

		modelList.hidden = false;
		modelEmpty.hidden = true;
		let selectedIndex = -1;
		filtered.forEach((item, index) => {
			const selected = item.value === activeValue;
			if (selected) {
				selectedIndex = index;
			}
			const option = node('button', 'picker-option');
			option.type = 'button';
			option.setAttribute('role', 'option');
			option.setAttribute('aria-selected', String(selected));
			option.dataset.value = item.value;
			const body = node('span', 'picker-option-body');
			const titleRow = node('span', 'picker-option-title-row');
			titleRow.append(node('span', 'picker-option-title', item.label));
			if (item.default) {
				titleRow.append(node('span', 'picker-badge', 'Default'));
			}
			body.append(titleRow);
			if (item.description) {
				body.append(node('span', 'picker-option-desc', item.description));
			}
			const checkSlot = node('span', 'picker-check-slot');
			if (selected) {
				checkSlot.append(checkIcon());
			}
			option.append(body, checkSlot);
			option.addEventListener('pointerenter', () => setHighlighted(modelList, index));
			option.addEventListener('mousedown', event => event.preventDefault());
			option.addEventListener('click', () => chooseModel(item));
			modelList.append(option);
		});
		if (openMenu === 'model') {
			setHighlighted(modelList, selectedIndex >= 0 ? selectedIndex : 0);
			requestAnimationFrame(() => positionMenu(modelMenu));
		}
	}

	function renderEffortMenu() {
		if (!effortMenu || !effortList) {
			return;
		}
		const picker = currentPickerState();
		const efforts = picker.efforts ?? [];
		const activeValue = optimisticEffort ?? picker.effort?.value;
		if (effortHeader) {
			effortHeader.textContent = picker.effortLabel || 'Reasoning effort';
		}
		effortList.replaceChildren();
		let selectedIndex = -1;
		efforts.forEach((item, index) => {
			const selected = item.value === activeValue;
			if (selected) {
				selectedIndex = index;
			}
			const option = node('button', 'picker-option picker-option-compact');
			option.type = 'button';
			option.setAttribute('role', 'option');
			option.setAttribute('aria-selected', String(selected));
			option.dataset.value = item.value;
			const tier = normalizeEffortTier(item.value);
			const dot = node('span', 'effort-dot');
			if (tier) {
				dot.dataset.tier = tier;
			}
			const body = node('span', 'picker-option-body');
			const titleRow = node('span', 'picker-option-title-row');
			titleRow.append(dot, node('span', 'picker-option-title', item.label));
			if (item.default) {
				titleRow.append(node('span', 'picker-badge', 'Default'));
			}
			body.append(titleRow);
			if (item.description) {
				body.append(node('span', 'picker-option-desc', item.description));
			}
			const checkSlot = node('span', 'picker-check-slot');
			if (selected) {
				checkSlot.append(checkIcon());
			}
			option.append(body, checkSlot);
			option.addEventListener('pointerenter', () => setHighlighted(effortList, index));
			option.addEventListener('mousedown', event => event.preventDefault());
			option.addEventListener('click', () => chooseEffort(item));
			effortList.append(option);
		});
		if (openMenu === 'effort') {
			setHighlighted(effortList, selectedIndex >= 0 ? selectedIndex : 0);
			requestAnimationFrame(() => positionMenu(effortMenu));
		}
	}

	function chooseModel(item) {
		const picker = currentPickerState();
		closePickers(false);
		prompt.focus();
		if (item.value === picker.model?.value) {
			return;
		}
		optimisticModel = item.value;
		if (modelLabel) {
			modelLabel.textContent = item.label;
		}
		postMessage({ type: 'selectModel', model: item.value });
	}

	function chooseEffort(item) {
		const picker = currentPickerState();
		closePickers(false);
		prompt.focus();
		if (item.value === picker.effort?.value) {
			return;
		}
		optimisticEffort = item.value;
		if (effortLabel) {
			effortLabel.textContent = item.label;
		}
		if (effort) {
			effort.dataset.tier = normalizeEffortTier(item.value);
		}
		postMessage({ type: 'selectEffort', effort: item.value });
	}

	function openPickerMenu(kind) {
		if (openMenu === kind) {
			closePickers(true);
			return;
		}
		completion.close();
		closePickers(false);
		const picker = currentPickerState();
		if (kind === 'model' && modelMenu && model) {
			openMenu = 'model';
			modelQuery = '';
			if (modelSearch) {
				modelSearch.value = '';
			}
			modelMenu.tabIndex = -1;
			modelMenu.hidden = false;
			model.setAttribute('aria-expanded', 'true');
			if (!picker.models.length && !picker.loading) {
				postMessage({ type: 'loadModels' });
			}
			renderModelMenu();
			requestAnimationFrame(() => {
				positionMenu(modelMenu);
				if (modelSearch && modelSearchWrap && !modelSearchWrap.hidden) {
					modelSearch.focus();
				} else {
					modelMenu.focus({ preventScroll: true });
				}
			});
		} else if (kind === 'effort' && effortMenu && effort && picker.efforts.length > 0) {
			openMenu = 'effort';
			effortMenu.tabIndex = -1;
			effortMenu.hidden = false;
			effort.setAttribute('aria-expanded', 'true');
			renderEffortMenu();
			requestAnimationFrame(() => {
				positionMenu(effortMenu);
				effortMenu.focus({ preventScroll: true });
			});
		}
	}

	function refreshPickers(disabled) {
		if (!modelPicker || !model || !modelLabel) {
			return;
		}
		const picker = currentPickerState();
		const pickerDisabled = disabled || Boolean(picker.busy);
		model.disabled = pickerDisabled;
		model.dataset.busy = String(Boolean(picker.busy));
		const activeModelLabel = picker.model?.label
			?? (picker.loading ? 'Loading…' : 'Model');
		modelLabel.textContent = activeModelLabel;
		model.title = picker.model
			? `${picker.model.label} (${picker.model.value})`
			: 'Choose model';

		if (effortPicker && effort && effortLabel) {
			const hasEfforts = picker.efforts.length > 0;
			const shownEffort = picker.effort;
			effortPicker.hidden = !hasEfforts && !shownEffort;
			const effortText = shownEffort?.label ?? picker.efforts[0]?.label ?? '';
			effortLabel.textContent = effortText;
			const tier = normalizeEffortTier(shownEffort?.value ?? picker.efforts[0]?.value);
			effort.dataset.tier = tier;
			effort.disabled = pickerDisabled || !hasEfforts;
			const effortHeading = picker.effortLabel || 'Reasoning effort';
			effort.title = effortText ? `${effortHeading}: ${effortText}` : effortHeading;
			effort.setAttribute('aria-label', effort.title);
		}

		if (pickerDisabled && openMenu) {
			closePickers(false);
		} else if (openMenu === 'model') {
			renderModelMenu();
		} else if (openMenu === 'effort') {
			renderEffortMenu();
		}
	}

	function refreshControls() {
		const waiting = !state || state.busy || pendingDraft !== undefined;
		const composeBlocked = !state || pendingDraft !== undefined || (state.busy && !state.canQueue);
		const actionInProgress = loadingHistory || loadingOlder || choosingPermission || completion.isPending();
		const canSubmit = state && (!state.busy || state.canQueue) && pendingDraft === undefined
			&& !actionInProgress && !images.reading && (Boolean(prompt.value.trim()) || images.items.length > 0);
		send.disabled = !canSubmit;
		if (state?.canQueue) {
			send.textContent = 'Queue';
			send.title = 'Queue message';
		} else {
			if (send.innerHTML !== sendDefaultHtml) {
				send.innerHTML = sendDefaultHtml;
			}
			send.title = 'Send message';
		}
		send.setAttribute('aria-label', send.title);
		steer.disabled = !canSubmit || !state?.canSteer;
		steer.hidden = !state?.canSteer;
		history.disabled = waiting || actionInProgress;
		chatActions.disabled = waiting || actionInProgress;
		transcript.classList.toggle('chat-busy', Boolean(state?.busy));
		transcript.classList.toggle('can-fork', Boolean(state?.canFork));
		reference.disabled = composeBlocked || actionInProgress;
		skill.disabled = composeBlocked || actionInProgress;
		permissions.disabled = composeBlocked || actionInProgress;
		if (permissionsLabel) {
			permissionsLabel.textContent = state?.permission ?? 'Permissions';
		}
		refreshPickers(composeBlocked || actionInProgress);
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
		if (value !== undefined && value !== '') {
			element.textContent = value;
		}
		return element;
	}

	function flashCopied(button, labelNode, defaultText) {
		const target = labelNode ?? button;
		clearTimeout(button._copyTimer);
		target.textContent = 'Copied';
		button.dataset.copied = 'true';
		button._copyTimer = setTimeout(() => {
			target.textContent = defaultText;
			delete button.dataset.copied;
		}, 1400);
	}

	function updateActivityLabel(group, live = false, tail = false) {
		const steps = group.lastElementChild.children;
		const summary = group.firstElementChild;
		const current = live && tail && Array.from(steps).findLast(step => step.dataset.tone === 'running');
		const step = current || (steps.length === 1 ? steps[0] : undefined);
		const label = step?.dataset.description ?? `${steps.length} steps`;
		const latest = group.lastElementChild.lastElementChild?.dataset.description ?? label;
		group.dataset.live = String(live);
		group.dataset.running = String(Boolean(current));
		const summaryLabel = summary.querySelector('.activity-summary-label');
		const latestLabel = summary.querySelector('.activity-summary-latest');
		summaryLabel.textContent = label;
		summaryLabel.title = label;
		latestLabel.textContent = latest;
		latestLabel.title = latest;
	}

	function appendEntry(destination, element, folded) {
		if (!folded) {
			destination.append(element);
			return;
		}
		let group = destination.lastElementChild;
		if (!group?.classList.contains('activity')) {
			group = node('details', 'activity');
			const summary = node('summary', 'activity-summary');
			summary.append(chevronRightIcon(), node('span', 'activity-summary-label'), node('span', 'activity-summary-latest'));
			group.append(summary, node('div', 'activity-steps'));
			destination.append(group);
		}
		group.lastElementChild.append(element);
	}

	function turnView(id, destination) {
		let turn = turns.get(id);
		if (!turn) {
			const element = node('section', 'chat-turn');
			const timeline = node('div', 'turn-timeline');
			const indicator = node('div', 'turn-indicator');
			const indicatorLabel = node('span', 'turn-indicator-label');
			const elapsed = node('time', 'turn-elapsed');
			indicator.hidden = true;
			indicatorLabel.setAttribute('role', 'status');
			indicator.append(indicatorLabel, elapsed);
			element.append(timeline, indicator);
			destination.append(element);
			turn = { element, timeline, indicator, indicatorLabel, elapsed };
			turns.set(id, turn);
		}
		return turn;
	}

	function elapsedLabel(ms) {
		const seconds = Math.floor(Math.max(0, ms) / 1000);
		const minutes = Math.floor(seconds / 60);
		const hours = Math.floor(minutes / 60);
		if (hours) {
			return `${hours}h ${minutes % 60}m ${seconds % 60}s`;
		}
		return minutes ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
	}

	function updateElapsed() {
		const turn = turns.get(activeTurn);
		const startedAt = turn?.activity?.startedAt;
		if (startedAt !== undefined) {
			const elapsed = elapsedLabel(Date.now() - startedAt);
			if (turn.elapsed.textContent !== elapsed) {
				turn.elapsed.textContent = elapsed;
			}
		}
	}

	function renderTurn(id, displayState) {
		const turn = turns.get(id);
		if (!turn) {
			return;
		}
		const { timeline, indicator, indicatorLabel, elapsed, activity } = turn;
		const live = id === activeTurn;
		const settled = activity && !live && activity.status !== 'inProgress';
		turn.element.dataset.settled = String(Boolean(settled));
		unfoldTurn(turn);
		const children = Array.from(timeline.children);
		const lastUser = children.findLastIndex(element => element.classList.contains('user'));
		const work = children.slice(lastUser + 1);
		const last = work.at(-1);
		for (const element of children) {
			if (element.classList.contains('activity')) {
				updateActivityLabel(element, live, element === last);
			}
		}
		indicator.hidden = !live;
		if (!live) {
			indicator.append(elapsed);
		}
		if (live) {
			const runningTool = last?.dataset.running === 'true';
			let label = runningTool ? '' : 'Working…';
			if (displayState?.waitingApproval) {
				label = 'Waiting for approval…';
			} else if (displayState?.canStop === false) {
				label = displayState.status;
			}
			if (indicatorLabel.textContent !== label) {
				indicatorLabel.textContent = label;
			}
			elapsed.hidden = activity?.startedAt === undefined;
			if (runningTool && !label) {
				last.firstElementChild.append(elapsed);
			} else {
				indicator.append(elapsed);
			}
			indicator.hidden = runningTool && !label;
			updateElapsed();
		}
		if (!settled) {
			return;
		}
		const successful = activity.status === 'completed';
		const outcome = turnOutcome.get(activity.status) ?? 'Failed';
		let summaryText = successful ? 'Execution details' : outcome;
		if (activity.durationMs !== undefined) {
			const duration = elapsedLabel(activity.durationMs);
			summaryText = successful ? `Worked for ${duration}` : `${outcome} after ${duration}`;
		}
		const answer = work.find(element => element.dataset.answer === 'true'
			&& (element.dataset.phase === 'final_answer' || element.dataset.phase === 'partial_answer'))
			?? (last?.dataset.answer === 'true' && !last.dataset.phase ? last : undefined);
		let process = answer ? work.slice(0, work.indexOf(answer)) : work;
		if (!answer && work.some(element => !element.classList.contains('activity'))) {
			process = [];
		}
		if (!process.length && activity.durationMs === undefined && successful) {
			return;
		}
		if (!process.length) {
			turn.result ??= node('div', 'turn-result');
			turn.result.textContent = summaryText;
			timeline.insertBefore(turn.result, work[0] ?? null);
			return;
		}
		const disclosure = turn.process ?? node('details', 'turn-process');
		if (!turn.process) {
			const summary = node('summary', 'activity-summary');
			summary.append(chevronRightIcon(), node('span', 'activity-summary-label'));
			disclosure.append(summary, node('div', 'turn-process-body'));
			turn.process = disclosure;
		}
		disclosure.querySelector('.activity-summary-label').textContent = summaryText;
		process[0].before(disclosure);
		disclosure.lastElementChild.append(...process);
		for (const element of process) {
			if (element.classList.contains('activity')) {
				element.open = true;
			}
		}
	}

	const turnOutcome = new Map([
		['interrupted', 'Stopped'],
		['cancelled', 'Stopped'],
		['disconnected', 'Disconnected'],
	]);

	function unfoldTurn(turn) {
		if (turn.process) {
			turn.process.replaceWith(...turn.process.lastElementChild.children);
		}
		turn.result?.remove();
	}

	function statusCategory(text) {
		if (!text) {
			return '';
		}
		const lower = String(text).toLowerCase();
		if (lower.includes('fail') || lower.includes('error') || lower.includes('declin') || lower.includes('cancel') || lower.includes('interrupt')) {
			return 'error';
		}
		if (lower.includes('progress') || lower.includes('running') || lower.includes('pending')) {
			return 'running';
		}
		if (lower.includes('complet') || lower.includes('done') || lower.includes('success')) {
			return 'done';
		}
		return 'neutral';
	}

	function activityDescription(row, tone) {
		const kind = row.activityKind;
		let action = row.label;
		if (kind === 'search' || row.label === 'Web search') {
			action = tone === 'running' ? 'Searching' : 'Search';
		} else if (kind === 'read') {
			action = tone === 'running' ? 'Reading' : 'Read';
		} else if (kind === 'listFiles') {
			action = tone === 'running' ? 'Listing files' : 'List files';
		} else if (row.label === 'Command' || kind === 'execute') {
			action = tone === 'running' ? 'Running' : 'Command';
		} else if (row.label === 'Reasoning' && tone === 'running') {
			action = 'Thinking…';
		}
		const text = row.label === 'Reasoning' || row.label === 'Plan progress' ? '' : row.text.trim().split('\n', 1)[0];
		return text ? `${action} · ${text}` : action;
	}

	function upsert(row, destination, insertions) {
		let entry = entries.get(row.id);
		if (!entry) {
			const user = row.label === 'You';
			const renderMarkdown = !row.folded && !user;
			const element = node(row.folded ? 'details' : 'article', row.folded ? 'entry step' : user ? 'entry user' : 'entry reply');
			const heading = node(row.folded ? 'summary' : 'div', 'entry-heading');
			if (row.folded) {
				heading.append(chevronRightIcon());
			}
			const label = node('span', 'entry-label', row.label);
			const preview = node('span', 'step-preview');
			const badge = node('span', 'entry-status');
			const body = node('div', renderMarkdown ? 'entry-body markdown' : 'entry-body');
			const detail = node('pre', 'entry-detail');
			const detailText = document.createTextNode('');
			detail.append(detailText);
			heading.append(label, preview, badge);
			const media = node('div', 'message-media');
			media.hidden = true;
			element.append(heading, media, body, detail);
			const actions = node('div', 'message-actions');
			const action = (className, text, callback, icon) => {
				const button = node('button', className);
				button.type = 'button';
				const textNode = node('span', undefined, text);
				if (icon) {
					button.append(icon);
				}
				button.append(textNode);
				button.addEventListener('click', () => callback(button, textNode));
				actions.append(button);
				return button;
			};
			if (renderMarkdown) {
				const copy = action('ghost-action copy-message', 'Copy', (btn, span) => {
					postMessage({ type: 'copyResponse', text: entry.text });
					flashCopied(btn, span, 'Copy');
				}, copyIcon());
				copy.setAttribute('aria-label', 'Copy response as Markdown');
			}
			if (!row.folded) {
				action('ghost-action row-fork', 'Fork', () => postMessage({ type: 'rowFork', id: row.id }));
				if (user) {
					action('ghost-action row-fork', 'Rewind', () => postMessage({ type: 'rowRewind', id: row.id }));
				}
			}
			const diff = action('ghost-action diff-action', 'Open diff', () => postMessage({ type: 'openDiff', id: row.id }));
			diff.hidden = true;
			element.append(actions);
			entry = { element, heading, label, preview, badge, body, detail, detailText, media, actions, diff, text: '', renderMarkdown };
			entries.set(row.id, entry);
			const existingTurn = turns.get(row.turnId);
			let timeline = destination;
			if (insertions && existingTurn?.element.isConnected) {
				if (!insertions.has(existingTurn)) {
					insertions.set(existingTurn, document.createDocumentFragment());
				}
				timeline = insertions.get(existingTurn);
			} else if (row.turnId) {
				const turn = turnView(row.turnId, destination);
				unfoldTurn(turn);
				timeline = turn.timeline;
			}
			appendEntry(timeline, element, row.folded);
		}
		entry.element.dataset.phase = row.phase ?? '';
		entry.element.dataset.answer = String(entry.renderMarkdown && row.label !== 'Plan' && Boolean(row.text || row.images?.length));
		entry.turnId = row.turnId;
		if (row.turnId) {
			dirtyTurns.add(row.turnId);
		}
		entry.label.textContent = row.label;
		entry.actions.classList.toggle('has-turn', Boolean(row.turnId));
		entry.diff.hidden = !row.hasDiff;
		if (row.images?.length && !entry.media.childElementCount) {
			const thumbnails = row.images.filter(url => /^data:image\/(?:png|jpeg|gif|webp);base64,/.test(url))
				.map(url => window.chatImages.thumbnail(url, 'attached image', true));
			entry.media.replaceChildren(...thumbnails);
			entry.media.hidden = !thumbnails.length;
		}
		entry.badge.textContent = row.status ?? '';
		const tone = statusCategory(row.status);
		entry.badge.dataset.tone = tone;
		if (row.folded) {
			const description = activityDescription(row, tone);
			entry.preview.textContent = description;
			entry.heading.title = description;
			entry.element.dataset.description = description;
			entry.element.dataset.tone = tone;
			if (!row.turnId) {
				updateActivityLabel(entry.element.parentElement.parentElement);
			}
		}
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
			if (entry.renderMarkdown && entry.label.textContent !== 'Plan') {
				entry.element.dataset.answer = 'true';
			}
			if (entry.turnId) {
				dirtyTurns.add(entry.turnId);
			}
		}
		if (delta.detail) {
			entry.detailText.appendData(delta.detail);
			entry.detail.hidden = false;
		}
	}

	function prependEntries(destination, fragment) {
		const lastOlder = fragment.lastElementChild;
		const firstCurrent = destination.firstElementChild;
		if (lastOlder?.classList.contains('activity') && firstCurrent?.classList.contains('activity')) {
			firstCurrent.lastElementChild.prepend(...lastOlder.lastElementChild.children);
			updateActivityLabel(firstCurrent);
			lastOlder.remove();
		}
		destination.prepend(fragment);
	}

	function renderMarkdown() {
		for (const entry of dirtyMarkdown) {
			entry.body.innerHTML = markdown.render(entry.text);
			for (const code of entry.body.querySelectorAll('pre > code')) {
				const frame = node('div', 'code-frame');
				const bar = node('div', 'code-toolbar');
				const language = [...code.classList].find(name => name.startsWith('language-'));
				const label = node('span', 'code-lang', language?.slice(9) || 'code');
				const copy = node('button', 'ghost-action copy-message');
				copy.type = 'button';
				const copyLabel = node('span', undefined, 'Copy');
				copy.append(copyIcon(), copyLabel);
				copy.setAttribute('aria-label', 'Copy code block');
				copy.addEventListener('click', () => {
					postMessage({ type: 'copyResponse', text: code.textContent });
					flashCopied(copy, copyLabel, 'Copy');
				});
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
			const badge = node('span', 'queued-badge', item.failed ? 'Paused' : 'Queued');
			if (item.failed) {
				badge.dataset.tone = 'error';
			}
			const text = node('textarea', 'queued-text');
			text.value = queueEdits.get(item.id) ?? item.text;
			text.rows = 1;
			text.readOnly = !queueEdits.has(item.id);
			text.setAttribute('aria-label', 'Queued message ' + (index + 1));
			const actions = node('div', 'queued-actions');
			const button = (content, action, title) => {
				const control = node('button', typeof content === 'string' ? 'ghost' : 'ghost icon-btn');
				control.type = 'button';
				if (typeof content === 'string') {
					control.textContent = content;
				} else {
					control.append(content);
				}
				control.title = title ?? (typeof content === 'string' ? content : '');
				control.setAttribute('aria-label', control.title);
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
			}, 'Edit queued message');
			const cancel = button('Cancel', cancelEditing, 'Cancel queued edit');
			cancel.hidden = text.readOnly;
			text.addEventListener('input', () => queueEdits.set(item.id, text.value));
			text.addEventListener('keydown', event => {
				if (!text.readOnly && event.key === 'Escape') {
					cancelEditing();
				}
			});
			button(arrowUpIcon(), () => post('up'), 'Move earlier').disabled = index === 0;
			button(arrowDownIcon(), () => post('down'), 'Move later').disabled = index === items.length - 1;
			button(closeIcon(), () => post('remove'), 'Remove queued message');
			if (item.failed) {
				button('Resume', () => post('retry'), 'Resume queued message');
			}
			card.append(badge, text, actions);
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
			const header = node('div', 'approval-header');
			header.append(alertIcon(), node('strong', undefined, request.title));
			const choices = node('div', 'approval-actions');
			request.decisions.forEach((decision, index) => {
				const button = node('button', index === 0 ? 'primary' : 'secondary', decision.label);
				button.type = 'button';
				button.addEventListener('click', () => {
					for (const choice of choices.children) {
						choice.disabled = true;
					}
					vscode.postMessage({ type: 'approve', key: request.key, decision: decision.id });
				});
				choices.append(button);
			});
			card.append(header);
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
			const label = node('span', 'attachment-name', relative);
			label.title = relative;
			const remove = node('button', 'ghost icon-btn attachment-remove');
			remove.type = 'button';
			remove.append(closeIcon());
			remove.setAttribute('aria-label', `Remove ${relative}`);
			remove.addEventListener('click', () => {
				vscode.postMessage({ type: 'removeFile', relative });
				prompt.focus();
			});
			chip.append(fileIcon(), label, remove);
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
		if (update?.type === 'permissionsDone') {
			choosingPermission = false;
			refreshControls();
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
			turns.clear();
			dirtyTurns.clear();
			dirtyMarkdown.clear();
			following = true;
		}
		if (hasOlderRows) {
			const fragment = document.createDocumentFragment();
			const insertions = new Map();
			for (const row of update.older) {
				upsert(row, fragment, insertions);
			}
			for (const [turn, rows] of insertions) {
				unfoldTurn(turn);
				prependEntries(turn.timeline, rows);
			}
			prependEntries(transcript, fragment);
		}
		for (const row of update.rows ?? []) {
			upsert(row, transcript);
		}
		for (const delta of update.deltas ?? []) {
			appendDelta(delta);
		}
		for (const activity of update.turns ?? []) {
			const turn = turns.get(activity.id);
			if (turn) {
				turn.activity = activity;
				dirtyTurns.add(activity.id);
			} else if (activity.id === update.activeTurn) {
				turnView(activity.id, transcript).activity = activity;
			}
		}
		if (activeTurn !== update.activeTurn) {
			dirtyTurns.add(activeTurn);
			activeTurn = update.activeTurn;
			clearInterval(elapsedTimer);
			elapsedTimer = activeTurn ? setInterval(updateElapsed, 250) : undefined;
		}
		if (activeTurn) {
			turnView(activeTurn, transcript);
			dirtyTurns.add(activeTurn);
		}
		for (const id of dirtyTurns) {
			renderTurn(id, update.state ?? state);
		}
		dirtyTurns.clear();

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
			optimisticModel = null;
			optimisticEffort = null;
			chatTitle.textContent = state.chatName || chatTitle.dataset.branch;
			const usage = state.usage;
			if (contextUsage) {
				contextUsage.hidden = !usage;
				if (usage) {
					const percent = Math.max(0, Math.min(100, Math.round(100 * usage.used / usage.limit)));
					const text = `${usage.used.toLocaleString()} / ${usage.limit.toLocaleString()} context tokens (${percent}%)`;
					contextUsage.title = text;
					contextUsage.setAttribute('aria-valuenow', String(percent));
					contextUsage.setAttribute('aria-valuetext', text);
					contextUsage.dataset.critical = String(percent >= 85);
					if (contextRingFill) {
						contextRingFill.style.strokeDasharray = `${ringCircumference}`;
						contextRingFill.style.strokeDashoffset = `${ringCircumference * (1 - percent / 100)}`;
					}
					if (contextUsageText) {
						contextUsageText.textContent = `${percent}%`;
					}
				}
			}
			const statusText = !activeTurn && (state.busy || state.preparing) ? state.status : '';
			if (status.textContent !== statusText) {
				status.textContent = statusText;
			}
			status.dataset.active = String(Boolean(statusText));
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
		if (openMenu === 'model') {
			positionMenu(modelMenu);
		} else if (openMenu === 'effort') {
			positionMenu(effortMenu);
		}
	});
	resize.observe(transcript);
	resize.observe(scroll);
	window.addEventListener('resize', () => {
		if (openMenu === 'model') {
			positionMenu(modelMenu);
		} else if (openMenu === 'effort') {
			positionMenu(effortMenu);
		}
	});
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

	reference.addEventListener('click', () => {
		closePickers(false);
		completion.open('reference');
	});
	skill.addEventListener('click', () => {
		closePickers(false);
		completion.open('skill');
	});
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
		closePickers(false);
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
		closePickers(false);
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

	model?.addEventListener('click', event => {
		event.stopPropagation();
		openPickerMenu('model');
	});
	effort?.addEventListener('click', event => {
		event.stopPropagation();
		openPickerMenu('effort');
	});
	modelSearch?.addEventListener('input', () => {
		modelQuery = modelSearch.value;
		renderModelMenu();
	});

	function handleMenuKeydown(event) {
		if (!openMenu) {
			return;
		}
		const list = openMenu === 'model' ? modelList : effortList;
		const options = list ? [...list.querySelectorAll('.picker-option')] : [];
		if (event.key === 'Escape') {
			event.preventDefault();
			closePickers(true);
			return;
		}
		if (!options.length) {
			return;
		}
		if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
			event.preventDefault();
			const delta = event.key === 'ArrowDown' ? 1 : -1;
			const next = activeOptionIndex < 0 ? 0 : (activeOptionIndex + delta + options.length) % options.length;
			setHighlighted(list, next);
			if (document.activeElement !== modelSearch) {
				options[next].focus();
			}
		} else if (event.key === 'Home') {
			event.preventDefault();
			setHighlighted(list, 0);
			if (document.activeElement !== modelSearch) {
				options[0].focus();
			}
		} else if (event.key === 'End') {
			event.preventDefault();
			setHighlighted(list, options.length - 1);
			if (document.activeElement !== modelSearch) {
				options[options.length - 1].focus();
			}
		} else if (event.key === 'Enter' && activeOptionIndex >= 0) {
			event.preventDefault();
			options[activeOptionIndex]?.click();
		}
	}

	modelMenu?.addEventListener('keydown', handleMenuKeydown);
	effortMenu?.addEventListener('keydown', handleMenuKeydown);
	document.addEventListener('pointerdown', event => {
		if (!openMenu) {
			return;
		}
		const target = event.target;
		if (modelPicker?.contains(target) || effortPicker?.contains(target)) {
			return;
		}
		closePickers(false);
	});
	document.addEventListener('keydown', event => {
		if (openMenu && event.key === 'Escape') {
			event.preventDefault();
			closePickers(true);
		}
	});

	history.addEventListener('click', () => {
		closePickers(false);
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
