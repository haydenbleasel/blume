import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from "@ui-sdk/react/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@ui-sdk/react/select";

/**
 * A UI SDK React dialog with a select inside, styled only by UI SDK's
 * default look and Blume's theme bridge. The sandbox renders it as an
 * island (registered in `components.ts`) and as an example
 * (`examples/ui-sdk/invite.tsx`).
 */
export const InviteDialog = () => (
  <Dialog>
    <DialogTrigger>Invite a teammate</DialogTrigger>
    <DialogBackdrop />
    <DialogContent>
      <div data-slot="stack">
        <DialogTitle>Invite a teammate</DialogTitle>
        <DialogDescription>
          They get an email with a link to this workspace.
        </DialogDescription>
      </div>
      <Select defaultValue="viewer">
        <SelectLabel>Role</SelectLabel>
        <SelectTrigger>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="viewer">Viewer</SelectItem>
          <SelectItem value="editor">Editor</SelectItem>
          <SelectItem value="admin">Admin</SelectItem>
        </SelectContent>
      </Select>
      <div data-slot="row">
        <DialogClose>Cancel</DialogClose>
        <DialogClose data-variant="solid">Send invite</DialogClose>
      </div>
    </DialogContent>
  </Dialog>
);
