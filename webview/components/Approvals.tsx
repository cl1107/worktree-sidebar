import { createSignal, For, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { AlertIcon, ArrowUpIcon, ProgressIcon, QuestionIcon } from '../icons';
import { useChat } from '../store/chatStore';
import type { ApprovalForm, ApprovalFormField, ApprovalFormFieldAnswer, ApprovalFormSubmission, ApprovalRequest } from '../types';

function initialFieldValues(form: ApprovalForm): Record<string, string | number | boolean | string[] | undefined> {
	const values: Record<string, string | number | boolean | string[] | undefined> = Object.create(null);
	for (const field of form.fields) {
		if (field.defaultValue !== undefined) {
			values[field.id] = Array.isArray(field.defaultValue) ? [...field.defaultValue] : field.defaultValue;
		} else if (field.kind === 'multi-select') {
			values[field.id] = [];
		}
	}
	return values;
}

function displayUrlHost(raw: string): string | undefined {
	try {
		return new URL(raw).host || undefined;
	} catch {
		return undefined;
	}
}

function ApprovalFormCard(props: { request: () => ApprovalRequest; form: () => ApprovalForm }): JSX.Element {
	const chat = useChat();
	const [values, setValues] = createSignal<Record<string, string | number | boolean | string[] | undefined>>(
		initialFieldValues(props.form()),
	);
	const [customTexts, setCustomTexts] = createSignal<Record<string, string>>({});
	const customText = (id: string) => Object.hasOwn(customTexts(), id) ? customTexts()[id] : '';
	const [error, setError] = createSignal('');
	const [invalidId, setInvalidId] = createSignal('');
	let formEl!: HTMLFormElement;

	const disabled = () => Boolean(chat.disabledApprovals()[props.request().key]);

	function clearError(): void {
		setError('');
		setInvalidId('');
		chat.clearApprovalError(props.request().key);
	}

	function fieldError(field: ApprovalFormField, message: string): void {
		setError(message);
		setInvalidId(field.id);
		const group = Array.from(formEl.querySelectorAll<HTMLElement>('[data-question-field]'))
			.find(element => element.dataset.questionField === field.id);
		group?.querySelector<HTMLElement>('textarea, input, button')?.focus();
	}

	function setFieldValue(id: string, value: string | number | boolean | string[] | undefined): void {
		clearError();
		setValues(prev => ({ ...prev, [id]: value }));
	}

	function selectSingleOption(field: ApprovalFormField, optionValue: string): void {
		clearError();
		const current = values()[field.id];
		const next = !field.required && current === optionValue ? undefined : optionValue;
		setValues(prev => ({ ...prev, [field.id]: next }));
		setCustomTexts(prev => ({ ...prev, [field.id]: '' }));
	}

	function toggleMultiOption(field: ApprovalFormField, optionValue: string): void {
		clearError();
		setValues(prev => {
			const list = Array.isArray(prev[field.id]) ? [...(prev[field.id] as string[])] : [];
			const idx = list.indexOf(optionValue);
			if (idx >= 0) {
				list.splice(idx, 1);
			} else {
				list.push(optionValue);
			}
			return { ...prev, [field.id]: list };
		});
	}

	function setBoolOption(field: ApprovalFormField, value: boolean): void {
		clearError();
		const current = values()[field.id];
		const next = !field.required && current === value ? undefined : value;
		setValues(prev => ({ ...prev, [field.id]: next }));
		setCustomTexts(prev => ({ ...prev, [field.id]: '' }));
	}

	function onCustomInput(field: ApprovalFormField, text: string): void {
		clearError();
		setCustomTexts(prev => ({ ...prev, [field.id]: text }));
		if (field.kind === 'single-select' && text.trim()) {
			setValues(prev => ({ ...prev, [field.id]: undefined }));
		}
	}

	function submitForm(event?: Event): void {
		event?.preventDefault();
		if (disabled()) return;
		const form = props.form();
		const currentValues = values();
		const answers: Record<string, ApprovalFormFieldAnswer> = Object.create(null);

		for (const field of form.fields) {
			const label = field.title || field.description || field.id;
			const rawVal = currentValues[field.id];
			const custom = field.allowCustom === true ? customText(field.id).trim() : '';

			switch (field.kind) {
				case 'text': {
					const text = typeof rawVal === 'string' ? rawVal : '';
					if (!text.length && field.allowEmpty && field.required) {
						answers[field.id] = { value: '' };
						break;
					}
					if (!text.length || (!field.allowEmpty && !text.trim())) {
						if (field.required) {
							fieldError(field, `Please fill in "${label}".`);
							return;
						}
						answers[field.id] = { skipped: true };
						break;
					}
					const length = [...text].length;
					if (field.min !== undefined && length < field.min) {
						fieldError(field, `"${label}" must be at least ${field.min} characters.`);
						return;
					}
					if (field.max !== undefined && length > field.max) {
						fieldError(field, `"${label}" must be at most ${field.max} characters.`);
						return;
					}
					answers[field.id] = { value: text };
					break;
				}
				case 'number':
				case 'integer': {
					const rawStr = typeof rawVal === 'number' ? String(rawVal) : (typeof rawVal === 'string' ? rawVal.trim() : '');
					const badInput = Array.from(formEl.querySelectorAll<HTMLInputElement>('input[data-question-number]'))
						.some(input => input.dataset.questionNumber === field.id && input.validity.badInput);
					if (badInput) {
						fieldError(field, `"${label}" must be a valid number.`);
						return;
					}
					if (!rawStr) {
						if (field.required) {
							fieldError(field, `Please enter a number for "${label}".`);
							return;
						}
						answers[field.id] = { skipped: true };
						break;
					}
					const parsed = Number(rawStr);
					if (!Number.isFinite(parsed)) {
						fieldError(field, `"${label}" must be a valid number.`);
						return;
					}
					if (field.kind === 'integer' && !Number.isInteger(parsed)) {
						fieldError(field, `"${label}" must be a whole number.`);
						return;
					}
					if (field.min !== undefined && parsed < field.min) {
						fieldError(field, `"${label}" must be at least ${field.min}.`);
						return;
					}
					if (field.max !== undefined && parsed > field.max) {
						fieldError(field, `"${label}" must be at most ${field.max}.`);
						return;
					}
					answers[field.id] = { value: parsed };
					break;
				}
				case 'boolean': {
					if (typeof rawVal === 'boolean') {
						answers[field.id] = { value: rawVal };
					} else if (field.required) {
						fieldError(field, `Please choose an answer for "${label}".`);
						return;
					} else {
						answers[field.id] = { skipped: true };
					}
					break;
				}
				case 'single-select': {
					const selected = typeof rawVal === 'string' ? rawVal : undefined;
					if (custom) {
						answers[field.id] = { custom };
					} else if (selected !== undefined) {
						answers[field.id] = { value: selected };
					} else if (field.required) {
						fieldError(field, `Please select or enter an answer for "${label}".`);
						return;
					} else {
						answers[field.id] = { skipped: true };
					}
					break;
				}
				case 'multi-select': {
					const selected = Array.isArray(rawVal) ? rawVal : [];
					const count = selected.length + (custom ? 1 : 0);
					if (count === 0 && !field.required) {
						answers[field.id] = { skipped: true };
						break;
					}
					if (field.min !== undefined && count < field.min) {
						fieldError(field, `Select at least ${field.min} option(s) for "${label}".`);
						return;
					}
					if (field.max !== undefined && count > field.max) {
						fieldError(field, `Select at most ${field.max} option(s) for "${label}".`);
						return;
					}
					answers[field.id] = {
						value: selected,
						...(custom ? { custom } : {}),
					};
					break;
				}
			}
		}

		const submission: ApprovalFormSubmission = {
			action: form.url && form.fields.length === 0 ? 'openUrl' : 'accept',
			...(form.fields.length ? { answers } : {}),
		};
		chat.submitApprovalForm(props.request().key, submission);
	}

	function dismiss(): void {
		if (disabled()) return;
		chat.submitApprovalForm(props.request().key, { action: 'decline' });
	}

	function onFormKeyDown(event: KeyboardEvent): void {
		if (event.isComposing || event.keyCode === 229) return;
		if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
			event.preventDefault();
			event.stopPropagation();
			submitForm();
		} else if (event.key === 'Enter' && (event.target as HTMLElement).matches('input')) {
			// Enter in a free-text field should not implicitly submit the whole card.
			event.preventDefault();
		}
	}

	function onRadioKeyDown(event: KeyboardEvent): void {
		const target = event.target as HTMLElement;
		if (!target.matches('[role="radio"]') || event.isComposing) return;
		const buttons = Array.from((event.currentTarget as HTMLElement).querySelectorAll<HTMLButtonElement>('[role="radio"]:not(:disabled)'));
		const index = buttons.indexOf(target as HTMLButtonElement);
		if (index < 0 || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
		const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
			: (index + (event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1) + buttons.length) % buttons.length;
		event.preventDefault();
		if (next === index) return;
		buttons[next].focus();
		if (buttons[next].getAttribute('aria-checked') !== 'true') buttons[next].click();
	}

	return (
		<form ref={formEl} class="approval approval-form" novalidate onSubmit={submitForm} onKeyDown={onFormKeyDown}>
			<header class="approval-question-header">
				<span class="approval-question-icon"><QuestionIcon /></span>
				<div class="approval-question-heading">
					<span class="approval-question-eyebrow" title={props.form().source}>
						{props.form().url ? 'External step' : 'Agent question'} · {props.form().source ?? chat.activeAgentLabel()}
					</span>
					<strong title={props.request().title}>{props.request().title}</strong>
				</div>
				<Show when={props.form().fields.length > 1}>
					<span class="approval-question-count" title={`${props.form().fields.length} questions`}>{props.form().fields.length}</span>
				</Show>
			</header>

			<div class="approval-question-body">
				<Show when={props.form().message}>
					{message => <p class="approval-form-message">{message()}</p>}
				</Show>

				<Show when={props.form().url}>
					{url => (
						<div class="approval-form-url">
							<Show when={displayUrlHost(url())}>
								{host => <strong class="approval-question-domain">{host()}</strong>}
							</Show>
							<span class="approval-question-url-host">{url()}</span>
						</div>
					)}
				</Show>

				<Show when={props.form().fields.length > 0}>
					<div class="approval-form-fields">
						<For each={props.form().fields} keyed={field => field.id}>
							{(field, index) => {
								const heading = () => field().title || field().description || field().id;
								const showSubDescription = () => Boolean(field().title && field().description && field().title !== field().description);
								const fieldDisabled = () => disabled();

								return (
									<fieldset class="approval-field" data-question-field={field().id}
										data-invalid={invalidId() === field().id ? 'true' : undefined}
									>
										<legend class="approval-field-label">
											<Show when={props.form().fields.length > 1}><span class="approval-field-index" aria-hidden="true">{index() + 1}</span></Show>
											<span>{heading()}</span>
											<Show when={field().required}>
												<span class="approval-required" title="Required" aria-label="Required">*</span>
											</Show>
										</legend>
										<Show when={showSubDescription()}>
											<div class="approval-field-desc">{field().description}</div>
										</Show>

										<Show when={field().kind === 'single-select'}>
											<div class="approval-options" role="radiogroup" aria-label={heading()} onKeyDown={onRadioKeyDown}>
												<For each={field().options ?? []} keyed={option => option.value}>
													{(option) => {
														const selected = () => values()[field().id] === option().value;
														return (
															<button
																type="button"
																role="radio"
																aria-checked={selected() ? 'true' : 'false'}
																class="approval-option"
																data-selected={String(selected())}
																disabled={fieldDisabled()}
																onClick={() => selectSingleOption(field(), option().value)}
															>
																<span class="approval-option-indicator radio" aria-hidden="true" />
																<span class="approval-option-body">
																	<span class="approval-option-title">
																		<span>{option().label}</span>
																		<Show when={option().recommended}>
																			<span class="approval-badge">Recommended</span>
																		</Show>
																	</span>
																	<Show when={option().description}>
																		<span class="approval-option-desc">{option().description}</span>
																	</Show>
																</span>
															</button>
														);
													}}
												</For>
												<Show when={field().allowCustom === true}>
													<label
														class="approval-option approval-option-custom"
														data-selected={String(Boolean((customText(field().id)).trim()))}
													>
														<span class="approval-custom-label" aria-hidden="true">Other</span>
														<input
															type="text"
															class="approval-inline-input"
															placeholder="Type another answer…"
															aria-label={`Custom answer for ${heading()}`}
															disabled={fieldDisabled()}
															value={customText(field().id)}
															onInput={(e) => onCustomInput(field(), e.currentTarget.value)}
														/>
													</label>
												</Show>
											</div>
										</Show>

										<Show when={field().kind === 'multi-select'}>
											<div class="approval-options" role="group" aria-label={heading()}>
												<For each={field().options ?? []} keyed={option => option.value}>
													{(option) => {
														const selected = () => {
															const list = values()[field().id];
															return Array.isArray(list) && list.includes(option().value);
														};
														return (
															<button
																type="button"
																role="checkbox"
																aria-checked={selected() ? 'true' : 'false'}
																class="approval-option"
																data-selected={String(selected())}
																disabled={fieldDisabled()}
																onClick={() => toggleMultiOption(field(), option().value)}
															>
																<span class="approval-option-indicator checkbox" aria-hidden="true" />
																<span class="approval-option-body">
																	<span class="approval-option-title">
																		<span>{option().label}</span>
																		<Show when={option().recommended}>
																			<span class="approval-badge">Recommended</span>
																		</Show>
																	</span>
																	<Show when={option().description}>
																		<span class="approval-option-desc">{option().description}</span>
																	</Show>
																</span>
															</button>
														);
													}}
												</For>
												<Show when={field().allowCustom === true}>
													<label
														class="approval-option approval-option-custom"
														data-selected={String(Boolean((customText(field().id)).trim()))}
													>
														<span class="approval-custom-label" aria-hidden="true">Other</span>
														<input
															type="text"
															class="approval-inline-input"
															placeholder="Add another answer (optional)…"
															aria-label={`Custom answer for ${heading()}`}
															disabled={fieldDisabled()}
															value={customText(field().id)}
															onInput={(e) => onCustomInput(field(), e.currentTarget.value)}
														/>
													</label>
												</Show>
											</div>
										</Show>

										<Show when={field().kind === 'boolean'}>
											<div class="approval-bool-group">
												<div class="approval-bool-row" role="radiogroup" aria-label={heading()} onKeyDown={onRadioKeyDown}>
													<button
														type="button"
														role="radio"
														aria-checked={values()[field().id] === true ? 'true' : 'false'}
														class="approval-bool-btn"
														data-selected={String(values()[field().id] === true)}
														disabled={fieldDisabled()}
														onClick={() => setBoolOption(field(), true)}
													>
														Yes
													</button>
													<button
														type="button"
														role="radio"
														aria-checked={values()[field().id] === false ? 'true' : 'false'}
														class="approval-bool-btn"
														data-selected={String(values()[field().id] === false)}
														disabled={fieldDisabled()}
														onClick={() => setBoolOption(field(), false)}
													>
														No
													</button>
												</div>
											</div>
										</Show>

										<Show when={field().kind === 'text'}>
											<Show
												when={field().secret}
												fallback={
													<textarea
														class="approval-textarea"
														rows={2}
														placeholder={field().required ? 'Type your answer…' : 'Optional…'}
														aria-label={heading()}
														aria-invalid={invalidId() === field().id ? 'true' : undefined}
														aria-required={field().required ? 'true' : undefined}
														disabled={fieldDisabled()}
														value={typeof values()[field().id] === 'string' ? (values()[field().id] as string) : ''}
														onInput={(e) => setFieldValue(field().id, e.currentTarget.value)}
													/>
												}
											>
												<input
													type="password"
													autocomplete="off"
													class="approval-text-input"
													placeholder={field().required ? 'Type your answer…' : 'Optional…'}
													aria-label={heading()}
													aria-invalid={invalidId() === field().id ? 'true' : undefined}
													aria-required={field().required ? 'true' : undefined}
													disabled={fieldDisabled()}
													value={typeof values()[field().id] === 'string' ? (values()[field().id] as string) : ''}
													onInput={(e) => setFieldValue(field().id, e.currentTarget.value)}
												/>
											</Show>
										</Show>

										<Show when={field().kind === 'number' || field().kind === 'integer'}>
											<input
												type="number"
												data-question-number={field().id}
												step={field().kind === 'integer' ? '1' : 'any'}
												min={field().min}
												max={field().max}
												class="approval-text-input"
												placeholder={field().required ? 'Enter a number…' : 'Optional…'}
												aria-label={heading()}
												aria-invalid={invalidId() === field().id ? 'true' : undefined}
												aria-required={field().required ? 'true' : undefined}
												disabled={fieldDisabled()}
												value={values()[field().id] !== undefined ? String(values()[field().id]) : ''}
												onInput={(e) => setFieldValue(field().id, e.currentTarget.value)}
											/>
										</Show>
									</fieldset>
								);
							}}
						</For>
					</div>
				</Show>

			</div>
			<footer class="approval-question-footer">
				<Show when={error() || chat.approvalErrors()[props.request().key]}>
					{msg => <div class="approval-form-error" role="alert">{msg()}</div>}
				</Show>
				<div class="approval-actions approval-question-actions">
					<button type="button" class="secondary" disabled={disabled()} onClick={dismiss}>
						{props.form().dismissLabel || 'Dismiss'}
					</button>
					<button type="submit" class="primary" disabled={disabled()}
						aria-keyshortcuts="Control+Enter Meta+Enter"
						title={props.form().url ? 'Open the link in your browser' : 'Submit answer (Ctrl/⌘ + Enter)'}
					>
						<Show when={disabled()} fallback={<ArrowUpIcon />}>
							<ProgressIcon class="icon home-spin" />
						</Show>
						{disabled() ? 'Sending…' : (props.form().submitLabel || 'Submit')}
					</button>
				</div>
			</footer>
		</form>
	);
}

export function Approvals(): JSX.Element {
	const chat = useChat();

	return (
		<section id="approvals" aria-label={`${chat.boot.agent} requests`}>
			<For each={chat.store.approvals} keyed={item => item.key}>
				{(request) => (
					<Show
						when={Boolean(request().form)}
						fallback={
							<section class={['approval', { 'approval-question-choice': request().kind === 'question' }]}>
								<div class="approval-header">
									<Show when={request().kind === 'question'} fallback={<AlertIcon />}>
										<QuestionIcon />
									</Show>
									<strong>{request().title}</strong>
								</div>
								<Show when={request().detail}>
									{detail => <pre class="approval-detail">{detail()}</pre>}
								</Show>
								<div class="approval-actions">
									<For each={request().decisions}>
										{(decision, index) => (
											<button
												type="button"
												class={index() === 0 ? 'primary' : 'secondary'}
												disabled={Boolean(chat.disabledApprovals()[request().key])}
												onClick={() => chat.decideApproval(request().key, decision.id)}
											>
												{decision.label}
											</button>
										)}
									</For>
								</div>
							</section>
						}
					>
						<ApprovalFormCard request={request} form={() => request().form!} />
					</Show>
				)}
			</For>
		</section>
	);
}
