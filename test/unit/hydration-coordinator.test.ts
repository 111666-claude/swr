import {
  createHydrationCoordinator,
  type HydrationCoordinator
} from 'swr/_internal'

const flushMicrotasks = () =>
  new Promise<void>(resolve => {
    setTimeout(resolve, 0)
  })

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
  reject: (reason?: unknown) => void
}

const deferred = <T = void>(): Deferred<T> => {
  let resolve!: Deferred<T>['resolve']
  let reject!: Deferred<T>['reject']
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('hydration coordinator', () => {
  let coordinator: HydrationCoordinator

  afterEach(() => {
    coordinator?.dispose()
  })

  describe('triple validation (snapshot version + key + request generation)', () => {
    it('validates version, key and generation together through a gate', () => {
      coordinator = createHydrationCoordinator()

      const gateV1 = coordinator.beginGate('key-a', 1)
      expect(gateV1.key).toBe('key-a')
      expect(gateV1.version).toBe(1)
      expect(gateV1.generation).toBe(1)
      expect(gateV1.isCurrent()).toBe(true)

      // A new snapshot version for the same key opens a new generation.
      const gateV2 = coordinator.beginGate('key-a', 2)
      expect(gateV2.version).toBe(2)
      expect(gateV2.generation).toBe(2)
      expect(gateV2.isCurrent()).toBe(true)

      // The old (version 1, generation 1) gate is fenced by both fields.
      expect(gateV1.isCurrent()).toBe(false)
      expect(gateV1.discardReason()).toBe('stale-snapshot-version')

      // A different key has its own version/generation space.
      const gateOther = coordinator.beginGate('key-b', 1)
      expect(gateOther.isCurrent()).toBe(true)
      expect(gateV2.isCurrent()).toBe(true)

      const record = coordinator.settleGate(gateV2, {
        status: 'success',
        data: 'v2',
        committed: true
      })
      expect(record).toMatchObject({
        key: 'key-a',
        version: 2,
        generation: 2,
        status: 'success',
        committed: true,
        data: 'v2'
      })
      expect(coordinator.latestTerminal('key-a')?.id).toBe(record.id)
      expect(coordinator.terminals('key-b')).toHaveLength(0)
    })

    it('fences a run whose generation was invalidated', async () => {
      coordinator = createHydrationCoordinator()
      const snapshot = deferred<string>()
      const commit = jest.fn(() => true)

      const run = coordinator.hydrate({
        key: 'k',
        snapshot: snapshot.promise,
        snapshotIdentity: 'snap-1',
        commit
      })
      await flushMicrotasks()

      coordinator.invalidate('k')
      snapshot.resolve('late')

      const terminal = await run
      expect(terminal.status).toBe('cancelled')
      expect(terminal.discardReason).toBe('stale-generation')
      expect(terminal.committed).toBe(false)
      expect(commit).not.toHaveBeenCalled()
    })
  })

  describe('idempotent same-version hydration', () => {
    it('coalesces concurrent and repeated hydrations of the same version', async () => {
      coordinator = createHydrationCoordinator()
      const commit = jest.fn(() => true)
      const request = {
        key: 'k',
        snapshot: 'same-snapshot',
        snapshotIdentity: 'versioned-snapshot',
        commit
      }

      const first = coordinator.hydrate(request)
      const second = coordinator.hydrate({ ...request })
      const [t1, t2] = await Promise.all([first, second])

      expect(t1.id).toBe(t2.id)
      expect(t1.version).toBe(t2.version)
      expect(t1.status).toBe('success')
      expect(t1.committed).toBe(true)
      expect(commit).toHaveBeenCalledTimes(1)
      expect(commit).toHaveBeenCalledWith(
        'same-snapshot',
        expect.objectContaining({ key: 'k', version: t1.version })
      )

      // Re-hydrating the same version after settlement returns the retained
      // terminal record and does not run the commit again.
      const third = await coordinator.hydrate({ ...request })
      expect(third.id).toBe(t1.id)
      expect(commit).toHaveBeenCalledTimes(1)

      // The retained terminal is inspectable.
      expect(coordinator.terminals('k')).toHaveLength(1)
      expect(coordinator.latestTerminal('k')?.status).toBe('success')
    })

    it('assigns increasing versions to distinct snapshot payloads', async () => {
      coordinator = createHydrationCoordinator()
      const commits: string[] = []

      const t1 = await coordinator.hydrate({
        key: 'k',
        snapshot: 'first',
        commit: data => {
          commits.push(data)
          return true
        }
      })
      const t2 = await coordinator.hydrate({
        key: 'k',
        snapshot: 'second',
        commit: data => {
          commits.push(data)
          return true
        }
      })

      expect(t1.version).toBe(1)
      expect(t2.version).toBe(2)
      expect(commits).toEqual(['first', 'second'])
    })
  })

  describe('three terminal states', () => {
    it('records success with the committed value', async () => {
      coordinator = createHydrationCoordinator()
      const terminal = await coordinator.hydrate({
        key: 'ok',
        snapshot: Promise.resolve({ hello: 'world' }),
        commit: data => {
          expect(data).toEqual({ hello: 'world' })
          return true
        }
      })
      expect(terminal.status).toBe('success')
      expect(terminal.committed).toBe(true)
      expect(terminal.data).toEqual({ hello: 'world' })
      expect(terminal.settledAt).toBeGreaterThanOrEqual(terminal.startedAt)
    })

    it('records failure and invokes the fenced error writer', async () => {
      coordinator = createHydrationCoordinator()
      const error = new Error('server snapshot failed')
      const snapshot = deferred<string>()
      const commit = jest.fn(() => true)
      const commitError = jest.fn(() => true)

      const promise = coordinator.hydrate<string>({
        key: 'bad',
        snapshot: snapshot.promise,
        commit,
        commitError
      })
      await flushMicrotasks()
      snapshot.reject(error)

      const terminal = await promise
      expect(terminal.status).toBe('failure')
      expect(terminal.error).toBe(error)
      expect(terminal.committed).toBe(true)
      expect(commit).not.toHaveBeenCalled()
      expect(commitError).toHaveBeenCalledTimes(1)
      expect(commitError).toHaveBeenCalledWith(
        error,
        expect.objectContaining({ key: 'bad' })
      )
    })

    it('records cancellation when an active run is canceled before resolution', async () => {
      coordinator = createHydrationCoordinator()
      const snapshot = deferred<string>()
      const commit = jest.fn(() => true)

      const promise = coordinator.hydrate({
        key: 'cancel-me',
        snapshot: snapshot.promise,
        commit
      })
      await flushMicrotasks()
      expect(coordinator.activeCount()).toBe(1)

      const canceled = coordinator.cancel('cancel-me', new Error('abort'))
      expect(canceled).toBe(1)
      // Cancellation races the pending snapshot: the run settles and
      // releases its permit on the next microtask, without waiting for the
      // never-resolved source.
      await flushMicrotasks()
      expect(coordinator.activeCount()).toBe(0)

      // A late resolution of the canceled snapshot must not commit.
      snapshot.resolve('too-late')
      const terminal = await promise

      expect(terminal.status).toBe('cancelled')
      expect(terminal.discardReason).toBe('cancelled')
      expect(terminal.committed).toBe(false)
      expect(commit).not.toHaveBeenCalled()
      expect(coordinator.activeCount()).toBe(0)
      expect(coordinator.queuedCount()).toBe(0)
    })

    it('cancels queued runs and releases the queue', async () => {
      coordinator = createHydrationCoordinator({ maxConcurrency: 1 })
      const first = deferred<string>()
      const second = deferred<string>()

      const p1 = coordinator.hydrate({
        key: 'first',
        snapshot: first.promise,
        commit: () => true
      })
      await flushMicrotasks()
      const p2 = coordinator.hydrate({
        key: 'second',
        snapshot: second.promise,
        commit: () => true
      })
      await flushMicrotasks()

      expect(coordinator.activeCount()).toBe(1)
      expect(coordinator.queuedCount()).toBe(1)

      coordinator.cancel('second')
      const t2 = await p2
      expect(t2.status).toBe('cancelled')
      expect(coordinator.queuedCount()).toBe(0)

      first.resolve('done')
      const t1 = await p1
      expect(t1.status).toBe('success')
      expect(coordinator.activeCount()).toBe(0)
    })
  })

  describe('stale snapshot discard', () => {
    it('discards an old version after a newer snapshot commits', async () => {
      coordinator = createHydrationCoordinator()
      const oldSnapshot = deferred<string>()
      const oldCommit = jest.fn(() => true)

      const oldRun = coordinator.hydrate({
        key: 'k',
        snapshot: oldSnapshot.promise,
        snapshotIdentity: 'old-version',
        commit: oldCommit
      })
      await flushMicrotasks()

      const newTerminal = await coordinator.hydrate({
        key: 'k',
        snapshot: 'new-data',
        snapshotIdentity: 'new-version',
        commit: () => true
      })
      expect(newTerminal.status).toBe('success')
      expect(newTerminal.committed).toBe(true)

      oldSnapshot.resolve('old-data')
      const oldTerminal = await oldRun

      expect(oldTerminal.status).toBe('cancelled')
      expect(oldTerminal.discardReason).toBe('stale-snapshot-version')
      expect(oldTerminal.committed).toBe(false)
      expect(oldCommit).not.toHaveBeenCalled()
    })

    it('does not commit a rejected old version after a newer snapshot supersedes it', async () => {
      coordinator = createHydrationCoordinator()
      const oldSnapshot = deferred<string>()
      const commitError = jest.fn(() => true)

      const oldRun = coordinator.hydrate({
        key: 'k',
        snapshot: oldSnapshot.promise,
        snapshotIdentity: 'old-version',
        commit: () => true,
        commitError
      })
      await flushMicrotasks()

      await coordinator.hydrate({
        key: 'k',
        snapshot: 'new-data',
        snapshotIdentity: 'new-version',
        commit: () => true
      })

      oldSnapshot.reject(new Error('old failure'))
      const oldTerminal = await oldRun

      expect(oldTerminal.status).toBe('cancelled')
      expect(oldTerminal.discardReason).toBe('stale-snapshot-version')
      expect(commitError).not.toHaveBeenCalled()
    })

    it('keeps the terminal history bounded per key', async () => {
      coordinator = createHydrationCoordinator({ historyLimitPerKey: 3 })
      for (let i = 0; i < 6; i++) {
        await coordinator.hydrate({
          key: 'k',
          snapshot: `v${i}`,
          snapshotIdentity: `id-${i}`,
          commit: () => true
        })
      }
      const history = coordinator.terminals('k')
      expect(history).toHaveLength(3)
      expect(history.map(record => record.data)).toEqual(['v3', 'v4', 'v5'])
    })
  })

  describe('concurrency limiting', () => {
    it('bounds concurrent runLimited tasks and always releases permits', async () => {
      coordinator = createHydrationCoordinator({ maxConcurrency: 2 })
      let active = 0
      let maxActive = 0
      const gates = [deferred<void>(), deferred<void>(), deferred<void>()]

      const task = (index: number) =>
        coordinator.runLimited(async () => {
          active++
          maxActive = Math.max(maxActive, active)
          await gates[index].promise
          active--
        })

      const results = [task(0), task(1), task(2)]
      await flushMicrotasks()
      expect(maxActive).toBe(2)
      expect(coordinator.activeCount()).toBe(2)
      expect(coordinator.queuedCount()).toBe(1)

      gates[0].resolve()
      await flushMicrotasks()
      await flushMicrotasks()
      expect(maxActive).toBe(2)
      expect(coordinator.activeCount()).toBe(2)
      expect(coordinator.queuedCount()).toBe(0)

      gates[1].resolve()
      gates[2].resolve()
      await Promise.all(results)
      expect(coordinator.activeCount()).toBe(0)
      expect(coordinator.queuedCount()).toBe(0)
    })

    it('releases a permit when the task throws', async () => {
      coordinator = createHydrationCoordinator({ maxConcurrency: 1 })
      await expect(
        coordinator.runLimited(async () => {
          throw new Error('task failed')
        })
      ).rejects.toThrow('task failed')
      expect(coordinator.activeCount()).toBe(0)

      // The lane is still usable after the failure.
      const result = await coordinator.runLimited(async () => 'ok')
      expect(result).toBe('ok')
      expect(coordinator.activeCount()).toBe(0)
    })

    it('aborts a queued runLimited task through an external signal', async () => {
      coordinator = createHydrationCoordinator({ maxConcurrency: 1 })
      const blocker = deferred<void>()
      const first = coordinator.runLimited(() => blocker.promise)
      await flushMicrotasks()

      const controller = new AbortController()
      const second = coordinator.runLimited(
        async () => 'should not run',
        controller.signal
      )
      await flushMicrotasks()
      expect(coordinator.queuedCount()).toBe(1)

      controller.abort()
      await expect(second).rejects.toThrow()
      expect(coordinator.queuedCount()).toBe(0)

      blocker.resolve()
      await first
      expect(coordinator.activeCount()).toBe(0)
    })
  })

  describe('disposal and repeated execution hygiene', () => {
    it('disposes all runs and rejects queued work', async () => {
      coordinator = createHydrationCoordinator({ maxConcurrency: 1 })
      const blocker = deferred<string>()
      const activeRun = coordinator.hydrate({
        key: 'active',
        snapshot: blocker.promise,
        commit: () => true
      })
      await flushMicrotasks()

      const queued = coordinator.hydrate({
        key: 'queued',
        snapshot: Promise.resolve('queued'),
        commit: () => true
      })
      await flushMicrotasks()
      expect(coordinator.queuedCount()).toBe(1)

      coordinator.dispose()
      expect(coordinator.disposed).toBe(true)
      await expect(queued).resolves.toMatchObject({
        status: 'cancelled',
        discardReason: 'disposed'
      })

      blocker.resolve('late')
      const activeTerminal = await activeRun
      expect(activeTerminal.status).toBe('cancelled')
      expect(coordinator.activeCount()).toBe(0)
      expect(coordinator.queuedCount()).toBe(0)

      // A disposed coordinator never throws on new submissions.
      const afterDispose = await coordinator.hydrate({
        key: 'after',
        snapshot: 'x',
        commit: () => true
      })
      expect(afterDispose.status).toBe('cancelled')
    })

    it('does not accumulate runs, permits or history across repeated cycles', async () => {
      coordinator = createHydrationCoordinator({ historyLimitPerKey: 8 })
      for (let cycle = 0; cycle < 25; cycle++) {
        const snapshot = deferred<string>()
        const run = coordinator.hydrate({
          key: 'repeated',
          snapshot: snapshot.promise,
          snapshotIdentity: `cycle-${cycle}`,
          commit: () => true
        })
        await flushMicrotasks()
        coordinator.cancel('repeated')
        snapshot.resolve(`data-${cycle}`)
        const terminal = await run
        expect(terminal.status).toBe('cancelled')
        expect(coordinator.activeCount()).toBe(0)
        expect(coordinator.queuedCount()).toBe(0)
      }

      // Terminal history is bounded; live run registries are empty.
      expect(coordinator.terminals('repeated')).toHaveLength(8)
      expect(coordinator.terminals()).toHaveLength(8)
      expect(coordinator.activeCount()).toBe(0)
      expect(coordinator.queuedCount()).toBe(0)
      expect(coordinator.latestTerminal('repeated')?.discardReason).toBe(
        'cancelled'
      )
    })

    it('isolates terminal records and generations between keys', async () => {
      coordinator = createHydrationCoordinator()
      await coordinator.hydrate({
        key: 'a',
        snapshot: 'a',
        commit: () => true
      })
      await coordinator.hydrate({
        key: 'b',
        snapshot: 'b',
        commit: () => true
      })
      expect(coordinator.terminals('a').map(t => t.key)).toEqual(['a'])
      expect(coordinator.terminals('b').map(t => t.key)).toEqual(['b'])
      expect(coordinator.terminals()).toHaveLength(2)
    })
  })
})
