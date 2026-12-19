import type { EditorKind, FileSnapshot } from "../../shared/types.js";

export interface EditorReadResult {
  readonly existed: boolean;
  readonly content: string;
  readonly source: "buffer" | "disk";
}

export interface EditorAdapter {
  readonly kind: EditorKind;
  readonly socketPath?: string;
  buildLaunchCommand(initialFile?: string): string;
  isConnected(): Promise<boolean>;
  openFile(relativePath: string, line?: number): Promise<void>;
  readFile(relativePath: string): Promise<EditorReadResult>;
  writeFile(relativePath: string, content: string, targetLine?: number): Promise<void>;
  revertFile(snapshot: FileSnapshot): Promise<void>;
  close(): Promise<void>;
}
