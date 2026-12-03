import { createMemo, createSignal, For, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { ChevronRightIcon } from '../icons';
import { useChat } from '../store/chatStore';
import type { EntryRecord } from '../types';
import {
	TURN_OUTCOME,
	activityDescription,
	elapsedLabel,
	isAnswerEntry,
	statusCategory,
} from '../utils';
import { EntryView } from './EntryView';

export type TimelineGroup =
	| { kind: 'entry'; id: string }
	| { kind: 'activity'; id: string; stepIds: string[] };

export function groupEntryIds(entryIds: readonly string[], entries: Record<string, EntryRecord | undefined>): TimelineGroup[] {
	const groups: TimelineGroup[] = [];
	for (const id of entryIds) {
		const entry = entries[id];
		if (!entry) {
			continue;
		}
		if (entry.folded) {
			const prev = groups.at(-1);
			if (prev && prev.kind === 'activity') {
				prev.stepIds.push(id);
			} else {
				groups.push({ kind: 'activity', id: `activity:${id}`, stepIds: [id] });
			}
		} else {
			groups.push({ kind: 'entry', id });
		}
	}
	return groups;
}

export function ActivityGroupView(props: {
	stepIds: string[];
	live: boolean;
	isTail: boolean;
	forceOpen?: boolean;
	inlineElapsed?: string;
}): JSX.Element {
	const chat = useChat();
	const [opened, setOpened] = createSignal(false);

	const meta = createMemo(() => {
		const steps = props.stepIds
			.map(id => chat.store.entries[id])
			.filter((entry): entry is EntryRecord => Boolean(entry));
		let runningEntry: EntryRecord | undefined;
		if (props.live && props.isTail) {
			for (let i = steps.length - 1; i >= 0; i--) {
				if (statusCategory(steps[i].status) === 'running') {
					runningEntry = steps[i];
					break;
				}
			}
		}
		const primary = runningEntry ?? (steps.length === 1 ? steps[0] : undefined);
		const label = primary
			? activityDescription(primary, statusCategory(primary.status))
			: `${steps.length} steps`;
		const lastStep = steps.at(-1);
		const latest = lastStep
			? activityDescription(lastStep, statusCategory(lastStep.status))
			: label;
		return {
			running: Boolean(runningEntry),
			label,
			latest,
		};
	});

	return (
		<details
			class="activity"
			open={props.forceOpen ? true : undefined}
			data-live={String(props.live)}
			data-running={String(meta().running)}
			onToggle={(event) => {
				if (event.currentTarget.open && !opened()) {
					setOpened(true);
				}
			}}
		>
			<summary class="activity-summary">
				<ChevronRightIcon />
				<span class="activity-summary-label" title={meta().label}>{meta().label}</span>
				<span class="activity-summary-latest" title={meta().latest}>{meta().latest}</span>
				<Show when={props.inlineElapsed}>
					{elapsed => <time class="turn-elapsed">{elapsed()}</time>}
				</Show>
			</summary>
			<Show when={props.forceOpen || opened()}>
				<div class="activity-steps">
					<For each={props.stepIds}>
						{stepId => <EntryView id={stepId} />}
					</For>
				</div>
			</Show>
		</details>
	);
}

function TimelineGroupItem(props: {
	item: TimelineGroup;
	inProcess: boolean;
	live: boolean;
	lastId: string;
	inlineElapsed?: string;
}): JSX.Element {
	const isTail = createMemo(() => !props.inProcess && props.item.id === props.lastId);
	return (
		<Show
			when={props.item.kind === 'activity'}
			fallback={<EntryView id={props.item.id} />}
		>
			<ActivityGroupView
				stepIds={props.item.kind === 'activity' ? props.item.stepIds : []}
				live={props.live}
				isTail={isTail()}
				forceOpen={props.inProcess}
				inlineElapsed={isTail() ? props.inlineElapsed : undefined}
			/>
		</Show>
	);
}

export function TurnView(props: { id: string }): JSX.Element {
	const chat = useChat();
	const [processExpanded, setProcessExpanded] = createSignal(false);
	const turn = createMemo(() => chat.store.turns[props.id]);
	const live = createMemo(() => chat.effectiveActiveTurn() === props.id);
	const activity = createMemo(() => turn()?.activity);
	const settled = createMemo(() => {
		const act = activity();
		return Boolean(act && !live() && act.status !== 'inProgress');
	});

	const groups = createMemo(() => {
		const current = turn();
		return current ? groupEntryIds(current.entryIds, chat.store.entries) : [];
	});

	const layout = createMemo(() => {
		const all = groups();
		let lastUserIdx = -1;
		for (let i = all.length - 1; i >= 0; i--) {
			const item = all[i];
			if (item.kind === 'entry' && chat.store.entries[item.id]?.label === 'You') {
				lastUserIdx = i;
				break;
			}
		}
		const beforeWork = all.slice(0, lastUserIdx + 1);
		const work = all.slice(lastUserIdx + 1);
		const last = work.at(-1);

		let runningTool = false;
		if (live() && last?.kind === 'activity') {
			for (let i = last.stepIds.length - 1; i >= 0; i--) {
				const step = chat.store.entries[last.stepIds[i]];
				if (step && statusCategory(step.status) === 'running') {
					runningTool = true;
					break;
				}
			}
		}

		if (!settled()) {
			return {
				beforeWork,
				work,
				process: [] as TimelineGroup[],
				afterProcess: work,
				showResult: false,
				summaryText: '',
				runningTool,
				lastId: last?.id ?? '',
			};
		}

		const act = activity()!;
		const successful = act.status === 'completed';
		const outcome = TURN_OUTCOME.get(act.status) ?? 'Failed';
		let summaryText = successful ? 'Execution details' : outcome;
		if (act.durationMs !== undefined) {
			const duration = elapsedLabel(act.durationMs);
			summaryText = successful ? `Worked for ${duration}` : `${outcome} after ${duration}`;
		}

		const isExplicitAnswer = (group: TimelineGroup): boolean => {
			if (group.kind !== 'entry') {
				return false;
			}
			const entry = chat.store.entries[group.id];
			return Boolean(entry && isAnswerEntry(entry) && (entry.phase === 'final_answer' || entry.phase === 'partial_answer'));
		};

		let answerIndex = work.findIndex(isExplicitAnswer);
		if (answerIndex < 0 && last?.kind === 'entry') {
			const lastEntry = chat.store.entries[last.id];
			if (lastEntry && isAnswerEntry(lastEntry) && !lastEntry.phase) {
				answerIndex = work.length - 1;
			}
		}

		let process = answerIndex >= 0 ? work.slice(0, answerIndex) : work;
		if (answerIndex < 0 && work.some(item => item.kind !== 'activity')) {
			process = [];
		}
		const afterProcess = process.length ? work.slice(process.length) : work;
		const showResult = !process.length && (act.durationMs !== undefined || !successful);

		return {
			beforeWork,
			work,
			process,
			afterProcess,
			showResult,
			summaryText,
			runningTool: false,
			lastId: last?.id ?? '',
		};
	});

	const indicatorState = createMemo(() => {
		if (!live()) {
			return { label: '', elapsed: '', showElapsed: false, inlineOnTool: false, hidden: true };
		}
		const state = chat.store.serverState;
		const runningTool = layout().runningTool;
		const isOptimistic = Boolean(turn()?.optimistic);
		let label = runningTool ? '' : 'Working…';
		if (state?.waitingApproval) {
			label = 'Waiting for approval…';
		} else if (!isOptimistic && state?.canStop === false && state.status) {
			label = state.status;
		}
		const startedAt = activity()?.startedAt;
		const showElapsed = startedAt !== undefined;
		const elapsed = showElapsed ? elapsedLabel(chat.nowMs() - startedAt) : '';
		const inlineOnTool = runningTool && !label && showElapsed;
		const hidden = runningTool && !label;
		return { label, elapsed, showElapsed, inlineOnTool, hidden };
	});

	return (
		<Show when={turn()}>
			<section class="chat-turn" data-settled={String(settled())}>
				<div class="turn-timeline">
					<For each={layout().beforeWork} keyed={item => item.id}>
						{item => (
							<TimelineGroupItem
								item={item()}
								inProcess={false}
								live={live()}
								lastId={layout().lastId}
								inlineElapsed={indicatorState().inlineOnTool ? indicatorState().elapsed : undefined}
							/>
						)}
					</For>

					<Show when={layout().process.length > 0}>
						<details
							class="turn-process"
							onToggle={(event) => {
								if (event.currentTarget.open && !processExpanded()) {
									setProcessExpanded(true);
								}
							}}
						>
							<summary class="activity-summary">
								<ChevronRightIcon />
								<span class="activity-summary-label">{layout().summaryText}</span>
							</summary>
							<Show when={processExpanded()}>
								<div class="turn-process-body">
									<For each={layout().process} keyed={item => item.id}>
										{item => (
											<TimelineGroupItem
												item={item()}
												inProcess={true}
												live={live()}
												lastId={layout().lastId}
											/>
										)}
									</For>
								</div>
							</Show>
						</details>
					</Show>

					<Show when={layout().showResult}>
						<div class="turn-result">{layout().summaryText}</div>
					</Show>

					<For each={layout().afterProcess} keyed={item => item.id}>
						{item => (
							<TimelineGroupItem
								item={item()}
								inProcess={false}
								live={live()}
								lastId={layout().lastId}
								inlineElapsed={indicatorState().inlineOnTool ? indicatorState().elapsed : undefined}
							/>
						)}
					</For>
				</div>

				<div class="turn-indicator" hidden={indicatorState().hidden}>
					<span class="turn-indicator-label" role="status">{indicatorState().label}</span>
					<Show when={indicatorState().showElapsed && !indicatorState().inlineOnTool}>
						<time class="turn-elapsed">{indicatorState().elapsed}</time>
					</Show>
				</div>
			</section>
		</Show>
	);
}
