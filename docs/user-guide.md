# User guide

**Everything in AAA, screen by screen.** Not set up yet? Start with [install.md](install.md).

![A chat on the desktop: the chat list, a finished reply, and the Steps pane with a Decision, a Heads-up and Steps](images/desktop-chat.png)

**One app on every device; only the layout changes with the screen.**

| Screen | Layout |
|---|---|
| Desktop, or iPad in landscape | Three columns: the chat list on the left, the chat in the middle, the Steps pane on the right. Drag a column's inner edge to resize it; double-tap the edge to reset it |
| Phone, or iPad in portrait | One column. The open-chats grid button (top left) switches chats, and the panel button (top right) opens Steps |

Whatever you do on one device, such as opening, closing, pinning, reordering or answering,
shows on the others within a few seconds.

## Chats

**A chat is a Claude Code conversation, running on your computer, in your workspace.**

<img src="images/phone-chat.png" width="300" alt="A chat on a phone, with the model, effort and permission chips under the message box">

- **Start one:** **New chat**, type in the message box, and send.
- **Sending:**
  - With a desktop or hardware keyboard, **Return** adds a line, and **Shift+Return** or
    **Ctrl/Cmd+Return** sends.
  - On a touch keyboard, use the send button.
- **Steer mid-turn:** send a message while Claude works, and it changes course. The stop
  button ends the turn.
- **Per-chat settings:** the chips under the message box set the **model**, **effort** and
  **permission mode**. They follow the chat to every device.
- **`/` and `@`:** `/` lists Claude Code's commands, and `@` finds a file or folder in your
  workspace.
- **Close the app mid-reply, and nothing is lost.** The turn keeps running on your computer,
  and the reply is waiting when you come back.
- **Context:** the **% context** link in the header shows how full the conversation is.
  From there, continue in a fresh chat with a handover, save a handover, or branch the chat.
- **In the terminal:** every chat is an ordinary Claude Code session, so
  `claude --resume <id>` picks it up there.

**The Chats hub** (**Chats** in the sidebar) lists every chat, grouped as **Open**,
**Pinned** and then by date, with search. Archive a chat to hide it; **Show archived**
brings it back.

## Permission prompts and questions

**When Claude needs your approval, or asks you to choose, a card appears.**

![A permission prompt in a chat: Allow once, Always or Deny](images/desktop-permission.png)

- **Approve:** **Allow once**, **Always** (for this kind of action, in this chat) or **Deny**.
- **Questions:** tap an option, or type your own answer.
- **Answer anywhere:** in the chat, in the **Inbox**, or from a notification if you've
  switched them on.
- **Timing:** a prompt waits 10 minutes, then it's denied. The permission mode chip decides
  how often you're asked.

## Projects and threads

**A project keeps a long piece of work in order.** Its chats form a **chain**, Part 1,
Part 2 and so on, and every chat reads the project's brief (`CLAUDE.md`) in its own folder.

![A project page: its status, the chain of parts newest first, and a one-off chat](images/desktop-project.png)

- **Switch it on:** **Settings**, **Projects**. It's off by default.
- **The project page** shows the chain, newest first, with each part's last reply.
  **New chat in chain** starts the next part, **Fresh** or **with a handover** from the
  last.
- **One-off chats** get the brief but stay out of the chain. They suit questions and
  tangents.
- **Manage it** from **⋯** on the project page: rename, link an existing folder, merge, set
  a status (On track, At risk, Off track, On hold, Complete), archive or remove.
- **Steps are shared** by every chat in the project, so the next part picks up where the
  last left off.

## Steps, Decisions and Heads-up

**The pane beside every chat holds what the agent needs from you.** Claude writes it; you
act on it.

<img src="images/phone-decision.png" width="300" alt="A Decision on a phone, with the recommended option first">

| List | What it holds | What you do |
|---|---|---|
| **Decisions** | Choices only you can make, with options and Claude's recommendation | Tap an option, or **Let me answer in my own words**. Claude acts on it with your next message, or straight away with **Tell Claude now** |
| **Heads-up** | What you should know but needn't act on, such as a risk or a side effect | **Got it** folds it away |
| **Steps** | What you have to do yourself, often with a command to copy | Tick each one when it's done |

- **Filter bar:** **All**, **Decisions**, **Heads-up** and **Steps**, each with a count.
  A count lights up when something in it is new.
- **A ticked step is yours.** Claude can't change it. It amends the steps you haven't done,
  and adds new ones after them.
- **Changed your mind?** **Reopen** a decided card.
- **Where it's kept:** as Markdown in the app's storage, one list per project or per
  one-off chat.

## Inbox

**One place for everything waiting on you, from every chat.**

![The Inbox: a permission prompt and a Decision waiting](images/desktop-inbox.png)

- **Waiting on you:** questions and permission prompts, answered in place.
- **Decisions:** open decisions from every project.
- **Unread replies:** chats that finished while you were away.

The badge beside **Inbox** counts them.

## Notifications

**A push notification when a turn finishes, needs your permission, asks a question, or
fails.**

- **Switch on:** **Settings**, **Notifications**, **Enable**, then **Send test**.
- **Choose which:** the **Notify me when** switches.
- **Quiet:** **Mute** for 1, 4 or 8 hours or until you unmute, or set **Quiet hours**.
- **Where it works:** iPhone and iPad on iOS 16.4 or later, launched from the Home Screen.
  Desktop browsers with Web Push should work too, but this release is only checked on iOS.

## Files

**Your workspace, from any device:** **⋯**, **Files**.

![The Files view of a project folder](images/desktop-files.png)

- Browse folders, upload a file, and download a file or a whole folder as a zip.
- **Attach** (the **+** in the message box) uploads a file and references it in your message.

## Agents

**The health of the scheduled agents you run on that computer**: healthy, overdue or
paused, with their recent runs.

It appears only when `AAA_AGENTS_FILE` is set. See [configuration.md](configuration.md#scheduled-agents-optional).

## Settings

| Section | What's there |
|---|---|
| **New chats** | **Run as agent**: start new chats under one of your agent definitions |
| **Projects** | The on and off switch, and the projects and archive folders |
| **Appearance** | The font for Claude's replies, and scrolling to a reply when it finishes |
| **Status signals** | How the app shows that Claude is working or waiting |
| **Notifications** | As above |
| **Usage** | Your plan's 5-hour and weekly usage windows |
| **Access** | **Sign out** of this device. Shown only with the password sign-in |
| **Developer** | Build, live-sync and environment details, and **Run check**, which runs `claude doctor` |
