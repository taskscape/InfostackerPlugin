function flatten(obj: Record<string, any>) {
	const result: { [key: string]: string } = {};

	for (const key of Object.keys(obj)) {
		const value = obj[key];

		if (typeof value === 'string') {
			result[key] = value;
		} else {
			const inner = flatten(value);
			for (const innerKey of Object.keys(inner)) {
				result[`${key}.${innerKey}`] = inner[innerKey];
			}
		}
	}

	return result;
};

const strings = flatten({
	serviceName: 'Infostacker note manager',
	migration: {
		completed: 'Infostacker added {count} private publication markers. Sync the updated Markdown files to your other devices.',
		single: 'Infostacker added a private publication marker. Sync the updated Markdown file to your other devices.',
		retry: 'Infostacker could not verify or mark some notes. It will try again at the next startup.',
	},
	errors: {
		attachment: 'An attachment could not be read. Check the linked files and try again.',
		tooLarge: 'The upload exceeds the size limit. Reduce the attachment size and try again.',
		alreadyPublished: 'A matching note is already published. Sync the Markdown file from the publishing device to recover the link automatically.',
		discovery: 'Infostacker could not verify some links. It will retry when you reconnect or reopen the notes.',
		marker: 'The Infostacker marker changed or conflicts with another copy. Check the note and sync the correct version before retrying.',
		removed: 'This publication was removed. Sync the latest note before publishing again.',
		differentUpload: 'An earlier publish may have succeeded. Restore the original note and attachments and retry Publish to recover its link.',
		missingVersion: 'Infostacker did not supply a usable note version. Check the server configuration before retrying.',
		busy: 'Infostacker is busy. Try again shortly.',
		rename: 'Could not save the new note path. Check your published links before publishing again.',
		clipboard: 'Could not copy the link to the clipboard.',
	},
	review: {
		title: 'The published note changed',
		description: 'Review the published version before replacing it with your local note. If your last update already succeeded, choose Cancel.',
		view: 'View published note',
		cancel: 'Cancel',
		replace: 'Replace published version',
	},
	actions: {
		create: {
			name: 'Publish to Infostacker',
			success: 'Infostacker URL copied. Use Update to publish any further changes.',
			clipboardFailure: 'Note published. Use Copy URL to copy the link again.',
			failure: 'Could not confirm publication. Retry Publish with the same note and attachments.',
		},
		syncLink: {
			name: 'Sync Infostacker link with note',
			success: 'Infostacker link synced. Sync this Markdown file to your other devices.',
			failure: 'Could not sync an existing link. Check the original publishing device.',
		},
		update: {
			name: 'Update in Infostacker',
			success: 'Updated note in Infostacker. It may take a little while before update becomes visible.',
			failure: 'Failed to update note in Infostacker',
		},
		copyUrl: {
			name: 'Copy Infostacker\'s note URL',
			success: 'Infostacker\'s note URL copied to clipboard',
			failure: 'Note not yet published'
		},
		remove: {
			name: 'Remove from Infostacker',
			success: 'Note removed from Infostacker',
			failure: 'Failed to remove note from Infostacker'
		},
		listPosts: {
			name: 'View published posts',
			title: 'Published posts',
			showFile: 'View file',
			showPost: 'View post',
		}
	},
	modals: {
		showUrl: {
			title: 'Note published at:',
			copy: 'Copy URL',
		}
	}
});

export function getText(path: string, ...args: string[]) {
	const value = strings[path];
	if (value !== undefined) {
		if (args.length) {
			return `${value}: ${args.join(', ')}`;
		}

		return value;
	}

	return path;
}
