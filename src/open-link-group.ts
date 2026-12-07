import { LaunchProps, LaunchType, showHUD } from "@raycast/api";
import { readCachedGroup, readDBWithSyncStatus } from "./lib/storage";
import { openAllUrls } from "./lib/openAll";

export default async function OpenLinkGroupCommand(
  props: LaunchProps<{ arguments: Arguments.OpenLinkGroup }>,
) {
  const { groupId } = props.arguments;

  let group =
    props.launchType === LaunchType.Background
      ? await readCachedGroup(groupId)
      : undefined;
  if (group === null) {
    await showHUD("Group not found");
    return;
  }
  if (!group) {
    const { db, syncStatus } = await readDBWithSyncStatus();
    group = db.groups.find((group) => group.id === groupId);
    if (!group) {
      await showHUD(
        syncStatus?.unavailable
          ? "Group unavailable. Sync failed."
          : "Group not found",
      );
      return;
    }
  }

  if (group.links.length === 0) {
    await showHUD("Group is empty");
    return;
  }

  const result = await openAllUrls(
    group.links.map((l) => l.url),
    group.browser,
    true,
  );

  if (result.failed > 0) {
    await showHUD(`Opened ${result.opened}/${result.total} links`);
  } else {
    await showHUD(
      `Opened ${result.opened} link${result.opened === 1 ? "" : "s"}`,
    );
  }
}
