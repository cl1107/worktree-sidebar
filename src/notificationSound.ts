import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import * as vscode from 'vscode';

export type NotificationSoundEvent = 'approval' | 'question' | 'completed';

export type NotificationSoundSettings = {
	readonly enabled: boolean;
	readonly approval: boolean;
	readonly question: boolean;
	readonly completed: boolean;
};

export type NotificationSoundCommand = {
	readonly command: string;
	readonly args: readonly string[];
};

export type NotificationSoundNotifier = (event: NotificationSoundEvent) => void;

type SpawnLike = (command: string, args: readonly string[], options: SpawnOptions) => Pick<ChildProcess, 'on' | 'unref'>;

const DARWIN_SOUNDS: Record<NotificationSoundEvent, string> = {
	approval: '/System/Library/Sounds/Ping.aiff',
	question: '/System/Library/Sounds/Pop.aiff',
	completed: '/System/Library/Sounds/Glass.aiff',
};

const WIN32_SOUNDS: Record<NotificationSoundEvent, string> = {
	approval: 'Exclamation',
	question: 'Question',
	completed: 'Asterisk',
};

const LINUX_SOUNDS: Record<NotificationSoundEvent, string> = {
	approval: '/usr/share/sounds/freedesktop/stereo/dialog-warning.oga',
	question: '/usr/share/sounds/freedesktop/stereo/message-new-instant.oga',
	completed: '/usr/share/sounds/freedesktop/stereo/complete.oga',
};

export function readNotificationSoundSettings(
	config: Pick<vscode.WorkspaceConfiguration, 'get'> | undefined = vscode.workspace?.getConfiguration?.('worktreeSidebar'),
): NotificationSoundSettings {
	if (!config) {
		return { enabled: false, approval: false, question: false, completed: false };
	}
	return {
		enabled: config.get<boolean>('notificationSound.enabled', true),
		approval: config.get<boolean>('notificationSound.onApproval', true),
		question: config.get<boolean>('notificationSound.onQuestion', true),
		completed: config.get<boolean>('notificationSound.onComplete', true),
	};
}

export function shouldPlayNotificationSound(
	event: NotificationSoundEvent,
	settings: NotificationSoundSettings,
): boolean {
	if (!settings.enabled) {
		return false;
	}
	switch (event) {
		case 'approval':
			return settings.approval;
		case 'question':
			return settings.question;
		case 'completed':
			return settings.completed;
		default: {
			const _exhaustive: never = event;
			return _exhaustive;
		}
	}
}

export function notificationSoundCommand(
	event: NotificationSoundEvent,
	platform: NodeJS.Platform = process.platform,
): NotificationSoundCommand | undefined {
	switch (platform) {
		case 'darwin':
			return { command: 'afplay', args: [DARWIN_SOUNDS[event]] };
		case 'win32':
			return {
				command: 'powershell',
				args: ['-NoProfile', '-NonInteractive', '-Command', `[System.Media.SystemSounds]::${WIN32_SOUNDS[event]}.Play()`],
			};
		case 'linux':
			return { command: 'paplay', args: [LINUX_SOUNDS[event]] };
		default:
			return undefined;
	}
}

export class NotificationSoundPlayer {
	private readonly lastPlayed = new Map<NotificationSoundEvent, number>();
	private readonly spawnProcess: SpawnLike;
	private readonly platform: NodeJS.Platform;
	private readonly getSettings: () => NotificationSoundSettings;
	private readonly now: () => number;
	private readonly cooldownMs: number;

	constructor(options: {
		spawnProcess?: SpawnLike;
		platform?: NodeJS.Platform;
		getSettings?: () => NotificationSoundSettings;
		now?: () => number;
		cooldownMs?: number;
	} = {}) {
		this.spawnProcess = options.spawnProcess ?? ((command, args, opts) => spawn(command, args, opts));
		this.platform = options.platform ?? process.platform;
		this.getSettings = options.getSettings ?? (() => readNotificationSoundSettings());
		this.now = options.now ?? (() => Date.now());
		this.cooldownMs = options.cooldownMs ?? 250;
	}

	play(event: NotificationSoundEvent): boolean {
		if (!shouldPlayNotificationSound(event, this.getSettings())) {
			return false;
		}
		const timestamp = this.now();
		const previous = this.lastPlayed.get(event);
		if (previous !== undefined && timestamp - previous < this.cooldownMs) {
			return false;
		}
		const target = notificationSoundCommand(event, this.platform);
		if (!target) {
			return false;
		}
		this.lastPlayed.set(event, timestamp);
		try {
			const child = this.spawnProcess(target.command, target.args, { stdio: 'ignore', windowsHide: true });
			child.on('error', () => {});
			child.unref();
			return true;
		} catch {
			return false;
		}
	}
}

const defaultPlayer = new NotificationSoundPlayer();

export function playNotificationSound(event: NotificationSoundEvent): void {
	defaultPlayer.play(event);
}
