import type { EditorKind, FileSnapshot } from "../../shared/types.js";

export interface EditorReadResult {
  readonly existed: boolean;
  readonly content: string;
  readonly source: "buffer" | "disk";
}

export interface WriteFileOptions {
  readonly targetLine?: number;
  /** Baseline content used for diff highlighting (e.g. State A pre-cell content). */
  readonly previousContent?: string;
  /** Short label shown inline on the first changed line (e.g. "Cell 2"). */
  readonly label?: string;
  /** Stream edits visibly chunk-by-chunk (defaults to true when connected). */
  readonly stream?: boolean;
}

export interface EditorAdapter {
  readonly kind: EditorKind;
  readonly socketPath?: string;
  buildLaunchCommand(initialFile?: string): string;
  isConnected(): Promise<boolean>;
  waitUntilConnected(timeoutMs?: number): Promise<boolean>;
  openFile(relativePath: string, line?: number): Promise<void>;
  readFile(relativePath: string): Promise<EditorReadResult>;
  writeFile(
    relativePath: string,
    content: string,
    options?: WriteFileOptions | number,
  ): Promise<void>;
  clearHighlights(relativePath?: string): Promise<void>;
  announce(message: string): Promise<void>;
  revertFile(snapshot: FileSnapshot): Promise<void>;
  quit(): Promise<void>;
  close(): Promise<void>;
}
