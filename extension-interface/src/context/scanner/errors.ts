/** The scan was cancelled; no partial result is returned. */
export class ScanCancelledError extends Error {
  constructor() {
    super('Project scan was cancelled.');
    this.name = 'ScanCancelledError';
  }
}

export type ProjectScanErrorCode =
  | 'ROOT_NOT_FOUND'
  | 'ROOT_NOT_DIRECTORY'
  | 'ROOT_UNREADABLE'
  | 'NO_FOLDER'
  | 'FOLDER_CHOICE_REQUIRED'
  | 'NOT_REGISTERED';

export class ProjectScanError extends Error {
  constructor(
    message: string,
    public readonly code: ProjectScanErrorCode,
  ) {
    super(message);
    this.name = 'ProjectScanError';
  }
}
