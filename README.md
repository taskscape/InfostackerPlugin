# Infostacker Note Publish Plugin Documentation

## Overview

The Infostacker Note Publish plugin enables users to send notes to a server, edit them, and delete them directly within the Obsidian program. Additionally, it allows users to share notes with others via a generated link. The plugin supports attachments, and users with the link can view the note along with its attachments in HTML format. The data is stored on our server for free, including storing files like pdfs, images etc. There is a daily limit of 100 published notes.

## Safe publishing and updates

The plugin saves a random `Idempotency-Key` in its Obsidian data before sending a new note. If publication is interrupted, retry **Publish** with the same title, text and attachments. The plugin reuses the saved key even after a restart. The service returns the original URL when it already accepted that publication. Changing the content of a pending publication can produce HTTP 409. Restore the original content, retry Publish, then use **Update** for changes.

### Using multiple devices

Sync the Markdown file between devices. The plugin appends a private Obsidian comment to the file before sending a new publication. It contains the retry key until the upload succeeds, then the private link ID. Infostacker strips the comment from uploads and updates. Anyone with the raw Markdown can recover the link. Treat backups and copies accordingly. A copy with the marker still points to the same publication.

- On a second device, Infostacker automatically recognizes published notes once their Markdown files sync. It checks the vault in the background at startup and checks files as they arrive, change, move or open. You can use **Copy URL**, **Update** and **Remove** and see the original link in **View published posts** without publishing again.
- First recognition requires a connection to the service. Infostacker verifies the ID with a read-only GET, then saves the existing link and version in local plugin data. It never sends your local draft or attachments during recognition. If verification fails while offline, Infostacker retries when you reconnect or reopen the note. Pending or malformed markers cannot register a publication.
- For older publications, open the upgraded plugin on a device that has the original publication records. Once the vault is ready, Infostacker checks those Markdown files in the background. It verifies missing markers against the service with GET and adds the private ID to each matching note. Sync the updated files before publishing on another device. No per-note command is required.
- Migration leaves existing markers, pending publications, missing files and removed links alone. It never uploads note content or changes a saved ETag. If a link cannot be verified or a file cannot be updated, the next startup checks it again. Infostacker cannot recover a private ID if all devices have lost both the original publication record and the marker.
- After removal and republication elsewhere, Infostacker switches to the new marker only when the service confirms the old link was removed. **Sync Infostacker link with note** remains available for manual recovery.
- If two devices first publish before either has a marker, the service blocks the second request when the vault-relative path and initial text match. Sync the winning device's Markdown to recover its link automatically. A matching fingerprint alone never grants access to the link. Independent notes with the same path and text can also be blocked. Give a genuinely separate note its own path.
- Wait for the marker to sync before changing the path or text on another device. Divergent copies without a common marker cannot be reliably identified. Resolve conflicting markers using the original file.
- **Remove** clears the marker on that device after the service confirms removal. Sync the file before publishing again. A new publication gets a fresh link.

Deploy the updated service first. The plugin requires `POST /sharing/publish` with `Idempotency-Key` and `Infostacker-Note-Fingerprint`. The latter is a SHA-256 digest of the normalized vault-relative path and note text. The vault folder path is never sent. Older services cannot accept the new route. For a busy service (HTTP 503) with a `Retry-After` delay of up to three seconds, the plugin repeats the same keyed request once.

The plugin stores the service's quoted `ETag` and sends it in `If-Match` on updates. Existing links without a stored version fetch one on their first update. If the published copy changed, review it before choosing whether to replace it. A failed clipboard copy does not undo a successful publication.

## Testing

Run `pnpm run build` and `pnpm test`. For the integration tests, set `INFOSTACKER_TEST_URL` to a disposable local Infostacker service such as `http://127.0.0.1:5213`. The tests simulate migration of an older link, competing devices and a dropped response using synthetic notes.

## Installation

### Prerequisites

