import { defineComponents } from "blume";

import { InviteDialog } from "./components/invite-dialog";

// MDX components every sandbox page can use. `InviteDialog` is a UI SDK React
// island (see content/docs/ui-sdk-react.mdx).
export default defineComponents({
  mdx: {
    InviteDialog: { client: "visible", component: InviteDialog },
  },
});
