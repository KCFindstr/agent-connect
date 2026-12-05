import { translate } from "../../i18n";
import type { Locale } from "../../i18n";
import type { MentionNotice } from "./noticeDiff";

export function mentionNoticeTitle({ author, targets }: MentionNotice, locale: Locale): string {
  const names = new Intl.ListFormat(locale, { style: "short" }).format(targets.slice(0, 3));
  const target = targets.length > 3 ? `${names} +${targets.length - 3}` : names;
  return translate(locale, "notices.mention", { author, target });
}
