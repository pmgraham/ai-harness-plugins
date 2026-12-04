---
name: gcloud-profile-switcher
description: >-
  Manage and switch local Google Cloud (gcloud) configurations with an
  interactive Antigravity config UI, automatically launching or creating the
  corresponding Google Chrome profile and handling gcloud OAuth + ADC login
  inside that Chrome profile. Use whenever the user asks to list gcloud
  profiles, open the gcloud profile switcher UI, switch/activate a gcloud
  configuration, map a gcloud profile to a Chrome profile, or re-authenticate
  gcloud in the right Chrome profile.
---

# gcloud Profile Switcher

This skill drives the `gcloud-profile-switcher_mcp` MCP App server bundled with the `gcloud-profile-switcher` plugin.

## Capabilities

- **Interactive Config UI (`open_gcloud_profile_manager`)**: Opens the MCP App UI inline, in the Antigravity side pane (`aux_pane` -> `+` menu -> **gcloud Profiles**), or full-page in the left sidebar (`global` -> **gcloud Profiles**).
- **List Profiles (`list_gcloud_profiles`)**: Lists every `gcloud` configuration on the machine alongside its active status, GCP account, project, region/zone, authentication/ADC status, and resolved Chrome profile (existing match or `gcloud-<profile>` to be auto-created).
- **Activate, Launch Chrome & Auto-OAuth (`activate_gcloud_profile`)**:
  1. Runs `gcloud config configurations activate <profileName>`.
  2. Resolves the target Chrome profile using priority: manual UI override -> email match -> profile/directory name match -> auto-create `gcloud-<profileName>`.
  3. Checks user credentials and Application Default Credentials (ADC). If missing, expired, or switched to a different account (or when `forceOAuth: true`), runs `gcloud auth login` (with `--update-adc` when enabled) using a Chrome `BROWSER` hook that opens the OAuth consent URL directly inside the selected/created Chrome profile.
  4. Launches Chrome in that profile (creating the profile directory automatically if it does not yet exist) and optionally opens Google Cloud Console for the active project and account.

## Recommended Workflow

1. **Open the Config UI or inspect profiles**:
   - Call `open_gcloud_profile_manager` with `{}` to render the interactive config UI (or `{ "verifyTokens": true }` to probe all credentialed accounts).
   - Call `list_gcloud_profiles` if the user only asked for a quick profile summary.
2. **Switch a profile on request**:
   - Confirm the exact target profile name from `list_gcloud_profiles` first if ambiguous.
   - Call `activate_gcloud_profile` with `{ "profileName": "<name>" }`.
   - Pass `forceOAuth: true` when the user explicitly asks to re-authenticate or refresh credentials.
   - Pass `chromeProfileDirectory: "<dir>"` when the user specifies an explicit Chrome profile mapping override.
3. **Interpret results accurately**:
   - Report whether OAuth ran (`authenticated` + whether ADC was updated), was skipped (`skipped_valid`), or failed (`failed` with verbatim error).
   - Report the exact Chrome profile directory launched and whether a new profile was created (`chromeCreated: true`).
   - Surface any `warnings` returned in `dashboard.warnings` (for example, if macOS permissions prevented reading Chrome's `Local State` file and fallback mode was used).
