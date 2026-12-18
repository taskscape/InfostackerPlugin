import { requestUrl, type RequestUrlResponse } from 'obsidian';
import formDataToBuffer from './helpers';
import { FileSizeLimitError, MissingVersionError, PublicationConflictError, PublicationRemovedError, PublishingError } from './errors';

const endpoint = 'https://shr.infostacker.com/sharing';

export function postUrl(id: string) {
	return `${endpoint}/${id}`;
}

// getRandomValues is available in both mobile and desktop webviews.
export function newPublishKey(): string {
	return Array.from(crypto.getRandomValues(new Uint8Array(16)),
		byte => byte.toString(16).padStart(2, '0')).join('');
}

function header(response: RequestUrlResponse, name: string) {
	const entry = Object.entries(response.headers).find(([key]) => key.toLowerCase() === name);
	return entry?.[1]?.trim();
}

function version(response: RequestUrlResponse) {
	const etag = header(response, 'etag');
	return etag && /^"[^"\r\n]+"$/.test(etag) ? etag : undefined;
}

async function request(method: string, url: string, headers: Record<string, string>, form?: FormData) {
	const boundary = 'formdata-' + newPublishKey();
	const options = {
		method, url, headers, throw: false,
		...(form && {
			contentType: `multipart/form-data; boundary=${boundary}`,
			body: await formDataToBuffer(form, boundary),
		}),
	};
	let response = await requestUrl(options);
	// A second device can exhaust the server's short lock wait. Replay only
	// a keyed POST, once, with the original multipart bytes and server delay.
	if (method === 'POST' && headers['Idempotency-Key'] && response.status === 503) {
		const seconds = header(response, 'retry-after');
		if (seconds && /^[0-3]$/.test(seconds)) {
			await new Promise(resolve => setTimeout(resolve, Number(seconds) * 1000));
			response = await requestUrl(options);
		}
	}

	if (response.status === 413) throw new FileSizeLimitError();
	// Only the service's explicit missing-note problem can confirm removal.
	if (response.status === 404 &&
		header(response, 'content-type')?.includes('application/problem+json') &&
		response.json?.code === 'note_not_found') {
		if (method === 'DELETE') return response;
		throw new PublicationRemovedError();
	}
	if (response.status === 409 && header(response, 'content-type')?.includes('application/problem+json') &&
		response.json?.code === 'note_already_published') {
		throw new PublicationConflictError();
	}
	if (response.status < 200 || response.status >= 300) {
		throw new PublishingError(response.status, header(response, 'retry-after'));
	}
	return response;
}

export function isPublicationId(id: unknown): id is string {
	return typeof id === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id);
}

export async function publish(form: FormData, key: string, fingerprint: string) {
	const response = await request('POST', `${endpoint}/publish`, {
		'Idempotency-Key': key,
		'Infostacker-Note-Fingerprint': fingerprint,
	}, form);
	const id = response.json?.id;
	if (!isPublicationId(id)) {
		throw new Error('Invalid upload response');
	}
	return { id, etag: version(response) };
}

export async function currentVersion(id: string) {
	const response = await request('GET', postUrl(id), { 'Cache-Control': 'no-cache' });
	const tag = version(response);
	if (!tag) throw new MissingVersionError();
	return tag;
}

export async function update(id: string, form: FormData, etag: string) {
	const response = await request('PUT', postUrl(id), { 'If-Match': etag }, form);
	const next = version(response);
	if (!next) throw new MissingVersionError();
	return next;
}

export async function remove(id: string) {
	await request('DELETE', postUrl(id), {});
}
