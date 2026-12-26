const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

// #1110's desk as Electron reports it under KDE: the 1080p (left) keeps
// workArea == bounds and the primary 4K (right) lost 236 DIP to the other
// monitor's panel. Plasma's answer gives each monitor its own 46 DIP panel.
const DISPLAYS = [
  {
    id: 33,
    bounds: { x: -1, y: 0, width: 1918, height: 1079 },
    workArea: { x: -1, y: 0, width: 1918, height: 1079 },
  },
  {
    id: 35,
    bounds: { x: 1916, y: 0, width: 2256, height: 1269 },
    workArea: { x: 1916, y: 0, width: 2256, height: 1033 },
  },
];
const PLASMA_WORK_AREAS = {
  33: { x: -1, y: 0, width: 1918, height: 1033 },
  35: { x: 1916, y: 0, width: 2256, height: 1223 },
};
const PILL = { width: 211, height: 123 };

let cursor = { x: 0, y: 0 };
let plasmaAnswered = true;
let refreshes = 0;
let workAreasChanged = null;

function distanceTo(rect, point) {
  const dx = Math.max(rect.x - point.x, 0, point.x - (rect.x + rect.width));
  const dy = Math.max(rect.y - point.y, 0, point.y - (rect.y + rect.height));
  return Math.hypot(dx, dy);
}

function nearestDisplay(point) {
  return DISPLAYS.reduce((best, display) =>
    distanceTo(display.bounds, point) < distanceTo(best.bounds, point) ? display : best
  );
}

const originalLoad = Module._load;
Module._load = function loadWithStubs(request, parent, isMain) {
  if (request === "electron") {
    return {
      app: { on: () => undefined },
      screen: {
        getCursorScreenPoint: () => cursor,
        getDisplayNearestPoint: nearestDisplay,
        getDisplayMatching: (rect) =>
          nearestDisplay({ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }),
        getPrimaryDisplay: () => DISPLAYS[1],
        on: () => undefined,
      },
      BrowserWindow: class {
        constructor({ x, y, width, height }) {
          this.bounds = { x, y, width, height };
          this.webContents = { on: () => undefined, send: () => undefined };
        }
        isDestroyed() {
          return false;
        }
        getBounds() {
          return this.bounds;
        }
        setBounds(next) {
          this.bounds = next;
        }
      },
      Menu: {},
      shell: {},
      dialog: {},
    };
  }
  if (request === "./plasmaWorkAreas") {
    return {
      plasmaWorkAreas: {
        start: async (onChange) => {
          workAreasChanged = onChange;
        },
        refresh: async () => {
          refreshes += 1;
        },
        resolve: (display) =>
          plasmaAnswered ? { ...display, workArea: PLASMA_WORK_AREAS[display.id] } : display,
      },
    };
  }
  if (request === "./debugLogger")
    return { warn: () => undefined, debug: () => undefined, log: () => undefined };
  if (request === "./hotkeyManager") {
    const FakeHotkeyManager = class {
      unregisterAll() {}
    };
    FakeHotkeyManager.isGlobeLikeHotkey = () => false;
    return FakeHotkeyManager;
  }
  if (request === "./menuManager") return { setupMainMenu: () => undefined };
  if (request === "./devServerManager") return {};
  if (request === "./dockManager") return {};
  if (request === "./i18nMain") return { i18nMain: { t: (key) => key } };
  return originalLoad.call(this, request, parent, isMain);
};
const WindowManager = require("../../src/helpers/windowManager");
const { WINDOW_SIZES, WindowPositionUtil } = require("../../src/helpers/windowConfig");
Module._load = originalLoad;

function makeManager(bounds) {
  const manager = new WindowManager();
  const window = {
    bounds,
    setBoundsCalls: 0,
    isDestroyed: () => false,
    getBounds() {
      return this.bounds;
    },
    setBounds(next) {
      this.bounds = next;
      this.setBoundsCalls += 1;
    },
    webContents: { send: () => undefined },
  };
  manager.mainWindow = window;
  manager._notifyMainWindowHorizontalDirection = () => undefined;
  return { manager, window };
}

// Bottom-right anchor: 4 DIP inside the work area's right and bottom edges.
function anchoredOn(workArea) {
  return {
    x: workArea.x + workArea.width - PILL.width - 4,
    y: workArea.y + workArea.height - PILL.height - 4,
    ...PILL,
  };
}

test("showing the pill on another monitor anchors it above that monitor's panel", async () => {
  plasmaAnswered = true;
  refreshes = 0;
  const { manager, window } = makeManager(anchoredOn(DISPLAYS[0].workArea));
  cursor = { x: 3000, y: 600 };

  await manager._repositionToActiveDisplay();

  assert.deepEqual(window.bounds, anchoredOn(PLASMA_WORK_AREAS[35]));
  assert.equal(refreshes, 1, "each show asks Plasma again");
});

