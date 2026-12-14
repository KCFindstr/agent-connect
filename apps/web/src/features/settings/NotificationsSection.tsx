/** Notification preferences: turn-end unread reply alerts plus background desktop/browser notifications. */
import { BellRing, Send } from "lucide-react";
import type { ReactElement } from "react";
import { useState } from "react";

import { useI18n } from "../../i18n";
import { toDaemonClientError } from "../../services";
import { useGuildStore } from "../../stores";
import { getClient } from "../../stores/guild/support";
import { isReplyAlertOn, NOTICE_KINDS, noticesOff, setNoticeOn, setReplyAlertOn } from "../../stores/noticeChoices";
import { GuildButton, GuildToggle, pushToast } from "../../ui";
import { SettingsSection } from "./SettingsSection";

function browserPermission(): NotificationPermission | null {
  if (typeof window === "undefined" || typeof Notification === "undefined") return null;
  return Notification.permission;
}

export function NotificationsSection(): ReactElement {
  const { t } = useI18n();
  const supported = useGuildStore((state) => state.capabilities.desktopNotifications);
  const isBrowser = useGuildStore((state) => state.transportMode === "companion");
  const [off, setOff] = useState(noticesOff);
  const [replyAlerts, setReplyAlerts] = useState(isReplyAlertOn);
  const [permission, setPermission] = useState<NotificationPermission | null>(() => (isBrowser ? browserPermission() : null));
  const [testing, setTesting] = useState(false);

  const requestBrowserPermission = async (): Promise<void> => {
    if (typeof Notification === "undefined") return;
    try {
      const next = await Notification.requestPermission();
      setPermission(next);
    } catch {
      setPermission(browserPermission());
    }
  };

  const sendTest = async (): Promise<void> => {
    setTesting(true);
    try {
      const result = await getClient().showDesktopNotification({
        kind: "turn_finished",
        title: t("settings.notices.test.title"),
        body: t("settings.notices.test.body"),
        force: true,
      });
      if (isBrowser) setPermission(browserPermission());
      if (result.shown) {
        pushToast({ tone: "success", title: t("settings.notices.test.sent") });
      } else {
        pushToast({ tone: "warning", title: t("settings.notices.test.suppressed") });
      }
    } catch (error) {
      if (isBrowser) setPermission(browserPermission());
      pushToast({ tone: "warning", title: t("settings.notices.test.failed"), message: toDaemonClientError(error).message });
    } finally {
      setTesting(false);
    }
  };

  return (
    <SettingsSection
      title={t("settings.notices.title")}
      description={t("settings.notices.description")}
      icon={<BellRing size={16} />}
      actions={
        supported ? (
          <GuildButton size="xs" variant="ghost" leadingIcon={<Send />} loading={testing} onClick={() => void sendTest()}>
            {t("settings.notices.test")}
          </GuildButton>
        ) : undefined
      }
    >
      <div className="mb-3 border-b border-gold/30 pb-3">
        <GuildToggle
          tone="sky"
          checked={replyAlerts}
          onChange={(on) => setReplyAlerts(setReplyAlertOn(on))}
          label={t("settings.notices.reply_alerts")}
          description={t("settings.notices.reply_alerts.description")}
        />
      </div>
      {supported ? (
        <>
          {isBrowser && permission === "default" ? (
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-gold/55 bg-vellum/60 px-3 py-2 text-[12.5px] text-ink-soft">
              <span>{t("settings.notices.browserPrompt")}</span>
              <GuildButton size="xs" variant="sky" onClick={() => void requestBrowserPermission()}>
                {t("settings.notices.browserEnable")}
              </GuildButton>
            </div>
          ) : isBrowser && permission === "denied" ? (
            <p className="mb-2 rounded-2xl border border-rose/45 bg-rose/8 px-3 py-2 text-[12.5px] text-rose-deep">
              {t("settings.notices.browserDenied")}
            </p>
          ) : null}
          <div className="grid min-w-0 gap-x-4 gap-y-2 sm:grid-cols-2">
            {NOTICE_KINDS.map((kind) => (
              <GuildToggle key={kind} tone="sky" checked={!off.includes(kind)} onChange={(on) => setOff(setNoticeOn(kind, on))} label={t(`settings.notices.${kind}`)} />
            ))}
          </div>
        </>
      ) : null}
    </SettingsSection>
  );
}
