# gcloud Profile Switcher Rules

- **Prefer the Plugin MCP Tools**: Use the `gcloud-profile-switcher_mcp` tools (`open_gcloud_profile_manager`, `list_gcloud_profiles`, `activate_gcloud_profile`) rather than manually shelling out to `gcloud config configurations activate` or ad-hoc Chrome commands when switching profiles, so Chrome profile mappings and ADC state stay consistent.
- **Confirm Ambiguous Switches**: If the user asks to switch gcloud profiles without naming an exact configuration from `list_gcloud_profiles`, list the available profiles or open `open_gcloud_profile_manager` before activating one.
- **Never Print Tokens or Secrets**: Never log, quote, or display raw OAuth access tokens, refresh tokens, or credential file contents.
- **Surface Discovery Warnings**: If `chromeDiscovery.readable` is `false` (for example due to OS privacy permissions on Chrome's `Local State`), inform the user clearly that manual Chrome profile mapping overrides and auto-created `gcloud-<profile>` directories remain available.
