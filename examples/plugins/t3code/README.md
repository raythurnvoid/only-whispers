# T3 Code plugin

Say something with your agent hotkey. The text goes to one chat in T3 Code, in "No project".

## Set up

1. Copy this folder to the Only Whispers plugins folder.
2. Make the file `data/settings.json` in it. It names the account and model for new chats:

   ```json
   { "provider": "claudeAgent", "model": "claude-opus-5-6" }
   ```

   To find the two names, copy the id of a chat that already uses them and run
   `~/.t3/bin/t3 thread configure <chat id>`. It prints `account/model`. In PowerShell on Windows:
   `& "$HOME\.t3\bin\t3.cmd" thread configure <chat id>`.

3. Settings > Plugins > Turn on. Then pick a hotkey.

## Good to know

- The file counts for new chats. A chat keeps its own account and model. For a new one, archive the chat in T3 Code.
- What the agent may do is your T3 Code setting for new chats. You can change it in T3 Code, also for this chat only.
- While the agent works, a new message waits for its turn. To stop the agent, use Stop in T3 Code.
- When the agent fails, for example without internet, the error is in the chat. Messages that wait stay there and go on after your next message.
