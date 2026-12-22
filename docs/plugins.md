# Write a plugin

Only Whispers is a dictation app: you press a hotkey, speak, and it types the text for you. A plugin gets its own hotkey. What you say with that hotkey goes to the plugin instead of the text field, and the plugin decides what to do with it.

A plugin is a folder with a small manifest and a JavaScript file. There is nothing to build.

## Your first plugin

1. In Only Whispers, open **Settings > Plugins** and click **Open plugins folder**.
2. Make a folder there, for example `word-count`, with these two files.

   `only-whispers-plugin.json`

   ```json
   {
     "api": 1,
     "name": "Word count",
     "main": "plugin.mjs",
     "hotkeys": [{ "id": "count", "title": "Count my words", "type": "dictation" }]
   }
   ```

   `plugin.mjs`

   ```js
   export default function (app) {
     return {
       async onDictation({ hotkey, text }) {
         return `${text.split(/\s+/).length} words`;
       },
     };
   }
   ```

3. Go back to Settings. Click **Turn on** and confirm.
4. Pick a key for "Count my words".
5. Press that key and speak. The small bar at the bottom of the screen shows `WORD COUNT` while you speak, and then your answer, such as `7 words`.

[`examples/plugins/t3code`](../examples/plugins/t3code) is a complete plugin. It sends what you say to an agent chat in T3 Code.

## The manifest

`only-whispers-plugin.json` must have these fields:

| Field     | Rule                                                                                  |
| --------- | ------------------------------------------------------------------------------------- |
| `api`     | The plugin API you need. Today there is only `1`                                      |
| `name`    | 1 to 30 characters on one line. Settings, the pill and messages show it               |
| `main`    | Your JavaScript file, inside the plugin folder. `.mjs` is an ES module                |
| `hotkeys` | A list. Each hotkey has an `id`, a `title` for Settings, and the `type` `"dictation"` |

The folder name and each hotkey `id` can only have `a-z`, `0-9` and `-`. You cannot set a key in the manifest: the user picks it.

## The API

The main file exports one function. The app calls it once, when the plugin starts. It can be `async`.

`app.dataDir` is the full path of the folder `data` in your plugin folder. The app makes it for you.

The function returns an object with `onDictation`. The app calls it once for each finished dictation:

- `text` is what the user said, after the usual cleanup.
- `hotkey` is the `id` of the hotkey, for a plugin that has more than one.
- **Return a short text** to show it for a second, at most 40 characters. Return nothing and the app shows "is done".
- **Throw an error** when something went wrong: `throw new Error("The server is not running.")`. The user sees your message, at most 200 characters, and where to find the text.

An error in the exported function itself, at the start, keeps the plugin off, and Settings shows the message. Use this when something is missing that the user must set up first.

## Good to know

- **The text is never lost.** Before the plugin gets it, the app copies it to the clipboard and saves it in Home, if the user keeps a history.
- **Write only in `app.dataDir`.** Any other new or changed file in the plugin folder turns the plugin off, until the user turns it on again. Only `data`, `.git` and `node_modules` are not checked.
- **When you change your code,** go back to Settings. The plugin shows "Files changed". Turn it on again to load the new code.
- **`console.log` and errors** go to `data/plugin.log`. It starts empty each time the plugin starts.
- **Time limits:** 10 seconds to start and 60 seconds for each dictation. After that the app stops the plugin, with the programs it started.
- **One at a time.** Dictations come in the order they were said. The next one waits until the last one is done.
- **The plugin keeps running** while the app is open, so variables keep their values. After a crash, the next dictation starts it again. Save what must stay in `app.dataDir`.
- **Settings of your own:** read a file such as `data/settings.json`, and say in your README what to write in it.
- **Node.js:** the plugin runs in its own process, with the Node.js inside the app (version 24). All built-in modules work, also `fetch`. The app does not install packages, so put `node_modules` in your folder if you need any.
- **Environment:** the plugin gets the usual system variables, such as `PATH` and the home folder, but no other variables and none of the app's keys. On macOS the `PATH` of an app is short, so start other programs with their full path.

## Safety

A plugin is not in a sandbox. It runs with the user's account: it can read and change files, use the internet and start programs. The app says so before each Turn on. So only turn on a plugin when you trust its author, and tell the users of your plugin what it does with their text.

A plugin gets only the text said with its own hotkeys. The app does not give it other dictations, the history, the Dictionary or the settings.
