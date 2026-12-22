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
5. Use that key like your normal dictation key: hold it while you speak, or press it to start and press it again to stop. The pill, the small bar at the bottom of the screen, shows `WORD COUNT is listening` while you speak. Then it shows your answer: `WORD COUNT 7 words`.

[`examples/plugins/t3code`](../examples/plugins/t3code) is a complete plugin. It sends what you say to an agent chat in T3 Code.

## The manifest

`only-whispers-plugin.json` must have these fields:

| Field     | Rule                                                                                                            |
| --------- | --------------------------------------------------------------------------------------------------------------- |
| `api`     | The plugin API you need. Today there is only `1`                                                                |
| `name`    | 1 to 30 characters on one line. Settings, the pill and messages show it                                         |
| `main`    | Your JavaScript file, inside the plugin folder. Use an ES module that ends in `.mjs`                            |
| `hotkeys` | A list. Each hotkey has an `id`, a `title` for Settings (cut after 60 characters), and the `type` `"dictation"` |

The folder name and each hotkey `id` can only have `a-z`, `0-9` and `-`. You cannot set a key in the manifest: the user picks it.

## The API

The main file has one function as its default export. The app calls it once each time the plugin starts: at Turn on, when the app opens, and after a crash. It can be `async`.

`app.dataDir` is the full path of the folder `data` in your plugin folder. The app makes it before it calls your function.

The function returns an object with `onDictation`. The app calls it once for each finished dictation:

- `text` is what the user said, after the usual cleanup. It is never empty and can have more than one line.
- `hotkey` is the `id` of the hotkey, for a plugin that has more than one.
- **Return a short text** to show it on the pill for a second. It is cut after 40 characters. The pill has one short line for the name and the text, with room for about 30 characters together, so keep both short. Return nothing and the pill shows `WORD COUNT is done`.
- **Throw an error** when something went wrong: `throw new Error("The server is not running.")`. The user sees your message, cut after 200 characters, and where to find the text.

An error in the exported function itself stops the start of the plugin, and Settings shows the message. Use this when something is missing that the user must set up first. After Turn on, the plugin stays off. When the app opens, it stays on, and the next press of its hotkey starts it again.

## Good to know

- **The user keeps the text.** Before the plugin gets it, the app copies it to the clipboard and saves it in the history (the page Home).
- **In your plugin folder, write only in `app.dataDir`.** Any other new or changed file there turns the plugin off, until the user turns it on again. Only `data`, `.git`, `node_modules`, `.DS_Store`, `Thumbs.db` and `desktop.ini` are not checked. Files in other places on the computer do not matter.
- **`data` stays** when the plugin is turned off or gets new code. The app never deletes it.
- **When you change your code,** go back to Settings. The plugin shows "Files changed". Turn it on again to load the new code.
- **`console.log` and errors** go to `data/plugin.log`. It starts empty each time the plugin starts.
- **Time limits:** 10 seconds to start and 60 seconds for each dictation. After that the app ends the process of the plugin, with the programs it started. The plugin stays on, and the next dictation starts it again. Only at Turn on, a plugin that needs more than 10 seconds stays off.
- **One at a time.** Dictations come in the order they were said. The next one waits until the last one is done, also after a crash.
- **The plugin keeps running** while the app is open, so variables keep their values. After a crash, the next dictation starts it again. Save what must stay in `app.dataDir`.
- **Settings of your own:** read a file such as `data/settings.json`, and say in your README what to write in it.
- **Node.js:** the plugin runs in its own process, with the Node.js inside the app (version 24). All built-in modules work, also `fetch`. The app does not install packages, so put `node_modules` in your folder if you need any.
- **Environment:** the plugin gets the usual system variables, such as `PATH` and the home folder, but no other variables and none of the app's keys. On macOS the `PATH` of an app is short, so start other programs with their full path.

## Safety

A plugin is not in a sandbox. It runs with the user's account: it can read and change files, use the internet and the microphone, and start programs. The app says so before each Turn on. So only turn on a plugin when you trust its author, and tell the users of your plugin what it does with their text.

A plugin gets only the text said with its own hotkeys. The app does not give it other dictations, the history, the user's word list or the settings.
