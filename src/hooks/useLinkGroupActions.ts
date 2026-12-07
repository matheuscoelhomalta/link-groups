import { Alert, confirmAlert, showToast, Toast } from "@raycast/api";
import { randomUUID } from "node:crypto";

import { replaceDB, useLinkDB } from "../lib/storage";
import { ImportMode, mergeLinkDB, MergeResult } from "../lib/data-transfer";
import type { Browser, LinkDB, LinkGroup, LinkItem } from "../lib/types";
import { normalizeUrl, titleFromUrl } from "../lib/url-utils";

export type AddLinksResult = {
  added: number;
  failed: number;
};

export function useLinkGroupActions() {
  const { db, updateDB, isLoading, syncStatus } = useLinkDB();

  function getGroup(groupId: string): LinkGroup | undefined {
    return db.groups.find((group) => group.id === groupId);
  }

  async function importData(
    imported: LinkDB,
    mode: ImportMode,
  ): Promise<MergeResult> {
    let result: MergeResult = {
      db: imported,
      groupsAdded: imported.groups.length,
      linksAdded: imported.groups.reduce(
        (total, group) => total + group.links.length,
        0,
      ),
    };

    if (mode === "replace") {
      await replaceDB(imported, db);
      return result;
    }
    await updateDB((current) => {
      result = mergeLinkDB(current, imported);
      return result.db;
    });

    return result;
  }

  async function addGroup(
    title: string,
    browser: Browser = "",
  ): Promise<LinkGroup | null> {
    const next: LinkGroup = { id: randomUUID(), title, links: [], browser };
    try {
      await updateDB((current) => ({
        ...current,
        groups: [next, ...current.groups],
      }));
      return next;
    } catch (error) {
      await showToast({
        style: Toast.Style.Failure,
        title: "Failed to create group",
        message: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  async function deleteGroup(groupId: string): Promise<boolean> {
    const group = db.groups.find((candidate) => candidate.id === groupId);
    if (!group) {
      await showToast({
        style: Toast.Style.Failure,
        title: "Group not found",
      });
      return false;
    }

    const confirmed = await confirmAlert({
      title: "Delete group?",
      message: `This will delete "${group.title}" and ${group.links.length} link${group.links.length === 1 ? "" : "s"}.`,
      primaryAction: {
        title: "Delete Group",
        style: Alert.ActionStyle.Destructive,
      },
    });

    if (!confirmed) return false;

    try {
      let deleted = false;
      await updateDB((current) => {
        if (!current.groups.some((candidate) => candidate.id === groupId)) {
          return current;
        }
        deleted = true;
        return {
          ...current,
          groups: current.groups.filter(
            (groupItem) => groupItem.id !== groupId,
          ),
        };
      });

      if (!deleted) {
        await showToast({
          style: Toast.Style.Failure,
          title: "Group not found",
        });
        return false;
      }

      await showToast({
        style: Toast.Style.Success,
        title: "Group deleted",
      });
      return true;
    } catch (error) {
      await showToast({
        style: Toast.Style.Failure,
        title: "Failed to delete group",
        message: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  async function updateGroupBrowser(
    groupId: string,
    browser: Browser,
  ): Promise<boolean> {
    try {
      let updated = false;
      await updateDB((current) => {
        const nextGroups = current.groups.map((group) => {
          if (group.id !== groupId) return group;
          updated = true;
          return { ...group, browser };
        });
        if (!updated) return current;
        return { ...current, groups: nextGroups };
      });

      if (!updated) {
        await showToast({
          style: Toast.Style.Failure,
          title: "Group not found",
        });
        return false;
      }

      await showToast({
        style: Toast.Style.Success,
        title: "Browser updated",
      });
      return true;
    } catch (error) {
      await showToast({
        style: Toast.Style.Failure,
        title: "Failed to update browser",
        message: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  async function updateGroup(
    original: LinkGroup,
    edits: { title?: string; browser?: Browser },
  ): Promise<boolean> {
    try {
      let updated = false;
      await updateDB((current) => {
        const nextGroups = current.groups.map((group) => {
          if (group.id !== original.id) return group;
          if (
            (edits.title !== undefined &&
              group.title !== original.title &&
              group.title !== edits.title) ||
            (edits.browser !== undefined &&
              (group.browser ?? "") !== (original.browser ?? "") &&
              group.browser !== edits.browser)
          ) {
            throw new Error(
              "This group changed while the form was open. Reopen the form to review it.",
            );
          }
          updated = true;
          return { ...group, ...edits };
        });
        if (!updated) return current;
        return { ...current, groups: nextGroups };
      });

      if (!updated) {
        await showToast({
          style: Toast.Style.Failure,
          title: "Group not found",
        });
        return false;
      }

      await showToast({
        style: Toast.Style.Success,
        title: "Group updated",
      });
      return true;
    } catch (error) {
      await showToast({
        style: Toast.Style.Failure,
        title: "Failed to update group",
        message: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  async function addLink(
    groupId: string,
    title: string,
    url: string,
  ): Promise<boolean> {
    const normalized = normalizeUrl(url);
    if (!normalized) {
      await showToast({
        style: Toast.Style.Failure,
        title: "Invalid URL",
        message: "Use a valid http(s) URL.",
      });
      return false;
    }

    try {
      let added = false;
      await updateDB((current) => {
        const nextLink: LinkItem = { id: randomUUID(), title, url: normalized };
        const nextGroups = current.groups.map((group) => {
          if (group.id !== groupId) return group;
          added = true;
          return { ...group, links: [nextLink, ...group.links] };
        });
        if (!added) return current;
        return { ...current, groups: nextGroups };
      });

      if (!added) {
        await showToast({
          style: Toast.Style.Failure,
          title: "Group not found",
        });
        return false;
      }

      return true;
    } catch (error) {
      await showToast({
        style: Toast.Style.Failure,
        title: "Failed to add link",
        message: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  async function editLink(
    groupId: string,
    original: LinkItem,
    title: string,
    url: string,
  ) {
    try {
      const normalized = url === original.url ? url : normalizeUrl(url);
      if (!normalized) throw new Error("Use a valid http(s) URL.");
      await updateDB((current) => {
        const group = current.groups.find(({ id }) => id === groupId);
        const link = group?.links.find(({ id }) => id === original.id);
        if (!group || !link) throw new Error("Link not found.");
        const titleChanged = title !== original.title;
        const urlChanged = normalized !== original.url;
        if (
          (titleChanged &&
            link.title !== original.title &&
            link.title !== title) ||
          (urlChanged && link.url !== original.url && link.url !== normalized)
        ) {
          throw new Error(
            "This link changed while the form was open. Reopen the form to review it.",
          );
        }
        return {
          ...current,
          groups: current.groups.map((candidate) =>
            candidate === group
              ? {
                  ...group,
                  links: group.links.map((item) =>
                    item === link
                      ? {
                          ...link,
                          title: titleChanged ? title : link.title,
                          url: urlChanged ? normalized : link.url,
                        }
                      : item,
                  ),
                }
              : candidate,
          ),
        };
      });
      return true;
    } catch (error) {
      await showToast({
        style: Toast.Style.Failure,
        title: "Failed to edit link",
        message: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  async function addLinks(
    groupId: string,
    urls: string[],
  ): Promise<AddLinksResult> {
    if (urls.length === 0) return { added: 0, failed: 0 };

    const links: LinkItem[] = urls.map((url) => ({
      id: randomUUID(),
      title: titleFromUrl(url),
      url,
    }));

    try {
      let added = false;
      await updateDB((current) => {
        const nextGroups = current.groups.map((group) => {
          if (group.id !== groupId) return group;
          added = true;
          return { ...group, links: [...links, ...group.links] };
        });
        if (!added) return current;
        return { ...current, groups: nextGroups };
      });

      if (!added) {
        await showToast({
          style: Toast.Style.Failure,
          title: "Group not found",
        });
        return { added: 0, failed: urls.length };
      }

      return { added: urls.length, failed: 0 };
    } catch (error) {
      await showToast({
        style: Toast.Style.Failure,
        title: "Failed to import links",
        message: error instanceof Error ? error.message : String(error),
      });
      return { added: 0, failed: urls.length };
    }
  }

  async function deleteLink(groupId: string, linkId: string): Promise<boolean> {
    try {
      let deleted = false;
      let foundGroup = false;
      await updateDB((current) => {
        const nextGroups = current.groups.map((group) => {
          if (group.id !== groupId) return group;
          foundGroup = true;
          const nextLinks = group.links.filter((link) => link.id !== linkId);
          if (nextLinks.length === group.links.length) return group;
          deleted = true;
          return { ...group, links: nextLinks };
        });
        if (!deleted) return current;
        return { ...current, groups: nextGroups };
      });

      if (!deleted) {
        await showToast({
          style: Toast.Style.Failure,
          title: foundGroup ? "Link not found" : "Group not found",
        });
        return false;
      }

      await showToast({
        style: Toast.Style.Success,
        title: "Link deleted",
      });
      return true;
    } catch (error) {
      await showToast({
        style: Toast.Style.Failure,
        title: "Failed to delete link",
        message: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  async function editLinks(
    groupId: string,
    removeIds: string[],
    addUrls: string[],
  ): Promise<{ removed: number; added: number } | undefined> {
    const removals = new Set(removeIds);
    const newLinks: LinkItem[] = addUrls.map((url) => ({
      id: randomUUID(),
      title: titleFromUrl(url),
      url,
    }));

    try {
      let removed = 0;
      let foundGroup = false;
      await updateDB((current) => {
        removed = 0;
        foundGroup = false;
        const nextGroups = current.groups.map((group) => {
          if (group.id !== groupId) return group;
          foundGroup = true;

          const keptLinks = group.links.filter(
            (link) => !removals.has(link.id),
          );

          removed = group.links.length - keptLinks.length;
          return { ...group, links: [...newLinks, ...keptLinks] };
        });
        if (!foundGroup) return current;
        return { ...current, groups: nextGroups };
      });

      if (!foundGroup) {
        await showToast({
          style: Toast.Style.Failure,
          title: "Group not found",
        });
        return undefined;
      }

      return { removed, added: newLinks.length };
    } catch (error) {
      await showToast({
        style: Toast.Style.Failure,
        title: "Failed to edit links",
        message: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  return {
    db,
    isLoading,
    syncStatus,
    groups: db.groups,
    addGroup,
    deleteGroup,
    updateGroup,
    updateGroupBrowser,
    addLink,
    addLinks,
    deleteLink,
    editLink,
    editLinks,
    getGroup,
    importData,
  };
}
