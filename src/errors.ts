export class FileSizeLimitError extends Error {
    constructor(message = "File size exceeds the specified limit") {
        super(message);
        this.name = "FileSizeLimitError";
    }
}

// Keep private URLs, request bodies and idempotency keys out of user-facing errors.
export class PublishingError extends Error {
	constructor(readonly status: number, readonly retryAfter?: string) {
		super(`Infostacker request failed (HTTP ${status})`);
	}
}

export class AttachmentError extends Error {}
export class PublishingBusyError extends Error {}
export class MissingVersionError extends Error {}
export class PublicationMarkerError extends Error {}
export class PublicationConflictError extends Error {}
export class PublicationRemovedError extends PublishingError {
	constructor() { super(404); }
}
