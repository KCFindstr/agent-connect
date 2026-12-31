/** Which events may show a desktop notification, and the browser's own permission where that is needed. */
import { Send } from "lucide-react";
import type { ReactElement } from "react";
import { useId, useState } from "react";

import { useI18n } from "../../i18n";
import { getBrowserNotificationAvailability, toDaemonClientError } from "../../services";
import { useGuildStore } from "../../stores";
import { getClient } from "../../stores/guild/support";
import { NOTICE_KINDS, noticesOff, setNoticeOn, type NoticeKind } from "../../stores/noticeChoices";
import { GuildButton, pushToast } from "../../ui";
import { SwitchTile } from "./SettingRow";
import { NOTICE_ICONS } from "./settingLooks";

const UNAVAILABLE_TEXT = {
  insecure_context: "settings.notices.browserInsecure",
  needs_install: "settings.notices.browserNeedsInstall",
  unsupported: "settings.notices.browserUnsupported",
} as const;

function browserPermission(): NotificationPermission | null {
  if (typeof window === "undefined" || typeof Notification === "undefined") return null;
  return Notification.permission;
}

export function NoticeKindChoices(): ReactElement | null {
  const { t } = useI18n();
  const id = useId();
  const supported = useGuildStore((state) => state.capabilities.desktopNotifications);
  const isBrowser = useGuildStore((state) => state.transportMode === "companion");
  const browserAvailability = isBrowser ? getBrowserNotificationAvailability() : "available";
  const [off, setOff] = useState(noticesOff);
  const [permission, setPermission] = useState<NotificationPermission | null>(() => (isBrowser ? browserPermission() : null));
  const [testing, setTesting] = useState(false);

  const requestBrowserPermission = async (): Promise<void> => {
    if (typeof Notification === "undefined") return;
    try {
      const next = await Notification.requestPermission();
      setPermission(next);
      if (next === "denied") pushToast({ tone: "warning", title: t("settings.notices.browserDenied") });
    } catch {
      setPermission(browserPermission());
    }
  };

  const toggleNoticeKind = (kind: NoticeKind, on: boolean): void => {
    setOff(setNoticeOn(kind, on));
    if (on && isBrowser && browserAvailability === "available" && browserPermission() === "default") void requestBrowserPermission();
  };

  const sendTest = async (): Promise<void> => {
    setTesting(true);
    try {
      const result = await getClient().showDesktopNotification({ kind: "turn_finished", title: t("settings.notices.test.title"), body: t("settings.notices.test.body"), force: true });
      if (result.shown) pushToast({ tone: "success", title: t("settings.notices.test.sent") });
      else pushToast({ tone: "warning", title: t(result.reason === "permission_default" ? "settings.notices.test.permissionNeeded" : "settings.notices.test.suppressed") });
    } catch (error) {
      pushToast({ tone: "warning", title: t("settings.notices.test.failed"), message: toDaemonClientError(error).message });
    } finally {
      if (isBrowser) setPermission(browserPermission());
      setTesting(false);
    }
  };

  if (!supported) {
    if (!isBrowser || browserAvailability === "available") return null;
    return <p className="text-[12.5px] text-ink-soft">{t(UNAVAILABLE_TEXT[browserAvailability])}</p>;
  }
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {isBrowser && permission === "default" ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-gold/55 bg-vellum/60 px-3 py-2 text-[12.5px] text-ink-soft">
          <span>{t("settings.notices.browserPrompt")}</span>
          <GuildButton size="xs" variant="sky" onClick={() => void requestBrowserPermission()}>
            {t("settings.notices.browserEnable")}
          </GuildButton>
        </div>
      ) : isBrowser && permission === "denied" ? (
        <p className="rounded-2xl border border-rose/45 bg-rose/8 px-3 py-2 text-[12.5px] text-rose-deep">{t("settings.notices.browserDenied")}</p>
      ) : null}
      <div className="pcr-tiles">
        {NOTICE_KINDS.map((kind) => (
          <SwitchTile key={kind} id={`${id}-${kind}`} icon={NOTICE_ICONS[kind]} checked={!off.includes(kind)} onChange={(on) => toggleNoticeKind(kind, on)} label={t(`settings.notices.${kind}`)} />
        ))}
      </div>
      <GuildButton size="xs" variant="ghost" leadingIcon={<Send />} loading={testing} onClick={() => void sendTest()} className="self-start">
        {t("settings.notices.test")}
      </GuildButton>
    </div>
  );
}
