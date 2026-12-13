import type { KeyValueStore } from '../project/localState';
import type { AiProviderId } from './types';

/**
 * Privacy notice shown before the first request to an AI provider. The
 * acknowledgement (a version number, never any content) is kept in
 * globalState; bumping the version shows the notice again.
 */
export const GEMINI_DISCLOSURE_VERSION = 1;

const STORAGE_KEY = 'sads.ai.disclosureAccepted';

export const GEMINI_DISCLOSURE = {
  title: 'Send data to Google Gemini?',
  detail: [
    'SADS sends the information you choose to use with AI features to Google\'s Gemini API (generativelanguage.googleapis.com). Before a feature sends project information, it tells you what it will send. The connection test sends only a fixed test message and no project files.',
    '',
    'Free tier: if your Gemini API key uses unpaid (free-tier) quota, Google\'s Gemini API terms for unpaid services apply. Google may use your prompts and responses to improve its products, and human reviewers may read them. Paid-tier data handling differs, and SADS cannot tell which tier your key uses. Free-tier limits and availability are set by Google and can change at any time.',
    '',
    'Do not send secrets, credentials, personal data or confidential project information.',
  ].join('\n'),
  accept: 'I Understand, Continue',
} as const;

export interface DisclosureUi {
  showWarningMessage(message: string, options: { modal: boolean; detail?: string }, ...items: string[]): Thenable<string | undefined>;
}

export function hasAcceptedDisclosure(store: KeyValueStore, provider: AiProviderId): boolean {
  const accepted = store.get<Record<string, number>>(STORAGE_KEY) ?? {};
  return provider === 'gemini' && accepted[provider] === GEMINI_DISCLOSURE_VERSION;
}

/**
 * Show the notice unless the current version was already accepted on this
 * machine. Returns false (and sends nothing) when the user dismisses it.
 */
export async function ensureDisclosureAccepted(store: KeyValueStore, ui: DisclosureUi, provider: AiProviderId): Promise<boolean> {
  if (hasAcceptedDisclosure(store, provider)) {
    return true;
  }
  const choice = await ui.showWarningMessage(GEMINI_DISCLOSURE.title, { modal: true, detail: GEMINI_DISCLOSURE.detail }, GEMINI_DISCLOSURE.accept);
  if (choice !== GEMINI_DISCLOSURE.accept) {
    return false;
  }
  const accepted = store.get<Record<string, number>>(STORAGE_KEY) ?? {};
  await store.update(STORAGE_KEY, { ...accepted, [provider]: GEMINI_DISCLOSURE_VERSION });
  return true;
}
