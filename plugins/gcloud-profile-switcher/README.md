# gcloud Profile Switcher

An Antigravity MCP App plugin with an interactive config UI that lists every local `gcloud` configuration, activates the selected profile, launches (or auto-creates) the matching Google Chrome profile, and automatically runs `gcloud` OAuth + Application Default Credentials (ADC) login inside that Chrome profile when credentials are missing or expired.

## Features

- **Interactive Antigravity Config UI (MCP App)**: Opens by default in the side pane (`+` menu -> **gcloud Profiles**) or full-page from the left sidebar (**gcloud Profiles**).
- **Account-Grouped Cards & Live GCP Project Dropdown**: Groups local `gcloud` configurations by Google account with an inline **Google Cloud Project** selector populated from `gcloud projects list` (filtering Apps Script `sys-*` projects by default, with a toggle and offline fallback to local configs).
- **Automatic & Custom Chrome Profile Mapping**:
  1. Manual per-profile override persisted in `${PLUGIN_DATA}/config.json`
  2. Automatic match by Google account email (`core.account` <-> Chrome `Local State`)
  3. Automatic match by profile or directory name (`gcloud-<profile>` / `<profile>`)
  4. Automatic creation of a dedicated `gcloud-<profile>` Chrome profile if no match exists
- **Auto-OAuth + ADC in the Target Chrome Profile**:
  - Checks user credentials (`gcloud auth print-access-token`) and ADC (`gcloud auth application-default print-access-token` + tracked ADC account) on activation.
  - When login is needed (or when **Re-authenticate (Force OAuth)** is clicked), invokes `gcloud auth login --update-adc` with a custom `BROWSER` opener (`bin/chrome-opener.mjs`) that routes the OAuth consent URL directly into the selected or newly created Chrome profile.
- **Cross-Platform & Resilient Discovery**: Supports macOS, Linux, and Windows (`gcloud.cmd` + normalized `BROWSER` paths). On macOS, grant Antigravity Full Disk Access to auto-discover existing Chrome profiles in `~/Library/Application Support/Google/Chrome`, or switch to a dedicated Chrome profile folder / manual directory override in Settings.

## Prerequisites

- **Node.js 20+** (`node` on `PATH`)
- **Google Cloud CLI** (`gcloud` on `PATH`)
- **Google Chrome** installed in its standard OS location (or configured in the UI under **Settings -> Chrome Binary Path**)

## Installation

```bash
# Validate strictly
agy plugin validate --strict ./plugins/gcloud-profile-switcher

# Install locally into ~/.gemini/config/plugins/
agy plugin install ./plugins/gcloud-profile-switcher

# Verify installed plugin
agy plugin list --json
```

The runtime bundles (`bin/server.mjs`, `bin/chrome-opener.mjs`, and `bin/app.html`) are self-contained and require no `npm install` at runtime.

## Example Prompts

- *"Open the gcloud Profile Switcher config UI"*
- *"List all gcloud profiles on this machine and their mapped Chrome profiles"*
- *"Activate the `setapart` gcloud profile and launch its Chrome profile"*
- *"Re-authenticate my active gcloud profile with fresh OAuth + ADC"*

## Development

```bash
cd plugins/gcloud-profile-switcher
npm install
npm run check      # typecheck + unit/protocol tests + esbuild bundles
```

### Fast UI Iteration

Override the served HTML path via environment variable to test UI edits without rebuilding the server binary:

```bash
GCLOUD_SWITCHER_APP_HTML=/abs/path/to/bin/app.html node bin/server.mjs --data-dir=/tmp/gcloud-switcher-dev
```
