# T3 Code plugin

Say something with your agent hotkey. The text goes to a chat in T3 Code, and to the clipboard. Only Whispers puts this folder in your plugins folder, so there is nothing to install.

## Set up

1. Settings > Plugins > T3 Code > Turn on.
2. Pick the account and model for new chats. The list has the ones that your "No project" chats already use.
3. Pick a hotkey for "Talk to the agent" and one for "Next chat". For Next chat, take a key that you use for nothing else: on Windows and Linux, it also works while Shift, Ctrl, Alt or Win is held down.

## Use it

- The pill names the chat that gets your words. Press Next chat to go to another one, also while you speak. The words go to the chat that the pill shows when you stop speaking.
- The last stop is always "New chat". Your first words there make a new chat in "No project", and they become its name.
- The name has only plain letters and digits. Words in another alphabet, for example Russian, give the name "Voice chat". You can rename the chat in T3 Code. The new name is here after you open the page of the plugin.
- You can add a chat from T3 Code to the list. For a chat in another project, paste its link ("Copy link" in the menu of the chat). Archived chats and the chats of helper agents cannot be added.

## Good to know

- The first words of a new chat are also on the command line of `t3`, as plain letters and digits. Programs that log command lines can see them. The rest of what you say is never there.
- A chat keeps its own account and model.
- What the agent may do is your T3 Code setting for new chats. You can change it in T3 Code, also for one chat only.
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
