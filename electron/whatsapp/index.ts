import { createWindowsBridge, type CreateWindowsBridgeOptions, type WindowsBackendClient } from '../windowsBridge';
import { WhatsAppReadService, type WhatsAppReadServiceOptions } from './whatsappReadService';
import { WHATSAPP_APP } from './whatsappTarget';
import { createUiaConversationReader } from './whatsappUiaTree';

export { WhatsAppReadService, type WhatsAppBridgePort, type WhatsAppReadServiceOptions } from './whatsappReadService';
export { WHATSAPP_APP, WHATSAPP_APP_ID, WHATSAPP_ROOT_PROCESS } from './whatsappTarget';
export { formatSummary, maskText, summarizeTree, type InspectSummary } from './whatsappInspect';
export {
  OWNER_CHAT_LIST_REFERENCE,
  analyzeConversation,
  formatConversationDiagnostics,
  lowestCommonAncestor,
  type ConversationDiagnostics,
} from './whatsappConversationInspect';
export { parseConversation, type ConversationRow, type ParsedConversation, type RowSide } from './whatsappUiaModel';
export {
  UIA_READ_SCRIPT,
  createUiaConversationReader,
  parseUiaOutput,
  uiaHelperArgs,
  type UiaNode,
  type UiaTreeResult,
  type WhatsAppConversationReader,
} from './whatsappUiaTree';
export {
  MARKER_ALIASES,
  findMarkerAliases,
  analyzeMarkers,
  formatMarkerDiagnostics,
  maskWithMarkers,
  type MarkerDiagnostics,
  type MarkerVerdict,
} from './whatsappMarkerInspect';
export {
  CHAT_LIST_LABELS,
  MESSAGE_LIST_LABELS,
  conversationShowsTitle,
  findChatGrid,
  parseChatRows,
  parseMessageRows,
  splitTimeToken,
} from './whatsappModel';
export { ChatRegistry, messageRefFor } from './whatsappChatRegistry';
export {
  MAX_RECIPIENT_TITLE_CHARS,
  MAX_WHATSAPP_TEXT_CHARS,
  analyzeComposer,
  decideSendButton,
  parseMessageText,
  sameText,
  simpleFromSnapshot,
  simpleFromUia,
  titleCore,
} from './whatsappWriteModel';
export {
  WHATSAPP_SEND_SKILL_ID,
  WhatsAppSendTextSkill,
  createWhatsAppSendSkill,
  resolveSendInput,
  validateSendInput,
  type NotSentReason,
  type ResolveForSendResult,
  type WhatsAppSendInput,
  type WhatsAppSendResult,
  type WhatsAppWriteBridgePort,
} from './whatsappWriteService';
export * from './whatsappTypes';

export interface WhatsAppReadRuntime {
  service: WhatsAppReadService;
  bridge: WindowsBackendClient;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
}

/**
 * Builds a Windows bridge whose only approved app is WhatsApp Desktop, plus the read service on
 * top of it. UI interaction is opted in ONLY because opening a chat needs one exact click; the
 * service type has no way to type, send or press keys.
 */
export function createWhatsAppReadRuntime(
  options: { bridge?: Omit<CreateWindowsBridgeOptions, 'approvedApps' | 'uiAct'>; service?: WhatsAppReadServiceOptions } = {},
): WhatsAppReadRuntime {
  const bridge = createWindowsBridge({
    ...options.bridge,
    approvedApps: [WHATSAPP_APP],
    uiAct: true,
    uiLimits: { maxElements: 800, ...options.bridge?.uiLimits },
  });
  return {
    service: new WhatsAppReadService(bridge, { conversationReader: createUiaConversationReader(), ...options.service }),
    bridge,
    connect: () => bridge.connect(),
    disconnect: () => bridge.disconnect(),
  };
}
