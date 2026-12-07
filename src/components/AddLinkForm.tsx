import {
  Action,
  ActionPanel,
  Form,
  showToast,
  Toast,
  useNavigation,
} from "@raycast/api";
import type { LinkItem } from "../lib/types";

type AddLinkFormProps = {
  link?: LinkItem;
  onSave: (title: string, url: string) => Promise<boolean>;
};

export default function AddLinkForm({ link, onSave }: AddLinkFormProps) {
  const { pop } = useNavigation();

  return (
    <Form
      actions={
        <ActionPanel>
          <Action.SubmitForm
            title={link ? "Save Link" : "Add Link"}
            onSubmit={async (values) => {
              const title = (values.title ?? "").trim();
              const url = (values.url ?? "").trim();
              if (!title || !url) {
                await showToast({
                  style: Toast.Style.Failure,
                  title: "Title and URL are required",
                });
                return;
              }

              if (await onSave(title, url)) {
                pop();
              }
            }}
          />
        </ActionPanel>
      }
    >
      <Form.TextField
        id="title"
        title="Title"
        defaultValue={link?.title}
        placeholder="e.g. GitHub"
        autoFocus
      />
      <Form.TextField
        id="url"
        title="URL"
        defaultValue={link?.url}
        placeholder="https://…"
      />
    </Form>
  );
}
