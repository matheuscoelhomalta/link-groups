import { Action, ActionPanel, Icon, LaunchType, List } from "@raycast/api";
import { createDeeplink, DeeplinkType } from "@raycast/utils";

import AddGroupForm from "./components/AddGroupForm";
import ChangeBrowserForm from "./components/ChangeBrowserForm";
import DataTransferActions from "./components/DataTransferActions";
import EditGroupForm from "./components/EditGroupForm";
import SyncActions from "./components/SyncActions";
import GroupLinks from "./group-links";
import { useLinkGroupActions } from "./hooks/useLinkGroupActions";
import { openAllUrls } from "./lib/openAll";
import { getBrowserLabel } from "./lib/types";

export default function LinkGroupsCommand() {
  const {
    groups,
    isLoading,
    syncStatus,
    addGroup,
    deleteGroup,
    updateGroup,
    updateGroupBrowser,
    db,
    importData,
  } = useLinkGroupActions();

  const lastSuccess = syncStatus?.lastSuccess;
  const lastSync =
    lastSuccess === undefined
      ? undefined
      : `Last synced ${new Date(lastSuccess).toLocaleString(undefined, {
          dateStyle: "medium",
          timeStyle: "short",
        })}`;
  const navigationTitle = [
    "Link Groups",
    syncStatus?.pending ? "Saved on this Mac · Sync pending" : undefined,
    syncStatus?.review ? "Sync conflicts" : undefined,
    syncStatus && !syncStatus.configured ? "Sync paused" : undefined,
    syncStatus?.issue
      ? "Sync needs attention"
      : syncStatus?.unavailable
        ? "Sync unavailable"
        : undefined,
    syncStatus?.recovery ? "Recovery backup available" : undefined,
    lastSync,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <List
      isLoading={isLoading}
      navigationTitle={navigationTitle}
      searchBarPlaceholder="Search groups…"
    >
      <List.EmptyView
        title="No groups yet"
        description="Create a group, then add links inside it."
        actions={
          <ActionPanel>
            <Action.Push
              title="Add Group"
              icon={Icon.Plus}
              target={<AddGroupForm onCreate={addGroup} />}
            />
            <DataTransferActions db={db} onImport={importData} />
            <SyncActions status={syncStatus} />
          </ActionPanel>
        }
      />

      {groups.map((group) => {
        const deeplink = createDeeplink({
          type: DeeplinkType.Extension,
          command: "open-link-group",
          launchType: LaunchType.Background,
          arguments: { groupId: group.id },
        });

        const browserLabel = getBrowserLabel(group.browser);

        return (
          <List.Item
            key={group.id}
            title={group.title}
            subtitle={`${group.links.length} link${group.links.length === 1 ? "" : "s"}`}
            accessories={[{ text: browserLabel, icon: Icon.Globe }]}
            icon={Icon.Folder}
            actions={
              <ActionPanel>
                <Action.Push
                  title="Open Group"
                  icon={Icon.ChevronRight}
                  target={<GroupLinks groupId={group.id} />}
                />

                <Action
                  title="Open All Links"
                  icon={Icon.Globe}
                  onAction={() =>
                    openAllUrls(
                      group.links.map((link) => link.url),
                      group.browser,
                    )
                  }
                />

                <Action.CreateQuicklink
                  title="Create Hotkey Quicklink"
                  quicklink={{
                    name: `Open ${group.title}`,
                    link: deeplink,
                  }}
                />

                <ActionPanel.Section title="Edit">
                  <Action.Push
                    title="Edit Group"
                    icon={Icon.Pencil}
                    shortcut={{ modifiers: ["cmd"], key: "e" }}
                    target={
                      <EditGroupForm group={group} onUpdate={updateGroup} />
                    }
                  />
                  <Action.Push
                    title="Change Browser"
                    icon={Icon.Globe}
                    shortcut={{ modifiers: ["cmd"], key: "b" }}
                    target={
                      <ChangeBrowserForm
                        currentBrowser={group.browser || ""}
                        onSubmit={(browser) =>
                          updateGroupBrowser(group.id, browser)
                        }
                      />
                    }
                  />
                </ActionPanel.Section>

                <ActionPanel.Section>
                  <Action.Push
                    title="Add Group"
                    icon={Icon.Plus}
                    shortcut={{ modifiers: ["cmd"], key: "n" }}
                    target={<AddGroupForm onCreate={addGroup} />}
                  />
                  <Action
                    title="Delete Group"
                    icon={Icon.Trash}
                    style={Action.Style.Destructive}
                    shortcut={{ modifiers: ["ctrl"], key: "x" }}
                    onAction={() => deleteGroup(group.id)}
                  />
                </ActionPanel.Section>

                <DataTransferActions db={db} onImport={importData} />
                <SyncActions status={syncStatus} />
              </ActionPanel>
            }
          />
        );
      })}
    </List>
  );
}
