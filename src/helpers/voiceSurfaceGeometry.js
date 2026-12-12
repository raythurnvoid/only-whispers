// The window and the renderer share the same panel dimensions.
const geometry = require("./voiceSurfaceGeometry.json");

const ASSISTANT_PANEL_SIZE_LIMITS = Object.freeze(geometry.ASSISTANT_PANEL_SIZE_LIMITS);
const LIVE_TRANSCRIPT_SURFACE_LIMITS = Object.freeze(geometry.LIVE_TRANSCRIPT_SURFACE_LIMITS);

module.exports = { ASSISTANT_PANEL_SIZE_LIMITS, LIVE_TRANSCRIPT_SURFACE_LIMITS };
