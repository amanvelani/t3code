# Product usage data and diagnostics

This fork disables network telemetry in web, desktop, mobile, and the server.
PostHog analytics, OpenTelemetry exports, relay tracing, and browser trace uploads
remain disabled even when old settings or environment variables enable them.
Agent Feedback uploads and mobile crash reports are disabled.
OpenTelemetry endpoint checks are also disabled and do not send network requests.

Local diagnostic logs and resource monitoring remain available. Normal connections
to your server, coding providers, and requested services still use the network.

## Agent activity for mobile notifications

**Settings → Sharing & access → Publish agent activity** sends project/thread titles, model names, and turn status to the T3 Connect relay for [mobile notifications and live activities](./mobile-notifications.md). This is independent of telemetry—turn it off directly on the host if you don't want it.

To stop publishing, turn off **Publish agent activity** under **Settings > Sharing & access** on
the host. Turning off notifications on a phone controls that phone's alerts, not the host's
publishing setting.
