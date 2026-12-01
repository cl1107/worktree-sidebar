export interface Change {
	path: string;
	previous?: string;
	index: string;
	working: string;
	submodule?: boolean;
	unmerged?: boolean;
}

export interface WorktreeStatus {
	head?: string;
	upstream?: string;
	ahead?: number;
	behind?: number;
	changes: Change[];
}

export function parseStatus(output: string): WorktreeStatus {
	const status: WorktreeStatus = { changes: [] };
	const records = output.split('\0');
	for (let i = 0; i < records.length; i++) {
		const record = records[i];
		if (record.startsWith('# branch.oid ')) {
			const head = record.slice(13);
			if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head)) {
				status.head = head;
			}
		} else if (record.startsWith('# branch.upstream ')) {
			status.upstream = record.slice(18);
		} else if (record.startsWith('# branch.ab ')) {
			const counts = /^# branch\.ab \+(\d+) -(\d+)$/.exec(record);
			if (counts) {
				status.ahead = Number(counts[1]);
				status.behind = Number(counts[2]);
			}
		} else if (record.startsWith('? ')) {
			status.changes.push({ path: record.slice(2), index: '.', working: '?' });
		} else if (/^[12u] /.test(record)) {
			const prefix = record[0] === '1' ? 8 : record[0] === '2' ? 9 : 10;
			const match = new RegExp(`^(?:[^ ]+ ){${prefix}}([\\s\\S]+)$`).exec(record);
			if (!match) {
				throw new Error('Git returned an invalid change record.');
			}
			status.changes.push({
				path: match[1], previous: record[0] === '2' ? records[++i] : undefined,
				index: record[2], working: record[3],
				...(record[5] === 'S' ? { submodule: true } : {}),
				...(record[0] === 'u' ? { unmerged: true } : {}),
			});
		}
	}
	return status;
}
