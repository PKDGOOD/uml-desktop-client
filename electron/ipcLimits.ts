// Payload ceilings for the privileged IPC boundary (A06.01). The project budget
// matches PROJECT_LIMITS.fileBytes (A01.10 / A03.01), so a file the app can open
// is also a file it can send for saving.

const MIB = 1024 * 1024;

export const IPC_LIMITS = {
  /** A serialized `.uml.json` project. */
  projectBytes: 16 * MIB,
  /** An SVG document or a PNG data URL. Raster dimension limits are A06.07. */
  exportBytes: 64 * MIB,
  /** A suggested file name (diagram or project name). */
  nameBytes: 1024,
  /** A file system path. */
  pathBytes: 4096,
} as const;
