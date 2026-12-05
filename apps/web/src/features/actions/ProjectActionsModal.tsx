/** A project's saved quests, opened from the Quest Bell on its carpet. */
import type { ActionFields, ProjectAction, ProjectPod } from "@acr/shared-types";
import { Bell, Plus, RefreshCw } from "lucide-react";
import type { ReactElement } from "react";
import { useEffect, useState } from "react";

import { useI18n } from "../../i18n";
import { toDaemonClientError } from "../../services";
import { findPod, useGuildStore, useUiStore } from "../../stores";
import { getClient } from "../../stores/guild/support";
import { GuildButton, GuildModal, PodShapeGlyph, pushToast } from "../../ui";
import { useClientQuery } from "../shared/useClientQuery";
import { ActionEditor } from "./ActionEditor";
import { canEditProjectActions, emptyAction, fieldsOf, isComplete, movedIds } from "./actionModel";
import { ActionRow } from "./ActionRow";

interface Draft {
  source: ProjectAction | null;
  fields: ActionFields;
}

interface QuestsDialogProps {
  pod: ProjectPod;
  open: boolean;
  onClose: () => void;
}

/** The list, or the editor with Save and Cancel pinned under it. */
function QuestsDialog({ pod, open, onClose }: QuestsDialogProps): ReactElement {
  const { t } = useI18n();
  const enabled = useGuildStore((state) => state.capabilities.projectActions);
  const editGrant = useGuildStore((state) => state.capabilities.projectActionEdits);
  const editable = enabled && canEditProjectActions(editGrant, pod);
  const seats = useGuildStore((state) => state.snapshot?.seats ?? []);
  const query = useClientQuery(`project-actions:${pod.id}`, enabled, (client) => client.listProjectActions(pod.id));
  const { reload } = query;
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(
    () =>
      getClient().subscribe((event) => {
        if ((event.kind === "project_actions_updated" && event.projectId === pod.id) ||
            (event.kind === "project_action_run_updated" && event.run.projectId === pod.id)) reload();
      }),
    [pod.id, reload],
  );

  const attempt = async (task: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true);
    try {
      await task();
      return true;
    } catch (error) {
      pushToast({ tone: "warning", title: t("actions.failed"), message: toDaemonClientError(error).message });
      return false;
    } finally {
      setBusy(false);
      reload();
    }
  };

  const save = async ({ source, fields }: Draft): Promise<void> => {
    const named = { ...fields, name: fields.name.trim() };
    const saved = await attempt(() => getClient().saveProjectAction({ ...named, projectId: pod.id, ...(source === null ? {} : { id: source.id, expectedRevision: source.revision }) }));
    if (saved) setDraft(null);
  };

  const actions = [...(query.data ?? [])].sort((a, b) => a.position - b.position);
  const ids = actions.map(({ id }) => id);
  const create = (): void => setDraft({ source: null, fields: emptyAction() });

  const list = (
    <div className="flex min-w-0 flex-col gap-2.5">
      {actions.length === 0 ? (
        <div className="flex flex-col items-center gap-3 py-8 text-center">
          <p className="max-w-md text-[13px] leading-snug text-ink-muted">{query.error ?? t(query.loading ? "common.loading" : "actions.empty")}</p>
          {query.error !== null ? (
            <GuildButton size="sm" variant="ghost" leadingIcon={<RefreshCw />} onClick={reload}>
              {t("common.retry")}
            </GuildButton>
          ) : null}
        </div>
      ) : (
        <ul className="flex min-w-0 flex-col gap-2">
          {actions.map((action, index) => (
            <ActionRow
              key={action.id}
              action={action}
              editable={editable}
              busy={busy}
              first={index === 0}
              last={index === actions.length - 1}
              onRun={(inputs) => void attempt(() => getClient().runProjectAction({ id: action.id, inputs }))}
              onStop={(runId) => void attempt(() => getClient().stopProjectActionRun(runId))}
              onEdit={() => setDraft({ source: action, fields: fieldsOf(action) })}
              onDelete={() => void attempt(() => getClient().deleteProjectAction(action.id))}
              onMove={(by) => {
                const next = movedIds(ids, action.id, by);
                if (next) void attempt(() => getClient().reorderProjectActions(pod.id, next));
              }}
            />
          ))}
        </ul>
      )}
      {editable ? (
        <GuildButton size="sm" variant="gold" leadingIcon={<Plus />} className={actions.length === 0 ? "self-center" : "self-start"} onClick={create}>
          {t("actions.add")}
        </GuildButton>
      ) : null}
    </div>
  );

  return (
    <GuildModal
      open={open}
      onClose={onClose}
      size="lg"
      maximizable
      title={t("actions.title")}
      subtitle={
        <span className="inline-flex min-w-0 items-center gap-1.5">
          <PodShapeGlyph pod={pod} size={14} className="flex-none" />
          <span className="truncate">{pod.name}</span>
        </span>
      }
      emblem={<Bell size={22} aria-hidden="true" />}
      footer={
        !editable || draft === null ? undefined : (
          <div className="flex flex-wrap justify-end gap-2">
            <GuildButton size="sm" variant="ghost" onClick={() => setDraft(null)}>
              {t("common.cancel")}
            </GuildButton>
            <GuildButton size="sm" variant="gold" loading={busy} disabled={!isComplete(draft.fields)} onClick={() => void save(draft)}>
              {t("common.save")}
            </GuildButton>
          </div>
        )
      }
    >
      {!editable || draft === null ? list : <ActionEditor pod={pod} seats={seats} fields={draft.fields} onChange={(fields) => setDraft({ ...draft, fields })} />}
    </GuildModal>
  );
}

export default function ProjectActionsModal(): ReactElement | null {
  const podId = useUiStore((state) => state.actionsPodId);
  const close = useUiStore((state) => state.closeProjectActions);
  const snapshot = useGuildStore((state) => state.snapshot);
  const [shownId, setShownId] = useState(podId);
  if (podId !== null && shownId !== podId) setShownId(podId);
  const pod = findPod(snapshot, shownId);
  if (pod === null) return null;
  return <QuestsDialog key={pod.id} pod={pod} open={podId !== null} onClose={close} />;
}
