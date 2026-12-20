// server/src/services/marketplaces/sync/syncMarketplaces.ts
//import cron from 'node-cron'

import prisma, { Prisma } from '../../../config/database'
import { config } from '../../../config/environment'
import { ErrorFactory } from '../../../middleware/errorHandler'
import { fetchPromProductsWithTransformation } from '../../data-fetchers/fetchPromProducts'
import { fetchRozetkaProducts } from '../../data-fetchers/fetchRozetkaProducts'
import { normalizeQuantity } from '../../../utils/helpers/normalizeQuantity'
import productService from '../../products/productService'
import type {
  ProductSyncEntry,
  SyncStrategy,
} from '../../../types/marketplaces'
import { gmailLogger } from '../../../utils/gmailLogger'
import { settingsService } from '../../settings/settingsService'

const MARKETPLACE_PUSH_ENABLED = config.features.marketplacePush

export const pushInventoryToMarketplaces = async (
  entries: ProductSyncEntry[],
  source: 'prom' | 'rozetka' | 'crm',
): Promise<void> => {
  if (!MARKETPLACE_PUSH_ENABLED || entries.length === 0) return

  // Later entries are newer; keep one entry per product
  const unique = [...new Map(entries.map((e) => [e.productId, e])).values()]

  const rozetkaActive = await settingsService.isRozetkaStoreActive()

  // An order that came from Prom must not be pushed back to Prom
  const target =
    source === 'prom' ? 'rozetka' : source === 'rozetka' ? 'prom' : 'all'

  await productService.pushProductsToMarketplaces(
    unique.map((e) => ({
      productId: e.productId,
      promId: e.promId ?? null,
      rozetkaItemId: e.rozetkaItemId ?? null,
      rozetkaRzItemId: e.rozetkaRzItemId ?? null,
      updates: { quantity: e.newMasterQuantity },
    })),
    target,
    rozetkaActive,
  )
}

/*
 * This function performs a full synchronization of product quantities between the internal database and connected marketplaces (Prom and Rozetka). It updates the internal product records based on the latest data from marketplaces. Marketplaces --> internal DB. Not the other way around!!!
 *
 * It first fetches the latest product data from Prom, updates the internal database accordingly (including handling orphaned products), and then fetches Rozetka data to update Rozetka-specific quantities.
 * Note: This function is designed to be run periodically (e.g., via a cron job) to ensure that the internal database remains in sync with marketplace data. It can also be used as a manual sync trigger when needed.
 */

const updateAllMarketplaceQuantities = async () => {
  console.log('Updating all marketplace quantities for all products...')

  // 1. Fetch Prom products (Prom is the main stock source)
  console.log('🔄 Fetching Prom products data...')
  const promProducts = await fetchPromProductsWithTransformation()
  console.log(`Fetched ${promProducts.length} Prom products`)

  // Do not reconcile against an empty response.
  // An empty response could otherwise mark every product as out of stock.
  if (promProducts.length === 0) {
    console.warn(
      '⚠️ Prom returned no products. Skipping Prom and Rozetka quantity synchronization.',
    )
    return
  }

  // 2. Build a set of Prom external IDs.
  const promProductIds = new Set(
    promProducts.map((product) => String(product.promId ?? product.productId)),
  )

  // 3. Find only DB products that are linked to Prom.
  const promProductsInDb = await prisma.products.findMany({
    where: {
      promId: { not: null },
    },
    select: {
      productId: true,
      promId: true,
    },
  })

  // 4. Mark missing Prom listings as out of stock.
  const orphanedProductIds = promProductsInDb
    .filter(
      (product) =>
        product.promId !== null && !promProductIds.has(product.promId),
    )
    .map((product) => product.productId)

  if (orphanedProductIds.length > 0) {
    console.log(
      `Found ${orphanedProductIds.length} missing Prom listings. Setting stock to 0.`,
    )

    await prisma.products.updateMany({
      where: {
        productId: { in: orphanedProductIds },
      },
      data: {
        stockQuantity: 0,
        promQuantity: 0,
        available: false,
      },
    })
  }

  // 5. Update or create products using Prom's external ID as promId.
  for (const promProduct of promProducts) {
    const { productId: promExternalProductId, ...productData } = promProduct

    const promId = String(promProduct.promId ?? promExternalProductId)
    const quantity = normalizeQuantity(promProduct.stockQuantity)

    await prisma.products.upsert({
      where: { promId },
      update: {
        stockQuantity: quantity,
        promQuantity: quantity,
        available: quantity > 0,
        lastPromSync: new Date(),
      },
      create: {
        ...productData,
        promId,
        stockQuantity: quantity,
        promQuantity: quantity,
        available: quantity > 0,
        rozetkaItemId: promProduct.rozetkaItemId ?? null,
        rozetkaRzItemId: promProduct.rozetkaRzItemId ?? null,
        lastPromSync: new Date(),
      },
    })
  }

  console.log(`✅ Updated/created ${promProducts.length} products from Prom`)

  // 6. Get products after Prom synchronization.
  const allProducts = await prisma.products.findMany({
    select: {
      productId: true,
      stockQuantity: true,
      rozetkaItemId: true,
      rozetkaRzItemId: true,
    },
  })

  console.log(
    `Found ${allProducts.length} products to update marketplace quantities`,
  )

  const productsWithRozetka = allProducts.filter(
    (product) => product.rozetkaRzItemId != null,
  )

  console.log(`Found ${productsWithRozetka.length} products with Rozetka IDs`)

  // 7. Update Rozetka quantities.
  if (productsWithRozetka.length > 0) {
    try {
      console.log('🔄 Fetching ALL Rozetka products data...')
      const rozetkaProducts = await fetchRozetkaProducts()

      const rozetkaProductsMap = new Map(
        rozetkaProducts.map((product) => [
          product.rz_item_id.toString(),
          product,
        ]),
      )

      await prisma.$transaction(
        productsWithRozetka.map((product) => {
          const rozetkaProduct = product.rozetkaRzItemId
            ? rozetkaProductsMap.get(product.rozetkaRzItemId)
            : null

          const quantity = rozetkaProduct
            ? normalizeQuantity(rozetkaProduct.stock_quantity)
            : product.stockQuantity

          return prisma.products.update({
            where: { productId: product.productId },
            data: {
              rozetkaQuantity: quantity,
              available: quantity > 0,
              lastRozetkaSync: new Date(),
            },
          })
        }),
      )

      console.log(`✅ Updated ${productsWithRozetka.length} Rozetka quantities`)
    } catch (error) {
      console.error('❌ Error with Rozetka update:', error)
    }
  }

  console.log('✅ All marketplace quantities update completed')
}

