import type {
  CheckpointPreviewResponse,
  CheckpointRollbackRequest,
  CheckpointRollbackResponse,
  CheckpointUndoRequest,
  CheckpointUndoResponse,
} from '@vscode-dsh-inside/protocol'

export interface ICheckpointPlanner {
  plan(sessionId: string, targetTurn: number): Promise<CheckpointPreviewResponse>
}

export interface ICheckpointExecutor {
  rollbackToTurn(req: CheckpointRollbackRequest): Promise<CheckpointRollbackResponse>
  undoRollback(req: CheckpointUndoRequest): Promise<CheckpointUndoResponse>
}

export interface ISessionContextRewinder {
  rewind(
    sessionId: string,
    startSeq: number,
    targetTurn: number,
    rollbackId: string,
  ): { readonly rewound: boolean; readonly note?: string }
}
