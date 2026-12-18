import type { TFile } from 'obsidian';
import { PublicationMarkerError } from './errors';

// The marker travels with the Markdown, even when .obsidian is device-local.
// A pending marker is a private retry key. A published marker is a private link ID.
const marker = /(?:\r?\n\r?\n|^)%% infostacker:(?:pending ([0-9a-f]{32})|published ([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})) %%[ \t]*(?=\r?$)/im;
const reserved = /%%\s*infostacker:/i;

export function readPublication(text: string) {
	const match = marker.exec(text);
	const body = match ? text.slice(0, match.index) + text.slice(match.index + match[0].length) : text;
	// Never publish a malformed marker or choose between conflicting sync copies.
	if (reserved.test(body)) throw new PublicationMarkerError();
	return { body, key: match?.[1], id: match?.[2] };
}

export async function writePublication(file: TFile, expected: string | undefined, value?: string, original?: string,
	canWrite?: () => boolean) {
	let changed = false;
	await file.vault.process(file, text => {
		if (canWrite && !canWrite()) throw new PublicationMarkerError();
		const { body, key, id } = readPublication(text);
		const current = key ?? id;
		changed = current !== value;
		if (!changed) return text;
		if (current !== expected || (original !== undefined && body !== original)) {
			throw new PublicationMarkerError();
		}
		if (!value) return body;
		const newline = body.includes('\r\n') ? '\r\n' : '\n';
		const kind = value.includes('-') ? 'published' : 'pending';
		const result = body + newline + newline + `%% infostacker:${kind} ${value} %%`;
		readPublication(result); // Reject invalid legacy values before modifying a note.
		return result;
	});
	return changed;
}

// Two devices can both start before either marker syncs. Never send the path
// itself or use this guessable fingerprint as a credential to retrieve a link.
export async function noteFingerprint(path: string, body: string) {
	const normalized = [path.normalize('NFC'), body.replace(/\r\n?/g, '\n').normalize('NFC')];
	const bytes = new TextEncoder().encode(JSON.stringify(normalized));
	const digest = await crypto.subtle.digest('SHA-256', bytes);
	return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}
