/**
 * #374 (seen live 2026-12-08 on Pilot Dealer, 11 times in 7 of one account's chats): Facebook's screen-reader label for a
 * chat bubble that is only an attachment, such as the listing card in a Marketplace chat, which the bubble's label gives
 * as "One rich content attachment attached" in place of a message. Nobody wrote it. It is never a buyer's message: never
 * the message a reply answers, never what decides whether a chat is answered, never shown to the model. The box leaves
 * such a bubble out (as it leaves out a bubble with no text); the cloud also passes over one an older box reported.
 */
const ATTACHMENT_LABEL_RE = /^(?:one|two|three|four|five|six|seven|eight|nine|ten|\d{1,3})(?: [a-z]+){0,3} attachments? attached\.?$/i;

export function isAttachmentLabel(text: string | null | undefined): boolean {
  return typeof text === 'string' && ATTACHMENT_LABEL_RE.test(text.trim());
}
