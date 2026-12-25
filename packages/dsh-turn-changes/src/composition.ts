import { homedir } from 'node:os'
import path from 'node:path'
import { DiskContentBlobStore } from './blob-stores/disk-blob-store.js'
import { CheckpointExecutor } from './checkpoints/checkpoint-executor.js'
import { CheckpointPlanner } from './checkpoints/checkpoint-planner.js'
import { DiskIndexStore } from './index-stores/disk-index-store.js'
import type {
  ICheckpointExecutor,
  ICheckpointPlanner,
  ISessionContextRewinder,
} from './interfaces/checkpoint.js'
import type { ITurnChangeLedger } from './interfaces/turn-change-ledger.js'
import { TurnChangeLedger } from './ledgers/turn-change-ledger.js'
import type { TurnChangesConfig } from './models/turn-changes-config.js'
import { registerTurnChangesRoutes } from './routes/turn-changes-routes.js'
import { FsWorkspaceSnapshotter } from './snapshotters/fs-workspace-snapshotter.js'

function defaultRootDir(): string {
  const dshHome = process.env.DSH_HOME ?? path.join(homedir(), '.dsh')
  return path.join(dshHome, 'turn-changes')
}

export function composeTurnChanges(params: {
  readonly config?: TurnChangesConfig
  readonly registerRoute: Parameters<typeof registerTurnChangesRoutes>[0]
  readonly onUpdated?: (snapshot: ReturnType<ITurnChangeLedger['snapshot']>) => void
  readonly onWarning?: (message: string) => void
  readonly rewinder?: ISessionContextRewinder
}): {
  readonly ledger: ITurnChangeLedger
  readonly snapshotter: FsWorkspaceSnapshotter
  readonly indexStore: DiskIndexStore
  readonly planner: ICheckpointPlanner
  readonly executor: ICheckpointExecutor
  readonly hydrate: () => Promise<number>
  readonly flush: () => Promise<void>
  readonly dispose: () => void
} {
  const baseDir = defaultRootDir()
  const blobStore = new DiskContentBlobStore(params.config?.blobDir ?? path.join(baseDir, 'blobs'))
  const indexStore = new DiskIndexStore(params.config?.indexDir ?? path.join(baseDir, 'sessions'), params.onWarning)
  const snapshotter = new FsWorkspaceSnapshotter()
  const ledger = new TurnChangeLedger(snapshotter, blobStore, indexStore)
  const planner = new CheckpointPlanner(ledger, blobStore)
  const executor = new CheckpointExecutor(ledger, planner, blobStore, snapshotter, params.rewinder)

  const offWatch = params.onUpdated ? ledger.watch(params.onUpdated) : () => {}
  const disposeRoutes = registerTurnChangesRoutes(params.registerRoute, ledger, { planner, executor })

  return {
    ledger,
    snapshotter,
    indexStore,
    planner,
    executor,
    hydrate: () => ledger.hydrate(),
    flush: () => ledger.flush(),
    dispose() {
      disposeRoutes()
      offWatch()
    },
  }
}
