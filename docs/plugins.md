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

## Start from the T3 Code plugin

The folder `t3code` in your plugins folder is a complete plugin that comes with the app ([the same files on GitHub](../examples/plugins/t3code)). It sends what you say to your agent chats in T3 Code, and it uses everything on this page.

To make your own plugin from it, copy the folder and give the copy a new name, for example `my-plugin`. Delete `data` in the copy, change `name` in `only-whispers-plugin.json`, and turn it on in Settings. Both plugins work next to each other, each with its own hotkeys and data.

Change the copy, not `t3code`: updates of the app bring new files for `t3code` only while its files are the original ones. The app never writes over your changes. If you already had a folder `t3code` of your own, the app's one is `app-t3code`.

To get the original back:

1. Quit Only Whispers (right-click its icon in the tray or menu bar).
2. Delete or rename the folder `t3code`. Its chats are in `data`, so keep that folder if you want them.
3. Open Only Whispers. It writes the folder again, turned off. Put your `data` back in, then turn it on in Settings.

## The manifest

`only-whispers-plugin.json` must have these fields:

| Field     | Rule                                                                                                            |
| --------- | --------------------------------------------------------------------------------------------------------------- |
| `api`     | The API you need: `1`, `2` for [places or a page](#more-than-one-place), `3` for [`null`](#targets) or `pick`   |
| `name`    | 1 to 30 characters on one line. Settings, the pill and messages show it                                         |
| `main`    | Your JavaScript file, inside the plugin folder. Use an ES module that ends in `.mjs`                            |
| `hotkeys` | A list. Each hotkey has an `id`, a `title` for Settings (cut after 60 characters), and the `type` `"dictation"` |

It can also have a `description`, one line for Settings (cut after 80 characters), and a [`page`](#a-page-in-settings). A hotkey can also have the `type` [`"next-target"`](#targets).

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

## More than one place

Your plugin can send text to more than one place, for example to a list or a chat. A second hotkey goes to the next place, and the pill shows its name. With a page of your own, the user can also pick and add places in Settings.

This plugin keeps two lists and lets the user add more.

`only-whispers-plugin.json`

```json
{
  "api": 2,
  "name": "Notes",
  "description": "Save what you say to a list.",
  "main": "plugin.mjs",
  "page": "page.html",
  "hotkeys": [
    { "id": "add", "title": "Add to the list", "type": "dictation" },
    { "id": "next", "title": "Next list", "type": "next-target" }
  ]
}
```

`plugin.mjs`

```js
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export default function (app) {
  const file = join(app.dataDir, "lists.json");
  const lists = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : ["Shopping", "Work"];
  const show = (chosen) =>
    app.setTargets(
      lists.map((name) => ({ id: name, name })),
      chosen
    );
  show();

  return {
    async onDictation({ text, target }) {
      appendFileSync(join(app.dataDir, "notes.txt"), `${target}: ${text}\n`);
      return "Saved";
    },
    async onPage({ name }) {
      if (!name.trim() || lists.includes(name)) throw new Error("Type a new name.");
      lists.push(name);
      writeFileSync(file, JSON.stringify(lists));
      show(name);
    },
  };
}
```

`page.html`

```html
<div id="lists"></div>
<input id="field" aria-label="New list" placeholder="New list" />
<button id="add">Add</button>
<p id="problem"></p>

<script>
  const [lists, field, add, problem] = ["lists", "field", "add", "problem"].map((id) =>
    document.getElementById(id)
  );

  plugin.onTargets(({ targets, chosen }) => {
    lists.replaceChildren(
      ...targets.map(({ id, name }) => {
        const button = document.createElement("button");
        button.textContent = id === chosen ? `✓ ${name}` : name;
        button.onclick = () => plugin.choose(id);
        return button;
      })
    );
  });

  add.onclick = async () => {
    problem.textContent = "";
    try {
      await plugin.call({ name: field.value });
      field.value = "";
    } catch (error) {
      problem.textContent = error.message;
    }
  };
</script>
```

### Targets

The app calls these places targets.

- **`app.setTargets(targets, chosen)`** gives the app the whole list, in the order of the hotkey. Each target has an `id`, a text of your own, and a `name` for the pill (cut after 80 characters). It throws when one of them is empty or two targets have the same `id`, so check what the user types first. Call it again after each change. With an empty list, the pill shows `Nothing picked`.
- **`chosen`** is the `id` to go to now. Leave it out and the app keeps the picked one. If that one is gone, the app goes to the one that is now at its place in the list.
- **`null` as `chosen`** (`api` 3) also keeps the picked one, but the app never picks another one by itself. When the picked one is gone, or nothing was picked yet, the hotkeys record nothing, and the pill shows `Pick one in Settings`. Use it when a text must never go to a wrong place. The user makes this pick on your [page](#a-page-in-settings), so you need one: the "next" key cannot do it. On the page, `chosen` is then `undefined`.
- **The app keeps the list** and the picked target, also when it is closed. Switching works while your plugin is busy, and no code of yours runs.
- **`onDictation`** gets `target`, the `id` that was picked when the user started to speak. The "next" key changes it until the user stops. A pick in Settings or a new list during the recording counts for the next one. The target can be gone from your list when the text arrives, so check it when that matters.
- **The hotkey** has the type `"next-target"`. After the last target comes the first one. The user picks its key too.
- On Windows and Linux, the "next" key also works while Shift, Ctrl, Alt or Win is held down.
- On macOS with Hold on, the best "next" key is a mouse button or a right-side modifier (such as Right Option). Another key can do nothing while the user holds a hotkey, and while Fn is held it can cancel the recording.

### A page in Settings

`page` is one HTML file in your plugin folder. While the plugin is on, Settings shows it above the hotkeys.

- Write only what goes in the page: the elements, a `<style>` and a `<script>`. The app adds the rest.
- **It looks like the app.** The page has the font of the app, and simple buttons and fields. For your own styles, use the colors `var(--color-foreground)`, `--color-muted-foreground`, `--color-border`, `--color-border-hover`, `--color-input`, `--color-primary` and `--color-destructive`. They fit the light and the dark theme. The `<html>` element has the class `dark` in the dark theme, and the language of the app in `lang`.
- **`plugin.onTargets(listener)`** calls your function with `{ targets, chosen }` now and at each change.
- **`plugin.choose(id)`** picks a target.
- **`plugin.call(message)`** runs `onPage(message)` in your plugin and gives its answer. When `onPage` throws, the call throws an error with the same text (cut after 200 characters). Messages and answers can have what JSON can have. After 30 seconds without an answer the call throws too, but your plugin keeps running.
- **`pick` in the answer of `onPage`** (`api` 3) picks the target with this `id`, for example `{ pick: "shopping" }` for a list that the user just added. It counts from the moment of the call. So when the user picks another target before your answer, that one stays. It also works when the user closes Settings before your answer.
- `onPage` runs at once, also while `onDictation` runs. This is different from dictations, which come one at a time.
- **Keep everything in the plugin.** The page starts again each time the user opens Settings, or changes the theme or the language. It has no storage of its own.
- **The page is as high as its content.** Do not use a height in `vh`: it grows with the page, without an end.
- **The page cannot load files or websites,** also no images, fonts or scripts. Put them in the file, images as `data:` addresses. Links, `alert()` and `confirm()` do nothing. Your plugin can do what the page cannot: it gets data from the internet and opens a website in the browser.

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

A plugin is not in a sandbox. It runs with the user's account: it can read and change files, use the internet and the microphone, and start programs. The app says so before each Turn on, but not for its own T3 Code plugin while the files are the original ones. So only turn on a plugin when you trust its author, and tell the users of your plugin what it does with their text. The page of a plugin cannot load files or websites, but this is no protection: the plugin's own code has full internet access.

A plugin gets only the text said with its own hotkeys. The app does not give it other dictations, the history, the user's word list or the settings.
