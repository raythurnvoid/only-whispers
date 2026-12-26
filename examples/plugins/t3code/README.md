# T3 Code plugin

Say something with your agent hotkey. The text goes to the chat in T3 Code that you picked, and to the clipboard. Only Whispers puts this folder in your plugins folder, so there is nothing to install.

## Set up

You do this once, before you speak. Without a picked chat, your hotkey records nothing, and the pill says "Pick one in Settings".

1. Settings > Plugins > T3 Code > Turn on.
2. Add one of your existing T3 Code chats. This also picks it. Click the field to see your chats in "No project". For a chat in another project, paste its link ("Copy link" in the menu of the chat): T3 Code gives this plugin no list of your projects.
3. Pick a hotkey for "Talk to the agent" and one for "Next chat". For Next chat, take a key that you use for nothing else: on Windows and Linux, it also works while Shift, Ctrl, Alt or Win is held down. On macOS with Hold on, take a mouse button or a right-side modifier (such as Right Option): another key can do nothing while you hold your hotkey, and while you hold Fn it can cancel the recording.

## Use it

- The recording starts at once, and the pill names the chat that gets your words. A change in Settings while you speak counts for the next recording.
- With more than one chat, Next chat goes to the next one on your list. While you speak, it also moves this recording. The words go to the chat that the pill shows when you stop speaking.
- Only you pick the chat. After you take the picked chat off the list, click another one in Settings. Next chat cannot do this.
- When the picked chat was deleted or archived in T3 Code, your words go to no other chat. A message says so, and where to find your words.
- The plugin makes no chats. Make a new one in T3 Code, then add it here.
- Archived chats and the chats of helper agents cannot be added.
- When you rename a "No project" chat in T3 Code, the new name is here after you open the page of the plugin. For a chat in another project, paste its link again.

## Good to know

- A chat keeps its own account, model and permissions. You change them in T3 Code.
- While the agent works, a new message waits for its turn. To stop the agent, use Stop in T3 Code.
- When the agent fails, for example without internet, the error is in the chat. Messages that wait stay there and go on after your next message.

## Make your own plugin from this folder

1. Copy the folder, next to this one, and give the copy a new name, for example `my-plugin`. Delete `data` in the copy: it has your chats.
2. Change `name` in `only-whispers-plugin.json`.
3. Settings > Plugins: turn on your plugin and pick its hotkeys. It works next to this one, with its own data.

The files:

- `only-whispers-plugin.json` has the name and the hotkeys.
- `plugin.mjs` gets what you say.
- `page.html` is what Settings shows. A plugin can also have no page.

[Write a plugin](https://github.com/raythurnvoid/only-whispers/blob/main/docs/plugins.md) has the smallest plugin, all rules, and how to get the original of this folder back.
