# Link Groups

Organize links into custom groups and open them all at once with keyboard shortcuts.

## Features

- **Create Link Groups**: Organize your frequently used links into named groups
- **Bulk Import**: Paste multiple URLs at once to quickly populate a group
- **Browser Selection**: Choose which browser to open links in (Chrome, Safari, Firefox, Arc, Ardia, Edge, Brave, Vivaldi, or system default)
- **Keyboard Shortcuts**: Create Raycast Quicklinks to open all links in a group with a single shortcut
- **Deeplink Support**: Generate deeplinks to trigger groups from other apps or scripts
- **Import & Export**: Back up and restore groups as JSON (merge or replace), or export a file the Pins extension can import

## Usage

### Managing Groups

1. Open Raycast and search for "Link Groups"
2. Create a new group with `⌘ N`
3. Add links to your group manually or use bulk import
4. Open all links with the **Open All Links** action on a group (`⌘ K`), or `⌘ ⇧ O` inside a group

### Creating Keyboard Shortcuts

1. Select a group, open the action panel (`⌘ K`) and choose **Create Hotkey Quicklink**
2. Confirm the Quicklink that Raycast pre-fills with the group's deeplink
3. Assign your preferred keyboard shortcut to the Quicklink in Raycast settings

### Bulk Import

1. Open a group and press `⌘ ⇧ I`
2. Paste multiple URLs (one per line)
3. All valid URLs will be added to the group

## Commands

| Command         | Description                                                          |
| --------------- | -------------------------------------------------------------------- |
| Link Groups     | Main interface for managing groups and links                         |
| Open Link Group | Background command to open all links in a group (used via deeplinks) |

## Automatic Sync Between Macs

Link Groups can share its groups through an existing SSH/Tailscale connection to another Mac. No additional service or listening port is needed. The shared database is stored on the sync Mac at `~/Library/Application Support/Link Groups Sync/database.json`.

Configure each installation by creating `sync-config.json` in the extension's Raycast support directory (`~/Library/Application Support/com.raycast.macos/extensions/link-groups`):

- On the sync Mac, use `{}` to access the shared database directly.
- On another Mac, use `{"sshHost":"user@your-mac.your-tailnet.ts.net","tailscalePath":"/usr/local/bin/tailscale"}` with your own SSH destination and absolute Tailscale executable path. SSH must already work without an interactive password prompt for the same user running Raycast.

Edits are saved on this Mac first. Existing Quicklinks open the saved links in order, including edits made while the sync Mac is unreachable. Use **Edit Link** to change a URL in its current position. A Quicklink checks sync when it has no local copy of the group. The extension attempts sync after edits and periodically while Link Groups is open. After a connection failure, automatic retries wait 30 seconds. Use **Sync Now** to try again immediately.

The list shows pending edits and the last successful sync. Pending edits survive closing Raycast. Independent changes on different Macs are merged by ID. If two Macs change the same field to different values, **Review Sync Conflicts** shows both versions and lets you choose. When a deletion wins over a concurrent edit, **Show Sync Recovery Backup** opens a copy with the edited data. **Import Data → Replace Current Data** checks the confirmed shared revision before replacing a configured sync database.

Initial setup preserves IDs and merges both installations. If both already contain the same item with different fields, the shared fields take precedence. Once a Mac has joined, its pending edits are tied to that shared database. If the database is replaced or restored to an earlier revision, the extension holds pending edits locally for recovery. Use the same sync configuration on upgrade. Existing local data and pending edits migrate on first use of the updated extension.

Without a sync configuration file, the extension continues using local storage. Raycast Cloud Sync can sync Quicklinks separately. SSH access is sufficient for other Macs to use the shared database while Raycast is closed on the sync Mac.

Shared writes are revision-checked and recorded with a receipt so retries can recover from a lost response. The previous shared database is kept in `database-backup.json`. Each installation's `sync-status.json` records the last successful sync, revision, counts, and database hash for verifying both Macs.

Each installation saves every successfully received revision as a private JSON file in its support directory's `backups` folder. The sync Mac also archives the previous shared revision before changing the database. These files can be restored through **Import Data → Link Groups Backup**; use merge to recover missing items or replace to restore the whole snapshot. Snapshots are retained without automatic deletion. This protects versions observed by the other Mac if the sync Mac's disk fails; changes never received by another Mac still depend on a separate machine backup.

With sync configured, `node scripts/link-groups.mjs` manages groups from the terminal: run it with `help` to list its commands, and add `--dry-run` to preview a change. It reads and writes the shared database through the same revision-checked sync requests, so each Mac picks up the change at its next sync. It cannot reach groups kept only in Raycast's local storage.

Run `npm test` for the sync server and storage integration checks.
