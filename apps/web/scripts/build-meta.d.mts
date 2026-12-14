export interface BuildMeta {
  appVersion: string;
  gitCommit: string;
  gitCommitFull: string;
  gitCommitDate: string;
}

export function readBuildMeta(): BuildMeta;
export function readAssetVersions(): Record<string, string>;
