import {
  Action,
  ActionPanel,
  Detail,
  Icon,
  showToast,
  Toast,
  useNavigation,
} from "@raycast/api";
import {
  readDBWithSyncStatus,
  resolveSyncReview,
  type SyncStatus,
} from "../lib/storage";

type Review = NonNullable<SyncStatus["review"]>;

function escapeMarkdown(text: string) {
  return text.replace(/[\\`*_{}[\]()#+\-!|<>]/g, "\\$&");
}

function ReviewSync({ review }: { review: Review }) {
  const { pop } = useNavigation();
  const markdown = review.conflicts
    .map(({ field, local, shared }) =>
      [
        `## ${escapeMarkdown(field)}`,
        `This Mac: ${escapeMarkdown(local || "System default")}`,
        `Shared: ${escapeMarkdown(shared || "System default")}`,
      ].join("\n\n"),
    )
    .join("\n\n");

  async function resolve(preferShared: boolean) {
    try {
      await resolveSyncReview(review, preferShared);
      pop();
    } catch (error) {
      await showToast({
        style: Toast.Style.Failure,
        title: "Could not resolve sync conflicts",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return (
    <Detail
      navigationTitle="Review Sync Conflicts"
      markdown={markdown}
      actions={
        <ActionPanel>
          <Action
            title="Keep Values from This Mac"
            onAction={() => resolve(false)}
          />
          <Action title="Keep Shared Values" onAction={() => resolve(true)} />
        </ActionPanel>
      }
    />
  );
}

export default function SyncActions({ status }: { status?: SyncStatus }) {
  if (!status) return null;

  return (
    <ActionPanel.Section title="Sync">
      {status.configured && (
        <Action
          title="Sync Now"
          icon={Icon.ArrowClockwise}
          onAction={async () => {
            try {
              const { syncStatus } = await readDBWithSyncStatus();
              if (syncStatus?.unavailable) {
                await showToast({
                  style: Toast.Style.Failure,
                  title: "Group sync unavailable",
                  message: syncStatus.issue,
                });
              } else if (syncStatus?.review) {
                await showToast({ title: "Review sync conflicts to continue" });
              } else if (syncStatus?.pending) {
                await showToast({ title: "Saved on this Mac · Sync pending" });
              } else {
                await showToast({
                  style: Toast.Style.Success,
                  title: "Groups are up to date",
                });
              }
            } catch (error) {
              await showToast({
                style: Toast.Style.Failure,
                title: "Failed to sync groups",
                message: error instanceof Error ? error.message : String(error),
              });
            }
          }}
        />
      )}
      {status.configured && status.review && (
        <Action.Push
          title="Review Sync Conflicts"
          icon={Icon.ExclamationMark}
          target={<ReviewSync review={status.review} />}
        />
      )}
      {status.recovery && (
        <Action.ShowInFinder
          title="Show Sync Recovery Backup"
          path={status.recovery}
        />
      )}
    </ActionPanel.Section>
  );
}
