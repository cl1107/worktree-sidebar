import { createSignal, For, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { AlertIcon } from '../icons';
import { useChat } from '../store/chatStore';
import type { ApprovalForm, ApprovalFormField, ApprovalFormFieldAnswer, ApprovalFormSubmission, ApprovalRequest } from '../types';

function initialFieldValues(form: ApprovalForm): Record<string, string | number | boolean | string[] | undefined> {
	const values: Record<string, string | number | boolean | string[] | undefined> = {};
	for (const field of form.fields) {
		if (field.defaultValue !== undefined) {
			values[field.id] = Array.isArray(field.defaultValue) ? [...field.defaultValue] : field.defaultValue;
		} else if (field.kind === 'multi-select') {
			values[field.id] = [];
		}
	}
	return values;
}

function ApprovalFormCard(props: { request: () => ApprovalRequest; form: () => ApprovalForm }): JSX.Element {
	const chat = useChat();
	const [values, setValues] = createSignal<Record<string, string | number | boolean | string[] | undefined>>(
		initialFieldValues(props.form()),
	);
	const [customTexts, setCustomTexts] = createSignal<Record<string, string>>({});
	const [customActive, setCustomActive] = createSignal<Record<string, boolean>>({});
	const [customReply, setCustomReply] = createSignal('');
	const [error, setError] = createSignal('');

	const disabled = () => Boolean(chat.disabledApprovals()[props.request().key]);

	function setFieldValue(id: string, value: string | number | boolean | string[] | undefined): void {
		setError('');
		setValues(prev => ({ ...prev, [id]: value }));
	}

	function selectSingleOption(field: ApprovalFormField, optionValue: string): void {
		setError('');
		const current = values()[field.id];
		const next = !field.required && !customActive()[field.id] && current === optionValue ? undefined : optionValue;
		setValues(prev => ({ ...prev, [field.id]: next }));
		setCustomActive(prev => ({ ...prev, [field.id]: false }));
	}

	function toggleMultiOption(field: ApprovalFormField, optionValue: string): void {
		setError('');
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
		setError('');
		const current = values()[field.id];
		const next = !field.required && !customActive()[field.id] && current === value ? undefined : value;
		setValues(prev => ({ ...prev, [field.id]: next }));
		setCustomActive(prev => ({ ...prev, [field.id]: false }));
	}

	function onCustomInput(field: ApprovalFormField, text: string): void {
		setError('');
		setCustomTexts(prev => ({ ...prev, [field.id]: text }));
		if (field.kind === 'single-select' || field.kind === 'boolean') {
			const hasText = text.trim().length > 0;
			setCustomActive(prev => ({ ...prev, [field.id]: hasText }));
			if (hasText) {
				setValues(prev => ({ ...prev, [field.id]: undefined }));
			}
		}
	}

	function submitForm(event?: Event): void {
		event?.preventDefault();
		if (disabled()) return;
		const form = props.form();
		const currentValues = values();
		const currentCustom = customTexts();
		const currentCustomActive = customActive();
		const answers: Record<string, ApprovalFormFieldAnswer> = {};

		for (const field of form.fields) {
			const label = field.title || field.description || field.id;
			const rawVal = currentValues[field.id];
			const custom = (currentCustom[field.id] ?? '').trim();

			switch (field.kind) {
				case 'text': {
					const text = typeof rawVal === 'string' ? rawVal : '';
					if (!text.trim()) {
						if (field.required) {
							setError(`Please fill in "${label}".`);
							return;
						}
						answers[field.id] = { skipped: true };
						break;
					}
					if (field.min !== undefined && text.length < field.min) {
						setError(`"${label}" must be at least ${field.min} characters.`);
						return;
					}
					if (field.max !== undefined && text.length > field.max) {
						setError(`"${label}" must be at most ${field.max} characters.`);
						return;
					}
					answers[field.id] = { value: text };
					break;
				}
				case 'number':
				case 'integer': {
					const rawStr = typeof rawVal === 'number' ? String(rawVal) : (typeof rawVal === 'string' ? rawVal.trim() : '');
					if (!rawStr) {
						if (field.required) {
							setError(`Please enter a number for "${label}".`);
							return;
						}
						answers[field.id] = { skipped: true };
						break;
					}
					const parsed = Number(rawStr);
					if (!Number.isFinite(parsed)) {
						setError(`"${label}" must be a valid number.`);
						return;
					}
					if (field.kind === 'integer' && !Number.isInteger(parsed)) {
						setError(`"${label}" must be a whole number.`);
						return;
					}
					if (field.min !== undefined && parsed < field.min) {
						setError(`"${label}" must be at least ${field.min}.`);
						return;
					}
					if (field.max !== undefined && parsed > field.max) {
						setError(`"${label}" must be at most ${field.max}.`);
						return;
					}
					answers[field.id] = { value: parsed };
					break;
				}
				case 'boolean': {
					if (currentCustomActive[field.id] && custom) {
						answers[field.id] = { custom };
					} else if (typeof rawVal === 'boolean') {
						answers[field.id] = { value: rawVal };
					} else if (custom) {
						answers[field.id] = { custom };
					} else if (field.required) {
						setError(`Please choose an answer for "${label}".`);
						return;
					} else {
						answers[field.id] = { skipped: true };
					}
					break;
				}
				case 'single-select': {
					const selected = typeof rawVal === 'string' ? rawVal : '';
					if (currentCustomActive[field.id] && custom) {
						answers[field.id] = { custom };
					} else if (selected) {
						answers[field.id] = { value: selected };
					} else if (custom) {
						answers[field.id] = { custom };
					} else if (field.required) {
						setError(`Please select or enter an answer for "${label}".`);
						return;
					} else {
						answers[field.id] = { skipped: true };
					}
					break;
				}
				case 'multi-select': {
					const selected = Array.isArray(rawVal) ? rawVal : [];
					const count = selected.length + (custom ? 1 : 0);
					if (count === 0) {
						if (field.required) {
							setError(`Please select or enter at least one answer for "${label}".`);
							return;
						}
						answers[field.id] = { skipped: true };
						break;
					}
					if (field.min !== undefined && count < field.min) {
						setError(`Select at least ${field.min} option(s) for "${label}".`);
						return;
					}
					if (field.max !== undefined && count > field.max) {
						setError(`Select at most ${field.max} option(s) for "${label}".`);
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
			...(customReply().trim() ? { customReply: customReply().trim() } : {}),
		};
		chat.submitApprovalForm(props.request().key, submission);
	}

	function dismiss(): void {
		if (disabled()) return;
		chat.submitApprovalForm(props.request().key, { action: 'decline' });
	}

	function onTextareaKeyDown(event: KeyboardEvent): void {
		if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
			event.preventDefault();
			submitForm();
		}
	}

	return (
		<form class="approval approval-form" onSubmit={submitForm}>
			<div class="approval-header">
				<AlertIcon />
				<strong>{props.request().title}</strong>
			</div>

			<Show when={props.form().message}>
				{message => <p class="approval-form-message">{message()}</p>}
			</Show>

			<Show when={props.form().url}>
				{url => (
					<div class="approval-form-url">
						<button
							type="button"
							class="approval-link-btn"
							onClick={() => chat.postMessage({ type: 'openLink', href: url() })}
						>
							{url()}
						</button>
					</div>
				)}
			</Show>

			<Show when={props.form().fields.length > 0}>
				<div class="approval-form-fields">
					<For each={props.form().fields}>
						{(field) => {
							const heading = field.title || field.description || field.id;
							const showSubDescription = Boolean(field.title && field.description && field.title !== field.description);
							const fieldDisabled = () => disabled();

							return (
								<div class="approval-field">
									<div class="approval-field-label">
										<span>{heading}</span>
										<Show when={field.required}>
											<span class="approval-required" aria-hidden="true">*</span>
										</Show>
									</div>
									<Show when={showSubDescription}>
										<div class="approval-field-desc">{field.description}</div>
									</Show>

									<Show when={field.kind === 'single-select'}>
										<div class="approval-options" role="radiogroup" aria-label={heading}>
											<For each={field.options ?? []}>
												{(option) => {
													const selected = () => !customActive()[field.id] && values()[field.id] === option.value;
													return (
														<button
															type="button"
															role="radio"
															aria-checked={selected() ? 'true' : 'false'}
															class="approval-option"
															data-selected={String(selected())}
															disabled={fieldDisabled()}
															onClick={() => selectSingleOption(field, option.value)}
														>
															<span class="approval-option-indicator radio" aria-hidden="true" />
															<span class="approval-option-body">
																<span class="approval-option-title">
																	<span>{option.label}</span>
																	<Show when={option.recommended}>
																		<span class="approval-badge">Recommended</span>
																	</Show>
																</span>
																<Show when={option.description}>
																	<span class="approval-option-desc">{option.description}</span>
																</Show>
															</span>
														</button>
													);
												}}
											</For>
											<Show when={field.allowCustom !== false}>
												<div
													class="approval-option approval-option-custom"
													data-selected={String(Boolean(customActive()[field.id] && (customTexts()[field.id] ?? '').trim()))}
												>
													<span class="approval-option-indicator radio" aria-hidden="true" />
													<input
														type="text"
														class="approval-inline-input"
														placeholder="Or type a custom answer…"
														aria-label={`Custom answer for ${heading}`}
														disabled={fieldDisabled()}
														value={customTexts()[field.id] ?? ''}
														onInput={(e) => onCustomInput(field, e.currentTarget.value)}
													/>
												</div>
											</Show>
										</div>
									</Show>

									<Show when={field.kind === 'multi-select'}>
										<div class="approval-options" role="group" aria-label={heading}>
											<For each={field.options ?? []}>
												{(option) => {
													const selected = () => {
														const list = values()[field.id];
														return Array.isArray(list) && list.includes(option.value);
													};
													return (
														<button
															type="button"
															role="checkbox"
															aria-checked={selected() ? 'true' : 'false'}
															class="approval-option"
															data-selected={String(selected())}
															disabled={fieldDisabled()}
															onClick={() => toggleMultiOption(field, option.value)}
														>
															<span class="approval-option-indicator checkbox" aria-hidden="true" />
															<span class="approval-option-body">
																<span class="approval-option-title">
																	<span>{option.label}</span>
																	<Show when={option.recommended}>
																		<span class="approval-badge">Recommended</span>
																	</Show>
																</span>
																<Show when={option.description}>
																	<span class="approval-option-desc">{option.description}</span>
																</Show>
															</span>
														</button>
													);
												}}
											</For>
											<Show when={field.allowCustom !== false}>
												<input
													type="text"
													class="approval-text-input"
													placeholder="Add custom answer (optional)…"
													aria-label={`Custom answer for ${heading}`}
													disabled={fieldDisabled()}
													value={customTexts()[field.id] ?? ''}
													onInput={(e) => onCustomInput(field, e.currentTarget.value)}
												/>
											</Show>
										</div>
									</Show>

									<Show when={field.kind === 'boolean'}>
										<div class="approval-bool-group">
											<div class="approval-bool-row" role="radiogroup" aria-label={heading}>
												<button
													type="button"
													role="radio"
													aria-checked={!customActive()[field.id] && values()[field.id] === true ? 'true' : 'false'}
													class="approval-bool-btn"
													data-selected={String(!customActive()[field.id] && values()[field.id] === true)}
													disabled={fieldDisabled()}
													onClick={() => setBoolOption(field, true)}
												>
													Yes
												</button>
												<button
													type="button"
													role="radio"
													aria-checked={!customActive()[field.id] && values()[field.id] === false ? 'true' : 'false'}
													class="approval-bool-btn"
													data-selected={String(!customActive()[field.id] && values()[field.id] === false)}
													disabled={fieldDisabled()}
													onClick={() => setBoolOption(field, false)}
												>
													No
												</button>
											</div>
											<Show when={field.allowCustom !== false}>
												<input
													type="text"
													class="approval-text-input"
													placeholder="Or type a custom answer…"
													aria-label={`Custom answer for ${heading}`}
													disabled={fieldDisabled()}
													value={customTexts()[field.id] ?? ''}
													onInput={(e) => onCustomInput(field, e.currentTarget.value)}
												/>
											</Show>
										</div>
									</Show>

									<Show when={field.kind === 'text'}>
										<Show
											when={field.secret}
											fallback={
												<textarea
													class="approval-textarea"
													rows={2}
													placeholder={field.required ? 'Type your answer…' : 'Optional…'}
													aria-label={heading}
													disabled={fieldDisabled()}
													value={typeof values()[field.id] === 'string' ? (values()[field.id] as string) : ''}
													onInput={(e) => setFieldValue(field.id, e.currentTarget.value)}
													onKeyDown={onTextareaKeyDown}
												/>
											}
										>
											<input
												type="password"
												class="approval-text-input"
												placeholder={field.required ? 'Type your answer…' : 'Optional…'}
												aria-label={heading}
												disabled={fieldDisabled()}
												value={typeof values()[field.id] === 'string' ? (values()[field.id] as string) : ''}
												onInput={(e) => setFieldValue(field.id, e.currentTarget.value)}
											/>
										</Show>
									</Show>

									<Show when={field.kind === 'number' || field.kind === 'integer'}>
										<input
											type="number"
											step={field.kind === 'integer' ? '1' : 'any'}
											min={field.min}
											max={field.max}
											class="approval-text-input"
											placeholder={field.required ? 'Enter a number…' : 'Optional…'}
											aria-label={heading}
											disabled={fieldDisabled()}
											value={values()[field.id] !== undefined ? String(values()[field.id]) : ''}
											onInput={(e) => setFieldValue(field.id, e.currentTarget.value)}
										/>
									</Show>
								</div>
							);
						}}
					</For>
				</div>
			</Show>

			<Show when={props.form().fields.length === 0 && !props.form().url}>
				<div class="approval-field">
					<textarea
						class="approval-textarea"
						rows={2}
						placeholder="Type your answer (optional)…"
						aria-label="Custom answer"
						disabled={disabled()}
						value={customReply()}
						onInput={(e) => { setError(''); setCustomReply(e.currentTarget.value); }}
						onKeyDown={onTextareaKeyDown}
					/>
				</div>
			</Show>

			<Show when={error()}>
				{msg => <div class="approval-form-error" role="alert">{msg()}</div>}
			</Show>

			<div class="approval-actions">
				<button type="submit" class="primary" disabled={disabled()}>
					{props.form().submitLabel || 'Submit'}
				</button>
				<button type="button" class="secondary" disabled={disabled()} onClick={dismiss}>
					{props.form().dismissLabel || 'Dismiss'}
				</button>
			</div>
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
							<section class="approval">
								<div class="approval-header">
									<AlertIcon />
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
