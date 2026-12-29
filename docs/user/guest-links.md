# Guest links

Share one thread with a teammate in their browser. They see messages and agent activity live. Each message they propose waits for your approval.

## Share a thread

Enable **Settings → Labs → Guest links** on the host. Open the thread menu or command palette, or long-press the thread on mobile, and choose **Share with guest**.

- **Dev Tunnels** requires the Microsoft Dev Tunnels CLI on the host, signed in with a work account. Only members of that tenant can request access. The host creates a separate tunnel for this thread.
- **T3 Connect**, when available, requires a [linked host](./remote-access.md). The guest can join without signing in or exchanging a code.

Choose **Create link** and send the link privately to one person. Keep the host running. The link works in one browser for up to 24 hours. A new link replaces the previous one.

### Approve a Dev Tunnels guest

1. Ask your guest to open the link, sign in with their work account, and choose **Request access**. If sign-in removes the invitation, they can paste the original link into the page.
2. Have the guest send you the displayed code through a channel where you know who they are. The code identifies a browser request. It doesn't verify an individual email address.
3. Enter the code in **Share with guest** and choose **Approve**. You can reopen the dialog if you closed it. Ask your guest to choose **Continue after approval** in the same tab.

If you don't recognize a request, choose **Stop sharing**. If the guest closes the waiting tab, or the host or tunnel restarts, create a new link.

## Manage access and messages

Guest messages appear at the end of the thread (**Request** in the sidebar). Choose **Send** to run a normal turn in the thread's current permission mode, or **Dismiss**. Review text and files first.

Choose **Stop sharing** in the thread to revoke access. To see every thread a machine shares, open **Settings → Sharing & access** and pick the machine (on mobile: **Settings → Environments**, then the machine). **Shared threads** lists each link that has not expired, used or not, with its own **Stop sharing**. Archiving the thread or creating a new link also ends the share. Turning off Guest links pauses access on that machine.

## What guests can see and attach

- **Visible**: Thread messages, files, agent replies, images, reasoning, plans, questions, and command output. Anything the agent printed is visible—only share threads you're comfortable exposing.
- **Restricted**: No diffs, file browser, model switching, forking, reverting, or answering approvals/questions.
- **Attachments**: Up to 4 files (10 MB total) per message (PNG, JPEG, GIF, WebP images + other files), up to 20 MB total across pending unapproved messages. Dismissing or ending the link deletes pending files.
