import type { ApprovedApp } from '../windowsBridge';

export const WHATSAPP_APP_ID = 'whatsapp';

/**
 * Observed identity of WhatsApp Desktop on Windows 11 (Microsoft Store package
 * `5319275A.WhatsAppDesktop`, WebView2-hosted):
 *  - `WhatsApp.Root` is the native shell window titled "WhatsApp". It cannot be inspected through
 *    UI Automation (GetTree fails at any depth), so it is only used to corroborate identity.
 *  - The UI lives in a Chromium `msedgewebview2` window whose title is "(N) WhatsApp" (N = unread).
 *  - There is no execution alias; the app is started through its `whatsapp:` protocol. The backend
 *    reports that launch as failed (launcher stub) even when it works, and the bridge does not
 *    trust that flag: it resolves the resulting window itself.
 *  - The backend's default snapshot depth returns a stub for this WebView2 page, so the target
 *    uses the fixed role-filtered "content" view.
 */
export const WHATSAPP_APP: ApprovedApp = {
  appId: WHATSAPP_APP_ID,
  displayName: 'WhatsApp Desktop',
  programPath: 'whatsapp:',
  processNames: ['msedgewebview2'],
  titleContains: 'WhatsApp',
  uiView: 'content',
};

/** The native shell process, required to corroborate that the WebView2 window really is WhatsApp. */
export const WHATSAPP_ROOT_PROCESS = 'whatsapp.root';
