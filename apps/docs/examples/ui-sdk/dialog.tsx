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

const ShareDialog = () => (
  <Dialog>
    <DialogTrigger>Share</DialogTrigger>
    <DialogBackdrop />
    <DialogContent>
      <div data-slot="stack">
        <DialogTitle>Share this page</DialogTitle>
        <DialogDescription>
          Choose what people with the link can do.
        </DialogDescription>
      </div>
      <Select defaultValue="view">
        <SelectLabel>Access</SelectLabel>
        <SelectTrigger>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="view">Can view</SelectItem>
          <SelectItem value="comment">Can comment</SelectItem>
          <SelectItem value="edit">Can edit</SelectItem>
        </SelectContent>
      </Select>
      <div data-slot="row">
        <DialogClose>Cancel</DialogClose>
        <DialogClose data-variant="solid">Copy link</DialogClose>
      </div>
    </DialogContent>
  </Dialog>
);

export default ShareDialog;