/**
 * Updates the database atomically and returns the products that need a marketplace push. The push *   itself is done by pushInventoryToMarketplaces after the transaction commits.
 *
 * This is a **bidirectional** function — the sign of `quantity` determines
 * the direction of the stock change:
 * - `quantity > 0`  →  **deduct** from stock  (order placed, item added)
 * - `quantity < 0`  →  **return** to stock    (order cancelled/deleted, item removed)
 *
 * @param items   Products to adjust, each with an internal `productId` and a
 *                signed `quantity`.
 * @param source  Which system triggered the change; controls sync-strategy
 *                direction:
 *                - `'prom'` / `'rozetka'` — change originated on that marketplace
 *                - `'crm'`                 — change originated inside this CRM
 *
 * @example
 * // Deduct stock — order placed in CRM
 * await syncInventoryAdjustment(
 *   [
 *     { productId: 'P123', quantity: 2 },   // take 2 units
 *     { productId: 'P456', quantity: 1 },   // take 1 unit
 *   ],
 *   'crm',
 * )
 *
 * @example
 * // Restore stock — order cancelled
 * await syncInventoryAdjustment(
 *   [{ productId: 'P123', quantity: -2 }],  // return 2 units
 *   'crm',
 * )
 *
 * @example
 * // SAME QUANTITY strategy:
 * // promQuantity = 50, rozetkaQuantity = 50, stock = 50
 * // Prom order of 3 units → master = 47, Prom = 47, Rozetka mirrored to 47
 *
 * @example
 * // DIFFERENT QUANTITY strategy:
 * // promQuantity = 40, rozetkaQuantity = 55
 * // Rozetka order of 5 units → master = 50, Rozetka = 50, Prom stays 40
 */

