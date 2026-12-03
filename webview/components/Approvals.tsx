import { For, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { AlertIcon } from '../icons';
import { useChat } from '../store/chatStore';

export function Approvals(): JSX.Element {
	const chat = useChat();

	return (
		<section id="approvals" aria-label={`${chat.boot.agent} requests`}>
			<For each={chat.store.approvals} keyed={item => item.key}>
				{(request) => (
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
				)}
			</For>
		</section>
	);
}