- [Obsidian](https://obsidian.md/) installed on your system.
- Access to your Obsidian vault.

## Manual Installation

1. **Download the Latest Release**:
   - Go to the [Releases](https://github.com/taskscape/InfostackerPlugin) page and download the latest version of the plugin.

2. **Unpack the Plugin**:
   - Navigate to your Obsidian vault directory.
   - Open the `.obsidian/plugins` folder.
   - Create a new folder named `infostacker`.
   - Unpack the release files into the `infostacker` folder.

3. **Enable the Plugin**:
   - Open Obsidian and go to `Settings` > `Community plugins`.
   - Click `Reload plugins` to refresh the plugin list.
   - Find `Infostacker Note Publish` in the list and toggle it on.

## Publishing to the Obsidian Community Plugin Directory

The following process publishes Infostacker Note Publish to the [Obsidian Community plugin directory](https://community.obsidian.md/plugins). It is required only for the initial submission; after the plugin is accepted, Obsidian installs later updates directly from matching GitHub releases.

### Before submitting

- Host the source code in the public [taskscape/InfostackerPlugin](https://github.com/taskscape/InfostackerPlugin) GitHub repository. The repository root must include this `README.md`, `LICENSE`, and `manifest.json`.
- Review `manifest.json`. Its `id` must be unique, use only lowercase letters and hyphens, and must not contain `obsidian`; the `version` must use the `x.y.z` semantic-version format. Keep `minAppVersion` accurate and leave `isDesktopOnly` as `false` only while the plugin remains mobile-compatible.
- Build and test the release with `pnpm run build`. This generates the distributable `main.js` file.
- Ensure the release version is consistent. After updating the version in `package.json`, run `pnpm run version` to copy it to `manifest.json` and add the corresponding minimum-app-version entry to `versions.json`. Commit these files before submission.

### Create a GitHub release

1. Create and push a Git tag that exactly matches the `version` in `manifest.json`, for example `1.1.3`.
2. Create a GitHub release from that tag and add release notes.
3. Attach these generated release assets as binary files:
   - `main.js`
   - `manifest.json`
   - `styles.css` (included by this plugin)

Obsidian reads the committed `manifest.json` from the default branch to determine the current version, then downloads the assets from the GitHub release with the matching tag. A release is therefore required even when the repository already contains the built files.

### Submit the initial release

1. Sign in at [community.obsidian.md](https://community.obsidian.md) with an Obsidian account and link the GitHub account that owns the repository.
2. Select **Plugins** in the sidebar, then **New plugin**.
3. Enter `https://github.com/taskscape/InfostackerPlugin` as the repository URL.
4. Review and accept the [Obsidian Developer policies](https://docs.obsidian.md/Developer%20policies), confirm ongoing maintenance, and select **Submit**.
5. Address any automated review feedback by committing the required changes and publishing a new, incremented GitHub release. The plugin becomes installable from Obsidian only after the review passes.

For future releases, increment the version, update `versions.json` when `minAppVersion` changes, build, and publish a GitHub release with the matching tag and assets. A new directory submission is not needed. See Obsidian’s [official submission guide](https://docs.obsidian.md/Plugins/Releasing/Submit%20your%20plugin) and [manifest reference](https://docs.obsidian.md/Reference/Manifest) for the current requirements.

## Usage

### Publishing a Note

1. Write or open the note you want to publish.
2. Use the plugin interface to send the note to the server.
![Menu interface: ](media/file-menu-publish.jpg)
3. Once published, a link will be generated for sharing.

### Editing a Note

1. Open the published note in Obsidian.
2. Make the necessary edits.
3. Use the plugin interface to update the note on the server.
![Menu interface: ](media/file-menu-update.jpg)

### Deleting a Note

1. Open the published note in Obsidian.
2. Use the plugin interface to delete the note from the server.
![Menu interface: ](media/file-menu-remove.jpg)

### Sharing a Note

1. Copy the generated link from the plugin interface.
![Menu interface: ](media/file-menu-copy-url.jpg)
2. Share the link with others.
3. Recipients can view the note and its attachments in HTML format using the provided link.

## Configuration

- `baseUrl`: Specify the URL of the server where requests will be sent. Ensure this is correctly configured for the plugin to function properly.

## Troubleshooting

If you encounter any issues during installation or usage, refer to the plugin's documentation or reach out to the plugin developer for assistance.

# Data Privacy Policy
 
## Introduction
 
This Data Privacy Policy outlines how we collect, use, disclose, and protect your personal information when you use Infostacker plugin to upload and host textual notes and optional attachments. By using our services, you agree to the terms outlined in this policy.
 
## Information We Collect
 
We collect the following types of information when you use our website:
 
#### Personal Information:
We collect no personal information like your name or your e-mail address,
 
#### Uploaded Content:
Textual notes and any attachments that you upload to our platform.
 
#### Usage Data:
Information about how you interact with our website, including your IP address, browser type, and access times.
 
## How We Use Your Information
 
We use the information we collect for the following purposes: statistical information, abuse tracking
 
#### To Provide Our Services:
To host your textual notes and attachments and generate a secret private URL for you to share.
 
#### To Improve Our Services:
To analyze usage trends and improve the functionality and user experience of our website.
 
#### To Communicate With You:
To respond to your inquiries and provide customer support.
 
## Disclosure of Your Information
 
We do not sell, trade, or otherwise transfer your personal information to outside parties, except under the following circumstances:
 
#### Legal Requirements:
If required by law or in response to valid requests by public authorities (e.g., a court or government agency).
 
#### Business Transfers:
In connection with a merger, sale of assets, or other business transfer, provided that the receiving party agrees to honor this Privacy Policy.
 
## Data Security
 
We implement a variety of security measures to ensure the safety of your personal information and uploaded content, including:
 
#### Encryption:
Encrypting data during transfer and storage to protect it from unauthorized access.
 
#### Access Controls: 
Limiting access to your personal information and uploaded content to authorized personnel only.
 
## Retention of Information

We retain your uploaded content for as long as necessary to provide our services or as required by law. If you delete your notes or attachments, we will remove them from our servers.
 
## Your Rights
 
You have the following rights regarding your personal information:
 
#### Access and Update:
You can access and update your personal information by contacting us.
 
#### Deletion:
You can request the deletion of your personal information and uploaded content by contacting us.
 
## Cookies and Tracking Technologies
 
We use cookies and similar tracking technologies to enhance your experience on our website. You can manage your cookie preferences through your browser settings.
 
## Changes to This Privacy Policy
 
We may update this Privacy Policy from time to time. We will notify you of any changes by posting the new Privacy Policy on our website. Your continued use of our services after any changes take effect will constitute your acceptance of the revised policy.
 
## Contact Us
 
If you have any questions about this Privacy Policy, please contact us at:
 
Email: office@taskscape.com
Address: 71-75 Shelton Street, Covent Garden, London WC2H 9JQ
 
By using our website and services, you acknowledge that you have read and understand this Privacy Policy and agree to its terms.

---

This documentation provides a comprehensive guide to installing, configuring, and using the Infostacker Note Publish plugin. If you have any further questions or require additional support, feel free to consult the plugin documentation or contact the plugin developer.
