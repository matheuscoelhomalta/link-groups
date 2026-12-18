# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

This is a Raycast extension called "Link Groups" that allows users to organize links into custom groups and open them all at once with keyboard shortcuts. It's a macOS-only productivity tool built with the Raycast API.

## Commands

### Development
- `npm run dev` - Start Raycast development mode (runs `ray develop`)
- `npm run lint` - Run ESLint checks (runs `ray lint`)
- `npm run fix-lint` - Auto-fix linting issues (runs `ray lint --fix`)
- `npm run build` - Build the extension (runs `ray build`)
- `npm run publish` - Publish to Raycast Store (runs `npx @raycast/api@latest publish`)
- `node scripts/link-groups.mjs <command>` - Manage groups from the terminal through the shared sync database (`help` lists commands; `--dry-run` previews writes; `apply` runs a JSON batch from stdin as one revision; `--expect-revision` refuses stale writes; errors are JSON with a `code`). Logic lives in `src/lib/cli.ts`; it requires `sync-config.json` because Raycast's LocalStorage is unreachable outside Raycast

### Testing
Run `npm test` for the sync server and storage integration tests, including concurrent writes, backups, recovery, and offline behavior. Verify UI changes manually through Raycast's development mode.

## Architecture

### Command Structure

The extension exposes two Raycast commands defined in package.json:

1. **link-groups** (view mode) - Main UI for managing groups and links
2. **open-link-group** (no-view mode) - Background command that opens all links in a group by ID (used for keyboard shortcuts via deeplinks)

### Data Flow

**Storage Layer** (`src/lib/storage.ts`):
- Data is cached in Raycast's LocalStorage under the key `link-groups-db`; without a sync configuration, this is the primary storage
- Automatic backup to `link-groups-db-backup` before each write for corruption recovery
- `useLinkDB()` hook - For React components (view commands). Provides reactive state with `isLoading` indicator. Uses a module-level `liveDb` variable with listeners to sync state across multiple hook instances
- `readDB()` / `updateDB()` functions - Usable outside React (no-view commands). `updateDB()` applies an updater to the current database
- Data structure: `LinkDB` with version field and array of `LinkGroup` objects
- Safe parsing with fallback to DEFAULT_DB if corrupted; attempts backup recovery first
- Optional `sync-config.json` in the extension support directory enables a shared database through an existing SSH/Tailscale connection. `src/lib/sync.ts` transports requests and `src/lib/sync-server.ts` implements locked, atomic writes with revision checks on the sync Mac
- Synced revisions are archived as importable JSON backups on each Mac. Reads refresh automatically while the UI is open; offline reads use the local cache, while edits require the sync Mac

**Component Hierarchy**:
```
link-groups.tsx (main command)
├── LinkGroupsCommand - List view of all groups
│   ├── AddGroupForm - Create new group
│   ├── EditGroupForm - Edit group title and browser
│   ├── ChangeBrowserForm - Change group's default browser
│   └── DataTransferActions - Import/export action section
│       ├── ImportDataForm - Merge or replace from a backup file
│       └── ExportDataForm - Write a backup or Pins-compatible JSON
│
group-links.tsx (pushed from LinkGroupsCommand)
├── GroupLinks - List view of links within a group
│   ├── AddLinkForm - Add link to group
│   ├── BulkImportForm - Bulk import URLs
│   └── EditLinksForm - Bulk edit/remove links
│
open-link-group.ts (no-view command)
└── OpenLinkGroupCommand - Opens all links in a group (triggered via deeplink)
```

### Key Patterns

**State Management**:
- No global state library (Redux, Zustand, etc.)
- State is managed through `useLinkDB()` with module-level listeners and a shared automatic refresh
- UI commands call into `useLinkGroupActions()` in `src/hooks/useLinkGroupActions.ts` to keep business logic out of components. Actions include: `addGroup`, `deleteGroup`, `updateGroup`, `updateGroupBrowser`, `addLink`, `addLinks`, `deleteLink`, `editLinks`, `importData`; `getGroup` looks up a group by ID
- Updates are immutable - map over arrays to create new objects rather than mutating
- Read and write operations share a module-level queue and an OS file lock across command runtimes; overlapping automatic refreshes reuse the pending request. Synced writes retry against the current revision if another Mac changed the database

**ID Generation**:
- Both groups and links use `randomUUID()` from Node's `crypto` module
- IDs are stored as strings

**Browser Selection**:
- Browser is specified via macOS bundle identifier (e.g., `com.google.Chrome`)
- Empty string `""` means system default browser
- Browser options defined in `src/lib/types.ts` as `BROWSER_OPTIONS` array
- Each group can have its own default browser
- `getBrowserLabel()` in `src/lib/types.ts` resolves the display label for a bundle ID

**Opening Links**:
- `openAllUrls()` function in `src/lib/openAll.ts` handles opening multiple URLs
- Opens links sequentially in their saved order, continuing if an individual link fails
- Shows toast notification with success/failure count
- Respects the group's browser preference via Raycast's `open()` API

**URL Utilities**:
- `src/lib/url-utils.ts` provides URL normalization, bulk parsing, and title generation for imports

**Import and Export**:
- `parseImportedDB()` in `src/lib/storage.ts` strictly validates backup files (and sync responses)
- `mergeLinkDB()` in `src/lib/data-transfer.ts` merges groups by title and skips links whose URL already exists in the group
- `convertToPinsExport()` in `src/lib/pins-export.ts` converts the database to the Pins extension's import format

**Deeplinks**:
- Groups can generate deeplinks using `createDeeplink()` from `@raycast/utils`
- Deeplinks point to the `open-link-group` command with `groupId` argument
- Users can create Raycast Quicklinks (keyboard shortcuts) to instantly open all links in a group

## Type System

All types are defined in `src/lib/types.ts`:
- `LinkItem` - Individual link with id, title, url
- `Browser` - Union type of supported browser bundle IDs
- `LinkGroup` - Group with id, title, links array, optional browser
- `LinkDB` - Root data structure with version and groups array

## Important Notes

- TypeScript with strict mode, targeting ES2023
- Module system is NodeNext (ESM)
- JSX runtime is automatic (react-jsx)
- All browser bundle IDs must match macOS application bundle identifiers
- The data structure includes a `version` field to support future migrations
