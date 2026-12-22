import { randomUUID } from 'node:crypto'
import { modelKey } from './model-resolution.ts'
import { readPricingContext, readPricingContextLocked, type PricingContext } from './pricing.ts'
import { AssociationError, associationWritesPaused, exactFields, isAssociationName, pricingDirectoryKey, withPricingDirectoryWrite } from './pricing-associations.ts'
import { coerceCustomModelPrice, writeCustomPricing } from './custom-pricing.ts'
import { consoleLogger, type LoggerLike } from './log.ts'
import type { CustomModelPrice, CustomPricingPayload, DeleteCustomModelPrice, DisplayCurrency, SaveCustomModelPrice } from './wire.ts'

function sameCustomPrice(left: CustomModelPrice, right: CustomModelPrice): boolean {
  return left.currency === right.currency
    && left.inputPerMillion === right.inputPerMillion
    && left.outputPerMillion === right.outputPerMillion
    && left.cacheReadPerMillion === right.cacheReadPerMillion
    && left.cacheWritePerMillion === right.cacheWritePerMillion
}

/** Directory epochs reject forms from an earlier directory, including a
 * round-trip back to the same path after migration. */
export class CustomPricingService {
  private directoryKey = ''
  private directoryToken = randomUUID()

  constructor(
    private readonly directory: () => string,
    private readonly currency: () => DisplayCurrency = () => 'CNY',
    private readonly logger: LoggerLike = consoleLogger,
    private readonly onCommitted?: () => void,
  ) {}

  directoryChanged(): void {
    this.directoryKey = pricingDirectoryKey(this.directory())
    this.directoryToken = randomUUID()
  }

  private capture(): { dir: string; token: string } {
    const dir = this.directory()
    if (pricingDirectoryKey(dir) !== this.directoryKey) this.directoryChanged()
    return { dir, token: this.directoryToken }
  }

  private verify(token: string): void {
    if (this.capture().token !== token) throw new AssociationError('directory-conflict')
  }

  private payload(context: PricingContext, token: string, modelId?: string): CustomPricingPayload {
    return {
      ...(context.feedVersion !== undefined ? { feedVersion: context.feedVersion } : {}),
      directoryToken: token,
      revision: context.customPricing.state === 'ready' ? context.customPricing.file.revision : null,
      storageState: context.customPricing.state,
      ...(context.customPricing.state === 'unavailable' ? { storageError: context.customPricing.error } : {}),
      pricingAvailable: context.available,
      ...(context.unavailableReason !== undefined ? { pricingUnavailableReason: context.unavailableReason } : {}),
      writesPaused: associationWritesPaused(this.directory()),
      currency: this.currency(),
      usdExchangeRate: context.usdExchangeRate,
      prices: [...context.customPriceStatuses].sort((a, b) => modelKey(a.modelId).localeCompare(modelKey(b.modelId))),
      ...(modelId !== undefined ? { resolution: context.resolveModel(modelId) } : {}),
    }
  }

  async read(modelId?: string): Promise<CustomPricingPayload> {
    if (modelId !== undefined && !isAssociationName(modelId)) throw new AssociationError('invalid-model', 400)
    const snapshot = this.capture()
    const context = await readPricingContext(snapshot.dir, this.logger)
    this.verify(snapshot.token)
    return this.payload(context, snapshot.token, modelId)
  }

  async mutate(operation: 'save' | 'delete', value: unknown): Promise<CustomPricingPayload> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new AssociationError('invalid-body', 400)
    }
    const raw = value as Record<string, unknown>
    let parsedSave: CustomModelPrice | null = null
    if (operation === 'save') {
      const { revision, directoryToken, ...priceFields } = raw
      if (typeof directoryToken !== 'string' || directoryToken === ''
        || !Number.isSafeInteger(revision) || (revision as number) < 0) {
        throw new AssociationError('invalid-body', 400)
      }
      parsedSave = coerceCustomModelPrice(priceFields)
      if (parsedSave === null) throw new AssociationError('invalid-body', 400)
    } else if (!exactFields(value, ['modelId', 'revision', 'directoryToken'])
      || !isAssociationName(value.modelId)
      || typeof value.directoryToken !== 'string' || value.directoryToken === ''
      || !Number.isSafeInteger(value.revision) || (value.revision as number) < 0) {
      throw new AssociationError('invalid-body', 400)
    }

    const input = value as unknown as SaveCustomModelPrice | DeleteCustomModelPrice
    const snapshot = this.capture()
    this.verify(input.directoryToken)

    return withPricingDirectoryWrite(snapshot.dir, async () => {
      this.verify(input.directoryToken)
      const context = await readPricingContextLocked(snapshot.dir, this.logger)
      this.verify(input.directoryToken)
      const stored = context.customPricing
      if (stored.state !== 'ready') throw new AssociationError('custom-pricing-storage-unavailable', 503)
      if (stored.file.revision !== input.revision) throw new AssociationError('revision-conflict')
      const key = modelKey(input.modelId)
      const current = stored.file.prices.find(row => modelKey(row.modelId) === key)

      if (operation === 'save') {
        if (!context.available) throw new AssociationError('pricing-unavailable')
        if (context.resolveAutomatic(input.modelId).status === 'matched') {
          throw new AssociationError('source-automatically-priced')
        }
        const activeAssoc = context.associationStatuses.find(
          row => modelKey(row.sourceModel) === key && row.state === 'active',
        )
        if (activeAssoc !== undefined) {
          throw new AssociationError('source-already-associated')
        }
      }

      if ((operation === 'delete' && current === undefined)
        || (parsedSave !== null && current !== undefined && sameCustomPrice(current, parsedSave))) {
        return this.payload(context, snapshot.token, input.modelId)
      }

      if (stored.file.revision === Number.MAX_SAFE_INTEGER) throw new AssociationError('revision-exhausted')
      const prices = stored.file.prices.filter(row => modelKey(row.modelId) !== key)
      if (parsedSave !== null) {
        prices.push({ ...parsedSave, modelId: current?.modelId ?? parsedSave.modelId })
      }
      prices.sort((a, b) => modelKey(a.modelId).localeCompare(modelKey(b.modelId)))
      await writeCustomPricing(
        snapshot.dir,
        stored,
        { version: 1, revision: stored.file.revision + 1, prices },
        () => this.verify(input.directoryToken),
      )
      this.onCommitted?.()
      const updated = await readPricingContextLocked(snapshot.dir, this.logger)
      this.verify(input.directoryToken)
      return this.payload(updated, snapshot.token, input.modelId)
    })
  }
}
