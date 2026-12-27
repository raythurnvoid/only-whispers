const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { installInteractiveDom } = require("../lib/interactiveDom");

const PIXEL = {
  id: "a1",
  name: "Pixel",
  addedAt: "2026-12-24T10:00:00.000Z",
  generation: "first",
};
const OTHER = {
  id: "b2",
  name: "Other phone",
  addedAt: "2026-12-24T11:00:00.000Z",
  generation: "other",
};

test("Settings turns the phone feature on, pairs with a code and removes phones", async (t) => {
  let root = null;
  t.after(() => root && React.act(async () => root.unmount())); // first: before globals go
  let state = { enabled: false, problem: null, phones: [] };
  let onChange = null;
  let onHidden = null;
  let showNear = null;
  let showImport = null;
  const approvalRead = Promise.withResolvers();
  const api = {
    onControlPanelHidden: (callback) => {
      onHidden = callback;
      return () => (onHidden = null);
    },
    getPhoneDictation: async () => state,
    getPhoneImport: () => approvalRead.promise,
    answerPhoneImport: t.mock.fn(async () => true),
    onPhoneImportChanged: (callback) => {
      showImport = (value) => React.act(async () => callback(value));
      return () => (showImport = null);
    },
    setPhoneDictationEnabled: t.mock.fn(async (enabled) => change({ enabled })),
    allowPhoneInFirewall: t.mock.fn(async () => change({ problem: null })),
    removePhone: t.mock.fn(async (id) =>
      change({ phones: state.phones.filter((phone) => phone.id !== id) })
    ),
    startPhonePairing: t.mock.fn(async () => ({
      image: `data:code-${api.startPhonePairing.mock.callCount()}`,
      until: Date.now() + 5 * 60_000,
    })),
    stopPhonePairing: t.mock.fn(async () => {}),
    answerPhoneDigits: t.mock.fn(async () => {}),
    onPhoneNearChanged: (callback) => {
      showNear = (state) => React.act(async () => callback(state));
      return () => {};
    },
    onPhoneDictationChanged: (callback) => {
      onChange = callback;
      return () => (onChange = null);
    },
  };
  const change = (values) => {
    state = { ...state, ...values };
    onChange(state);
  };
  installBrowserGlobals(t, { window: { electronAPI: api } });
  const vite = await createRendererServer(t, {
    cachePrefix: "only-whispers-phone-section-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `
        const t = (key, values) => [key, ...Object.values(values || {})].join(" ").trim();
        export const useTranslation = () => ({ t, i18n: { language: "en-US" } });
      `,
    },
  });
  const { default: PhoneSection } = await vite.ssrLoadModule(
    "/components/settings/PhoneSection.tsx"
  );
  const container = installInteractiveDom(t);
  root = createRoot(container);
  await React.act(async () => root.render(React.createElement(PhoneSection)));
  const buttons = () => container.querySelectorAll("button");
  const toggle = () => buttons()[0];
  const click = (button) =>
    React.act(async () => button.dispatchEvent({ type: "click", bubbles: true }));
  const press = (label) => {
    const button = buttons().find((item) => item.textContent === label);
    assert.ok(button, label);
    return click(button);
  };
  const codes = () => container.querySelectorAll("img").map((image) => image.getAttribute("src"));
  // True when the code was stopped since the last call.
  const isStopped = () => {
    const count = api.stopPhonePairing.mock.callCount();
    api.stopPhonePairing.mock.resetCalls();
    return count > 0;
  };

  await t.test("it is off, and there is nothing to pair", () => {
    assert.equal(toggle().getAttribute("aria-checked"), "false");
    assert.equal(buttons().length, 1);
  });

  await t.test("on: a phone pairs with the code, and then the code goes", async () => {
    await click(toggle());
    assert.deepEqual(api.setPhoneDictationEnabled.mock.calls[0].arguments, [true]);
    assert.match(container.textContent, /phone\.none/);
    await press("phone.pair");
    assert.deepEqual(codes(), ["data:code-0"]);
    assert.match(container.textContent, /phone\.pairEffect/);
    assert.equal(isStopped(), false);
    await React.act(async () => change({ phones: [PIXEL] }));
    assert.deepEqual(codes(), []);
    assert.equal(isStopped(), true);
    assert.match(container.textContent, /Pixel/);
    assert.match(container.textContent, /phone\.added 12\/24\/2026/);
  });

  await t.test("Cancel and Turn off stop the code", async () => {
    await press("phone.pair");
    assert.match(container.textContent, /phone\.scan/);
    await press("common.cancel");
    assert.deepEqual(codes(), []);
    assert.equal(isStopped(), true);
    await press("phone.pair");
    await click(toggle());
    assert.equal(isStopped(), true);
    await click(toggle());
    assert.deepEqual(codes(), [], "no old code after the next Turn on");
  });

  await t.test(
    "closing the window to the tray stops the code, also one that comes later",
    async () => {
      await press("phone.pair");
      isStopped();
      await React.act(async () => onHidden());
      assert.deepEqual(codes(), []);
      assert.equal(isStopped(), true);

      const { promise, resolve } = Promise.withResolvers();
      api.startPhonePairing.mock.mockImplementationOnce(() => promise);
      await press("phone.pair");
      await React.act(async () => onHidden());
      assert.equal(isStopped(), false, "there is no code yet");
      await React.act(async () => resolve({ image: "data:late", until: Date.now() + 1000 }));
      assert.deepEqual(codes(), []);
      assert.equal(isStopped(), true);
    }
  );

  await t.test("an old code goes, and a new one comes with one click", async () => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    await press("phone.pair");
    await React.act(async () => t.mock.timers.tick(5 * 60_000));
    assert.deepEqual(codes(), []);
    assert.match(container.textContent, /phone\.codeOld/);
    await press("phone.newCode");
    assert.equal(codes().length, 1);
    assert.equal(isStopped(), false);
    t.mock.timers.reset();
  });

  await t.test("the same phone can pair again, which also uses the code", async () => {
    await React.act(async () => change({ phones: [{ ...PIXEL, addedAt: OTHER.addedAt }] }));
    assert.deepEqual(codes(), []);
  });

  await t.test("nearby: the digits come below the code, and need a click", async () => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const look = (ms) => React.act(async () => t.mock.timers.tick(ms));
    const button = (label) => buttons().find((item) => item.textContent === label);
    const isDisabled = () => button("phone.near.equal").getAttribute("disabled") !== null;
    const answers = () => {
      const { calls } = api.answerPhoneDigits.mock;
      api.answerPhoneDigits.mock.resetCalls();
      return calls.map((call) => call.arguments);
    };
    await press("phone.pair");
    await showNear({ digits: "066487" });
    // A stranger can bring digits too, and the user may want to scan.
    assert.equal(codes().length, 1);
    assert.match(container.textContent, /phone\.near\.compare066 487/);
    // Other digits can come just when the user clicks.
    await look(999);
    assert.ok(isDisabled());
    await look(1);
    assert.ok(!isDisabled());
    await showNear({ digits: "123456" });
    assert.ok(isDisabled(), "new digits start again");
    await look(1000);
    await press("phone.near.equal");
    assert.deepEqual(answers(), [["123456", true]]);
    assert.ok(isDisabled());
    assert.match(container.textContent, /phone\.near\.waiting/);
    await press("phone.near.different");
    assert.deepEqual(answers(), [["123456", false]]);

    // The old code still works then.
    await showNear({ result: "mismatch" });
    assert.match(container.textContent, /phone\.near\.mismatch/);
    assert.equal(codes().length, 1);
    // A comparison may take longer than the code.
    await showNear({ digits: "000001" });
    await look(5 * 60_000);
    assert.match(container.textContent, /000 001/);
    assert.deepEqual(codes(), []);
    assert.doesNotMatch(container.textContent, /phone\.codeOld/);
    await showNear({ result: "failed" });
    assert.match(container.textContent, /phone\.codeOld/);
    await press("phone.newCode");
    assert.doesNotMatch(container.textContent, /phone\.near/);
    // All tries are used up. The user still reads the last result, and the code still works.
    await showNear({ result: "mismatch" });
    await showNear({ isOff: true });
    assert.match(container.textContent, /phone\.near\.off/);
    assert.equal(codes().length, 1);
    await look(5 * 60_000);
    assert.doesNotMatch(container.textContent, /phone\.near\.off/, "there is no code to use");
    await press("phone.newCode");
    assert.doesNotMatch(container.textContent, /phone\.near/);
    t.mock.timers.reset();
    await showNear({ digits: "000002" });
    await press("common.cancel");
    assert.doesNotMatch(container.textContent, /000 002/);
    assert.equal(isStopped(), true);
  });

  await t.test("nearby: They don't match also works when the phone is saved already", async () => {
    // A stranger confirms at once, and says nothing after it.
    await press("phone.pair");
    await showNear({ digits: "000003" });
    await React.act(async () => new Promise((resolve) => setTimeout(resolve, 1000)));
    await press("phone.near.equal");
    isStopped();
    api.answerPhoneDigits.mock.resetCalls();
    const stranger = {
      ...PIXEL,
      id: "c3",
      generation: "new",
      pending: true,
      addedAt: "2026-12-24T12:00:00.000Z",
    };
    await React.act(async () => change({ phones: [...state.phones, stranger] }));
    assert.doesNotMatch(container.textContent, /phone\.access/);
    assert.deepEqual(codes(), [], "the code is used up");
    assert.equal(isStopped(), true);
    assert.match(container.textContent, /phone\.near\.waiting000 003/, "and not from the start");
    await press("phone.near.different");
    assert.deepEqual(api.answerPhoneDigits.mock.calls[0].arguments, ["000003", false]);

    await React.act(async () => change({ phones: state.phones.slice(0, -1) }));
    await showNear({ result: "mismatch" });
    assert.match(container.textContent, /phone\.near\.mismatch/);
    assert.doesNotMatch(container.textContent, /000 003|phone\.scan|phone\.codeOld/);
    assert.deepEqual(codes(), [], "no dead code next to the text");
  });

  await t.test("a paired phone has no second setup step", async () => {
    await React.act(async () => change({ phones: [PIXEL], accessWarning: true }));
    assert.doesNotMatch(container.textContent, /phone\.access|common\.save/);
    assert.match(container.textContent, /phone\.unsaved/);
    await React.act(async () => change({ accessWarning: false }));
  });

  await t.test(
    "an import needs one click for that file, even after a late state read",
    async () => {
      const approval = {
        name: "Studio",
        id: "file",
        budget: "5000",
        expiresAt: Date.now() + 60_000,
      };
      await showImport(approval);
      await React.act(async () => approvalRead.resolve(null));
      assert.match(container.textContent, /Studio/);
      assert.match(container.textContent, /phone\.import\.unknown 5,000/);
      assert.equal(api.answerPhoneImport.mock.callCount(), 0);
      await press("phone.import.allow");
      assert.doesNotMatch(container.textContent, /phone\.import\.allow/);
      await showImport({ ...approval, id: "next", byteLength: "1000" });
      assert.match(container.textContent, /phone\.import\.size 1,000/);
      await press("phone.import.decline");
      t.mock.timers.enable({ apis: ["setTimeout"] });
      await showImport({ ...approval, id: "expired" });
      await React.act(async () => t.mock.timers.tick(60_000));
      t.mock.timers.reset();
      assert.doesNotMatch(container.textContent, /phone\.import\.allow/);
      assert.deepEqual(
        api.answerPhoneImport.mock.calls.map((call) => call.arguments),
        [
          ["file", true],
          ["next", false],
        ]
      );
    }
  );

  await t.test("Remove removes only its own phone", async () => {
    await React.act(async () => change({ phones: [PIXEL, OTHER] }));
    const removeButtons = () => buttons().filter((button) => button.textContent === "common.remove");
    const labels = () => removeButtons().map((button) => button.getAttribute("aria-label"));
    assert.deepEqual(labels(), ["phone.remove Pixel", "phone.remove Other phone"]);
    await click(removeButtons()[0]);
    assert.deepEqual(labels(), ["phone.remove Pixel", "phone.remove Other phone"]);
    assert.equal(api.removePhone.mock.callCount(), 0, "Remove waits for confirmation");
    await press("common.cancel");
    assert.equal(api.removePhone.mock.callCount(), 0);
    await press("common.remove");
    await press("common.remove");
    assert.deepEqual(api.removePhone.mock.calls[0].arguments, ["a1", "first"]);
    assert.doesNotMatch(container.textContent, /Pixel/);
    assert.match(container.textContent, /Other phone/);
  });

  await t.test("a change that cannot be saved shows a text", async () => {
    api.removePhone.mock.mockImplementationOnce(async () => {
      throw new Error("disk full");
    });
    await press("common.remove");
    await press("common.remove");
    assert.match(container.textContent, /common\.errorSeeLogs/);
    await click(toggle());
    await click(toggle());
    assert.doesNotMatch(container.textContent, /common\.errorSeeLogs/);
  });

  await t.test("a problem shows a text, and no pairing", async () => {
    for (const [problem, text] of [
      ["ports", /phone\.portsBusy/],
      ["failed", /common\.errorSeeLogs/],
    ]) {
      await React.act(async () => change({ problem }));
      assert.match(container.textContent, text);
      assert.doesNotMatch(container.textContent, /phone\.pair/);
    }
  });

  await t.test("Windows Firewall: Allow asks once, and then the phone can pair", async () => {
    await React.act(async () => change({ problem: "firewall" }));
    assert.match(container.textContent, /phone\.firewallDescription/);
    assert.doesNotMatch(container.textContent, /phone\.pair|errorSeeLogs/);
    assert.equal(api.allowPhoneInFirewall.mock.callCount(), 0);
    await press("phone.allow");
    assert.equal(api.allowPhoneInFirewall.mock.callCount(), 1);
    assert.doesNotMatch(container.textContent, /phone\.firewall/);
    assert.match(container.textContent, /phone\.pair/);
  });

  await t.test("a rule against the app shows it, and Try again checks again", async () => {
    await React.act(async () => change({ problem: "blocked" }));
    assert.match(container.textContent, /phone\.blockedDescription/);
    assert.doesNotMatch(container.textContent, /phone\.allow|errorSeeLogs/);
    api.setPhoneDictationEnabled.mock.resetCalls();
    await press("common.tryAgain");
    assert.deepEqual(api.setPhoneDictationEnabled.mock.calls[0].arguments, [true]);
    assert.equal(api.allowPhoneInFirewall.mock.callCount(), 1);
  });

  await t.test("leaving the page stops the code", async () => {
    await React.act(async () => change({ problem: null }));
    api.stopPhonePairing.mock.resetCalls();
    await press("phone.pair");
    assert.equal(isStopped(), false);
    await React.act(async () => root.unmount());
    root = null;
    assert.equal(isStopped(), true);
    assert.equal(onChange, null);
    assert.equal(showImport, null);
  });
});