export const syncInventoryAdjustment = async (
  orderedProducts: Array<{
    productId: string // App's internal product ID
    /** Positive = deduct from stock.  Negative = return to stock. */
    quantity: number
  }>,
  source: 'prom' | 'rozetka' | 'crm',
  db: Prisma.TransactionClient = prisma,
): Promise<ProductSyncEntry[]> => {
  console.log(
    `Processing order sync for ${orderedProducts.length} products from ${source}`,
  )

  // Merge duplicate productIds so none are silently overwritten
  const totals = new Map<string, number>()
  for (const { productId, quantity } of orderedProducts) {
    totals.set(productId, (totals.get(productId) ?? 0) + quantity)
  }

  // Always process in the same order, so two concurrent transactions
  // touching several products cannot deadlock each other
  const sortedProductIds = [...totals.keys()].sort()

  const entriesNeedingSync: ProductSyncEntry[] = []

  // Get active sync strategy to determine how to propagate changes between marketplaces
  const syncStrategy: SyncStrategy = await settingsService.getSyncStrategy()

  const strict = source === 'crm' // marketplace orders are never rejected

  for (const productId of sortedProductIds) {
    const quantity = totals.get(productId) ?? 0
    if (quantity === 0) continue

    // ATOMIC stock change: the database does the arithmetic.
    // For a deduction, the WHERE clause refuses to go below zero.
    const result = await db.products.updateMany({
      where:
        quantity > 0
          ? { productId, stockQuantity: { gte: quantity } }
          : { productId },
      data: {
        stockQuantity:
          quantity > 0 ? { decrement: quantity } : { increment: -quantity },
      },
    })

    if (result.count === 0) {
      const existing = await db.products.findUnique({
        where: { productId },
        select: { name: true, stockQuantity: true },
      })

      if (!existing) {
        console.warn(`Product ${productId} not found in database, skipping`)
        continue
      }

      if (strict) {
        throw ErrorFactory.badRequest(
          `Insufficient stock for "${existing.name}": requested ${quantity}, available ${existing.stockQuantity}`,
        )
      }

      console.warn(
        `⚠️ Oversold "${existing.name}" via ${source}: requested ${quantity}, had ${existing.stockQuantity}. Clamping to 0.`,
      )
      await db.products.update({
        where: { productId },
        data: { stockQuantity: 0 },
      })
    }

    // Read the row back. We hold its lock (inside a transaction),
    // so nobody else can change it between the update and this read.
    const product = await db.products.findUniqueOrThrow({
      where: { productId },
      select: {
        stockQuantity: true,
        promQuantity: true,
        rozetkaQuantity: true,
        promId: true,
        rozetkaItemId: true,
      },
    })

    const newStock = product.stockQuantity
    const previousStock = newStock + quantity
    const delta = -quantity // negative = items sold

    const currentPromQuantity = product.promQuantity ?? previousStock
    const currentRozetkaQuantity = product.rozetkaQuantity ?? previousStock

    let newPromQuantity: number | undefined
    let newRozetkaQuantity: number | undefined
    let needsPromSync = false
    let needsRozetkaSync = false

    if (source === 'prom') {
      newPromQuantity = Math.max(0, currentPromQuantity + delta)
      if (syncStrategy === 'same_quantity' && product.rozetkaItemId) {
        needsRozetkaSync = true
        newRozetkaQuantity = newStock
      }
    } else if (source === 'rozetka') {
      newRozetkaQuantity = Math.max(0, currentRozetkaQuantity + delta)
      if (syncStrategy === 'same_quantity' && product.promId) {
        needsPromSync = true
        newPromQuantity = newStock
      }
    } else if (syncStrategy === 'same_quantity') {
      // source === 'crm'
      if (product.promId) {
        needsPromSync = true
        newPromQuantity = newStock
      }
      if (product.rozetkaItemId) {
        needsRozetkaSync = true
        newRozetkaQuantity = newStock
      }
    }
    // source === 'crm' + different_quantity: marketplace quantities are
    // deliberately left unchanged (only master stock moves).

    const data: Prisma.ProductsUpdateInput = {
      available: newStock > 0,
      lastSynced: new Date(),
    }
    if (newPromQuantity !== undefined) {
      data.promQuantity = newPromQuantity
      data.lastPromSync = new Date()
    }
    if (newRozetkaQuantity !== undefined) {
      data.rozetkaQuantity = newRozetkaQuantity
      data.lastRozetkaSync = new Date()
    }
    if (MARKETPLACE_PUSH_ENABLED && (needsPromSync || needsRozetkaSync)) {
      if (needsPromSync) data.needsPromSync = true
      if (needsRozetkaSync) data.needsRozetkaSync = true
      data.needsSync = true
    }

    await db.products.update({ where: { productId }, data })

    console.log(
      `Product ${productId}: stock ${previousStock} -> ${newStock} (source: ${source}, strategy: ${syncStrategy})`,
    )

    if (needsPromSync || needsRozetkaSync) {
      entriesNeedingSync.push({
        productId,
        stockQuantity: newStock,
        promQuantity: newPromQuantity ?? product.promQuantity,
        rozetkaQuantity: newRozetkaQuantity ?? product.rozetkaQuantity,
        promId: product.promId ?? undefined,
        rozetkaItemId: product.rozetkaItemId ?? undefined,
        masterQuantityDelta: delta,
        newMasterQuantity: newStock,
        newPromQuantity,
        newRozetkaQuantity,
        needsPromSync,
        needsRozetkaSync,
        syncStrategy,
      })
    }
  }

  if (entriesNeedingSync.length > 0) {
    gmailLogger.info(
      `Inventory adjustment from ${source}: ${entriesNeedingSync.length} product(s) need marketplace updates`,
      { products: entriesNeedingSync },
    )
  }

  // IMPORTANT: marketplace API pushes are NOT done here. External HTTP calls
  // must never run inside a database transaction. When you re-enable pushes,
  // the caller should do them AFTER the transaction commits, using the
  // returned entries.
  return entriesNeedingSync

  console.log(`🎉 Inventory adjustment sync completed for ${source}`)
}

/* ;(async () => {
  try {
    await updateAllMarketplaceQuantities()
    console.log('✅ Done')
    process.exit(0)
  } catch (error) {
    console.error('❌ Error:', error)
    process.exit(1)
  }
})() */
//npx tsx --env-file=.env src/services/marketplaces/sync/syncMarketplaces.ts - for running in terminal
