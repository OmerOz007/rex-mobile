export declare const SOURCE_REQUIRED_FILES: string[];
export declare const OPTIONAL_LEGAL_FILES: string[];
export declare const DIST_REQUIRED_FILES: string[];

export interface ReleaseResult {
  releaseDir: string;
  sourceArchive: string;
  staticArchive: string;
  checksumsFile: string;
  sourceFiles: string[];
  distFiles: string[];
}

export declare function collectOptionalLegalFiles(rootDir: string): string[];
export declare function collectSourceFiles(rootDir: string): string[];
export declare function collectDistFiles(distDir: string, legalFiles?: string[]): string[];
export declare function buildRelease(
  rootDir: string,
  options?: { env?: NodeJS.ProcessEnv },
): ReleaseResult;
