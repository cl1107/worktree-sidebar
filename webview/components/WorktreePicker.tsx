import { createMemo, createSignal, For, onSettled, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { BranchIcon, CheckIcon, ChevronDownIcon, SearchIcon } from '../icons';
import type { HomeWorktreeOption } from '../types';

export function WorktreePicker(props: {
	worktrees: HomeWorktreeOption[];
	cwd: string;
	disabled?: boolean;
	all?: boolean;
	newChat?: boolean;
	onSelect: (cwd: string) => void;
}): JSX.Element {
	const [open, setOpen] = createSignal(false);
	const [query, setQuery] = createSignal('');
	const [index, setIndex] = createSignal(0);
	const id = props.all ? 'history-worktrees' : 'chat-worktrees';
	const options = createMemo<HomeWorktreeOption[]>(() => props.all
		? [{ cwd: '', label: 'All worktrees' }, ...props.worktrees]
		: props.worktrees);
	const label = createMemo(() => {
		const selected = options().find(item => item.cwd === props.cwd);
		if (!selected) return props.cwd || 'Select a worktree';
		if (!props.worktrees.some(item => item.cwd !== props.cwd && item.label === selected.label)) return selected.label;
		return selected.label + ' · ' + (selected.description || selected.cwd.split(/[\\/]/).pop());
	});
	const matches = createMemo(() => {
		const term = query().trim().toLowerCase();
		return options().filter(item => [item.label, item.description, item.cwd].some(value => value?.toLowerCase().includes(term)));
	});
	let root!: HTMLDivElement;
	let button!: HTMLButtonElement;
	let menu!: HTMLDivElement;
	let input!: HTMLInputElement;

	function position() {
		if (!open()) return;
		const rect = button.getBoundingClientRect();
		const above = rect.top - 12;
		const below = window.innerHeight - rect.bottom - 12;
		const up = below < 300 && above > below;
		menu.style.maxHeight = Math.max(0, up ? above : below) + 'px';
		menu.style.top = up ? 'auto' : rect.bottom + 4 + 'px';
		menu.style.bottom = up ? window.innerHeight - rect.top + 4 + 'px' : 'auto';
		menu.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - menu.offsetWidth - 8)) + 'px';
	}

	function highlight(next: number) {
		setIndex(next);
		requestAnimationFrame(() => {
			if (open()) document.getElementById(id + '-' + next)?.scrollIntoView({ block: 'nearest' });
		});
	}

	function toggle() {
		if (open()) return close();
		setQuery('');
		setOpen(true);
		requestAnimationFrame(() => {
			if (!open()) return;
			position();
			input.focus({ preventScroll: true });
		});
		highlight(Math.max(0, options().findIndex(item => item.cwd === props.cwd)));
	}

	function close(restore = true) {
		setOpen(false);
		if (restore) button.focus({ preventScroll: true });
	}

	function choose(item: HomeWorktreeOption) {
		close();
		if (item.cwd !== props.cwd) props.onSelect(item.cwd);
	}

	function keydown(event: KeyboardEvent) {
		if (event.isComposing || event.keyCode === 229) return;
		const rows = matches();
		if (event.key === 'Tab') return close(false);
		if (!['ArrowDown', 'ArrowUp', 'Enter', 'Escape'].includes(event.key)) return;
		event.preventDefault();
		event.stopPropagation();
		if (event.key === 'Escape') return close();
		if (!rows.length) return;
		if (event.key === 'Enter') {
			if (rows[index()]) choose(rows[index()]);
		} else {
			highlight((index() + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length);
		}
	}

	onSettled(() => {
		const outside = (event: Event) => {
			if (open() && !root.contains(event.target as Node)) close(false);
		};
		document.addEventListener('pointerdown', outside);
		document.addEventListener('focusin', outside);
		window.addEventListener('resize', position);
		window.addEventListener('scroll', position, true);
		return () => {
			document.removeEventListener('pointerdown', outside);
			document.removeEventListener('focusin', outside);
			window.removeEventListener('resize', position);
			window.removeEventListener('scroll', position, true);
		};
	});

	return (
		<div class="wt-picker" ref={root}>
			<button ref={button} type="button" class="ghost wt-trigger" disabled={props.disabled}
				aria-expanded={open() ? 'true' : 'false'} aria-haspopup="listbox" aria-controls={id}
				title={(props.newChat ? 'Start a new chat in another worktree · ' : '') + (props.cwd || 'Filter by worktree')}
				onClick={toggle} onKeyDown={event => {
					if (event.key === 'ArrowDown') { event.preventDefault(); toggle(); }
				}}>
				<BranchIcon /><span>{label()}</span><ChevronDownIcon />
			</button>
			<div ref={menu} class="wt-menu" hidden={!open()} onKeyDown={keydown}>
				<label class="session-browser-search">
					<SearchIcon />
					<input ref={input} type="text" role="combobox" aria-label="Search branches and worktrees"
						aria-expanded={open() ? 'true' : 'false'} aria-controls={id} autocomplete="off"
						aria-activedescendant={matches()[index()] ? id + '-' + index() : undefined}
						placeholder={props.newChat ? 'New chat in worktree…' : 'Search branches or paths…'}
						value={query()} onInput={event => { setQuery(event.currentTarget.value); highlight(0); }} />
				</label>
				<div class="wt-list" role="listbox" id={id} aria-label="Worktrees">
					<Show when={open()}>
						<For each={matches()} keyed={item => item.cwd}>
							{(item, i) => (
								<button type="button" role="option" tabindex="-1" id={id + '-' + i()}
									class="ghost wt-row" data-active={index() === i() ? 'true' : 'false'}
									aria-selected={props.cwd === item().cwd ? 'true' : 'false'}
									onMouseDown={event => event.preventDefault()} onClick={() => choose(item())}>
									<span>{item().label}<small>{item().cwd}</small></span>
									<Show when={props.cwd === item().cwd}><CheckIcon /></Show>
								</button>
							)}
						</For>
						<Show when={!matches().length}><p class="home-muted" role="status">No matching worktrees.</p></Show>
					</Show>
				</div>
			</div>
		</div>
	);
}