test("the mic warning centers on the work area and leaves the dragged pill where it was", async () => {
  plasmaAnswered = true;
  const area = PLASMA_WORK_AREAS[35];
  const dragged = { x: 2160, y: 460, ...WINDOW_SIZES.BASE };
  const { manager, window } = makeManager(dragged);
  manager._prepareRendererForMainWindowResize = async () => {};
  await manager.resizeMainWindow("MIC_WARNING");
  const { x, y, width, height } = window.bounds;
  assert.equal(x + width / 2, area.x + area.width / 2, "center the warning on the usable display");
  assert.equal(y + height, area.y + area.height - 4);
  assert.ok(height < WINDOW_SIZES.WITH_TOAST.height);
  await manager.resizeMainWindow("MIC_WARNING_STACK");
  assert.equal(window.bounds.x + window.bounds.width / 2, area.x + area.width / 2);
  assert.equal(window.bounds.height, WINDOW_SIZES.WITH_TOAST.height);
  await manager.resizeMainWindow("MIC_WARNING");
  await manager.resizeMainWindow("RECORDING");
  assert.deepEqual(window.bounds, dragged, "the next recording uses the old position");
  await manager.resizeMainWindow("MIC_WARNING");
  await manager.resizeMainWindow("BASE");
  assert.deepEqual(window.bounds, dragged, "dismissal restores the original position");
});

test("closing the warning first reports the real size of the remaining notice", async () => {
  plasmaAnswered = true;
  const display = { ...DISPLAYS[1], workArea: PLASMA_WORK_AREAS[35] };
  const initial = WindowPositionUtil.getMainWindowPosition(display, null, "center");
  const { manager, window } = makeManager(initial);
  manager._panelStartPosition = "center";
  manager._prepareRendererForMainWindowResize = async () => {};
  await manager.resizeMainWindow("MIC_WARNING_STACK");
  const result = await manager.resizeMainWindow("WITH_TOAST");
  assert.equal(result.changed, false);
  assert.deepEqual(result.bounds, window.bounds, "the renderer waits for the actual bounds");
  await manager.resizeMainWindow("BASE");
  assert.deepEqual(window.bounds, initial);
});

test("a mic warning follows a display change and the pill keeps its preferred side", async () => {
  plasmaAnswered = true;
  const { manager, window } = makeManager(WindowPositionUtil.getMainWindowPosition(DISPLAYS[0]));
  manager._prepareRendererForMainWindowResize = async () => {};
  await manager.resizeMainWindow("MIC_WARNING");
  cursor = { x: 3000, y: 600 };
  await manager._repositionToActiveDisplay();
  const display = { ...DISPLAYS[1], workArea: PLASMA_WORK_AREAS[35] };
  const centered = WindowPositionUtil.getMainWindowPosition(
    display,
    WINDOW_SIZES.MIC_WARNING,
    "center"
  );
  assert.deepEqual(window.bounds, centered);
  manager.setPanelStartPosition("bottom-left");
  assert.deepEqual(window.bounds, centered, "changing the pill anchor leaves the warning centered");
  await manager.resizeMainWindow("BASE");
  assert.deepEqual(
    window.bounds,
    WindowPositionUtil.getMainWindowPosition(display, null, "bottom-left")
  );
});

test("creating the pill starts watching Plasma, and a change re-anchors it", async () => {
  plasmaAnswered = false;
  cursor = { x: 3000, y: 600 };
  const manager = new WindowManager();
  for (const step of [
    "setMainWindowInteractivity",
    "registerMainWindowEvents",
    "registerAssistantSelectionContextMenu",
    "registerExternalLinkHandlers",
    "loadMainWindow",
    "initializeHotkey",
  ]) {
    manager[step] = async () => undefined;
  }
  manager._notifyMainWindowHorizontalDirection = () => undefined;
  const bottomOf = (bounds) => bounds.y + bounds.height;

  await manager.createMainWindow();
  assert.equal(bottomOf(manager.mainWindow.bounds), DISPLAYS[1].workArea.height - 4);

  plasmaAnswered = true;
  await workAreasChanged();
  assert.equal(bottomOf(manager.mainWindow.bounds), PLASMA_WORK_AREAS[35].height - 4);
});

test("work areas that arrive after placement re-anchor an auto-placed pill", async () => {
  plasmaAnswered = false;
  const placed = WindowPositionUtil.getMainWindowPosition(DISPLAYS[1], PILL, "bottom-right");
  const { manager, window } = makeManager(placed);

  plasmaAnswered = true;
  await manager._reanchorMainWindow();

  assert.deepEqual(window.bounds, anchoredOn(PLASMA_WORK_AREAS[35]));
  await manager._reanchorMainWindow();
  assert.equal(window.setBoundsCalls, 1, "a pill already at its anchor isn't moved again");
});
