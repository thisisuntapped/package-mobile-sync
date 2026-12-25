// What the server and a device say to each other. Both import this file.
import type { Op, Row } from './define.js';

/** Raise only when an older app could no longer be understood; it is then told to update. */
export const SYNC_API = 1;
/** Most commands in one request. */
export const MAX_OPS = 50;

export type CommandsBody = { api: number; ops: Op[] };

/** How the server dealt with a command: `refused` is the reason, or null if it was carried out. */
export type OpResult = { id: string; refused: string | null };

export type SnapshotBody = {
  api: number;
  /** Everything the user may see, by collection. Replaces the device's copy. */
  rows: Record<string, Row[]>;
  /**
   * Which of the device's pending commands the server has dealt with, read together with the rows:
   * a device drops exactly these, so a change is never shown twice and never disappears.
   */
  results: OpResult[];
};
