'use client'
import { useState, useEffect, useCallback, useRef } from 'react'
import { supabase } from './lib/supabase'
import {
  AmountConvertFn,
  applySyncedCopyFields,
  createCopyGroupId,
  entryContentChanged,
  findCopyGroupEntries,
} from './lib/entryCopy'
import {
  deriveLocationNamesFromStored,
  hasCompleteLocationBilingual,
  locationNamesNeedNetworkEnrichment,
  mergeLocationNames,
} from './lib/locationBackfill'
import { normalizeLocationNames } from './lib/locationBilingual'
import { Context, Entry, coerceAmount, normalizeCurrencyCode } from './types'
import { useUserId } from './UserContext'

export type UseEntriesOptions = {
  contexts?: Context[]
  convert?: AmountConvertFn
}

const PAYMENT_META_PREFIX = '[[moneymap:entry-payment-method:'
const PAYMENT_META_SUFFIX = ']]'
const PAYMENT_META_PATTERN = /\n?\[\[moneymap:entry-payment-method:([\s\S]*?)\]\]\s*$/
type OptionalEntryColumn = 'payment_method' | 'time' | 'home_amount_currency'
let canUseEntryPaymentMethodColumn = true
let canUseEntryTimeColumn = true
let canUseEntryHomeAmountCurrencyColumn = true

function decodeEntryPayment(
  rawRemarks: string,
  rawPaymentMethod: unknown,
  rawTime?: unknown,
  rawHomeAmountCurrency?: unknown,
) {
  const remarks = rawRemarks || ''
  const match = remarks.match(PAYMENT_META_PATTERN)
  let cleanRemarks = remarks
  let encodedPaymentMethod = ''
  let encodedTime = ''
  let encodedHomeAmountCurrency = ''
  let encodedCopyGroupId = ''
  let encodedLocationLocal = ''
  let encodedLocationEn = ''
  let delivery = false

  if (match?.[1] && match.index != null) {
    cleanRemarks = remarks.slice(0, match.index).trimEnd()
    try {
      const parsed = JSON.parse(match[1]) as {
        paymentMethod?: unknown
        delivery?: unknown
        time?: unknown
        homeAmountCurrency?: unknown
        copyGroupId?: unknown
        locationLocal?: unknown
        locationEn?: unknown
      }
      encodedPaymentMethod = typeof parsed.paymentMethod === 'string' ? parsed.paymentMethod : ''
      delivery = parsed.delivery === true
      encodedTime = typeof parsed.time === 'string' ? parsed.time : ''
      encodedHomeAmountCurrency = typeof parsed.homeAmountCurrency === 'string' ? parsed.homeAmountCurrency : ''
      encodedCopyGroupId = typeof parsed.copyGroupId === 'string' ? parsed.copyGroupId : ''
      encodedLocationLocal = typeof parsed.locationLocal === 'string' ? parsed.locationLocal : ''
      encodedLocationEn = typeof parsed.locationEn === 'string' ? parsed.locationEn : ''
    } catch {
      encodedPaymentMethod = ''
      encodedTime = ''
      encodedHomeAmountCurrency = ''
      encodedCopyGroupId = ''
      encodedLocationLocal = ''
      encodedLocationEn = ''
    }
  }

  return {
    remarks: cleanRemarks,
    delivery,
    paymentMethod: typeof rawPaymentMethod === 'string' ? rawPaymentMethod : encodedPaymentMethod,
    time: typeof rawTime === 'string' && rawTime.trim() ? rawTime : encodedTime,
    homeAmountCurrency: typeof rawHomeAmountCurrency === 'string' && rawHomeAmountCurrency.trim()
      ? rawHomeAmountCurrency
      : encodedHomeAmountCurrency,
    copyGroupId: encodedCopyGroupId.trim() || undefined,
    locationLocal: encodedLocationLocal.trim() || undefined,
    locationEn: encodedLocationEn.trim() || undefined,
  }
}

function encodeEntryRemarks(
  remarks: string,
  paymentMethod: string,
  time = '',
  homeAmountCurrency = '',
  copyGroupId = '',
  locationLocal = '',
  locationEn = '',
  delivery = false,
) {
  const decoded = decodeEntryPayment(remarks, '')
  const cleanRemarks = decoded.remarks.trim()
  const cleanPaymentMethod = paymentMethod.trim()
  const cleanTime = time.trim()
  const cleanHomeAmountCurrency = homeAmountCurrency.trim()
  const cleanCopyGroupId = copyGroupId.trim() || decoded.copyGroupId || ''
  // Prefer explicit bilingual args (empty clears). Do not revive from remarks.
  const cleanLocationLocal = locationLocal.trim()
  const cleanLocationEn = locationEn.trim()
  if (
    !cleanPaymentMethod
    && !cleanTime
    && !cleanHomeAmountCurrency
    && !cleanCopyGroupId
    && !cleanLocationLocal
    && !cleanLocationEn
    && !delivery
  ) {
    return cleanRemarks
  }
  const metadata = JSON.stringify({
    ...(delivery ? { delivery: true } : {}),
    ...(cleanPaymentMethod ? { paymentMethod: cleanPaymentMethod } : {}),
    ...(cleanTime ? { time: cleanTime } : {}),
    ...(cleanHomeAmountCurrency ? { homeAmountCurrency: cleanHomeAmountCurrency } : {}),
    ...(cleanCopyGroupId ? { copyGroupId: cleanCopyGroupId } : {}),
    ...(cleanLocationLocal ? { locationLocal: cleanLocationLocal } : {}),
    ...(cleanLocationEn ? { locationEn: cleanLocationEn } : {}),
  })
  return `${cleanRemarks}${cleanRemarks ? '\n' : ''}${PAYMENT_META_PREFIX}${metadata}${PAYMENT_META_SUFFIX}`
}

function getMissingEntryColumns(error: { code?: string; message?: string; details?: string } | null) {
  if (!error) return null
  const message = `${error.message || ''} ${error.details || ''}`.toLowerCase()
  const missing = new Set<OptionalEntryColumn>()
  ;(['payment_method', 'time', 'home_amount_currency'] as const).forEach(column => {
    if (
      message.includes(`'${column}' column`) ||
      message.includes(`'${column}' column of 'entries'`) ||
      message.includes(`entries.${column}`) ||
      message.includes(`column entries.${column}`)
    ) {
      missing.add(column)
    }
  })
  return missing.size > 0 ? missing : null
}

function isCreatedAtUpdateRejected(error: { code?: string; message?: string; details?: string } | null) {
  if (!error) return false
  const message = `${error.message || ''} ${error.details || ''}`.toLowerCase()
  return message.includes('created_at')
}

function rememberMissingEntryColumns(missingColumns: Set<OptionalEntryColumn>) {
  if (missingColumns.has('payment_method')) canUseEntryPaymentMethodColumn = false
  if (missingColumns.has('time')) canUseEntryTimeColumn = false
  if (missingColumns.has('home_amount_currency')) canUseEntryHomeAmountCurrencyColumn = false
}

function normalizeSavedValue(value: string) {
  return value.normalize('NFKC').trim().toLocaleLowerCase()
}

function buildEntryRemarksPayload(
  entry: Entry,
  includePaymentMethodColumn: boolean,
  includeTimeColumn: boolean,
  includeHomeAmountCurrencyColumn: boolean,
) {
  const needsMetaFallback = !includePaymentMethodColumn || !includeTimeColumn || !includeHomeAmountCurrencyColumn
  // Always persist copyGroupId + bilingual location in remarks meta — no dedicated columns.
  if (!needsMetaFallback && !entry.copyGroupId && !entry.locationLocal && !entry.locationEn && !entry.delivery) {
    return entry.remarks
  }
  return encodeEntryRemarks(
    entry.remarks,
    includePaymentMethodColumn ? '' : entry.paymentMethod || '',
    includeTimeColumn ? '' : entry.time || '',
    includeHomeAmountCurrencyColumn ? '' : entry.homeAmountCurrency || '',
    entry.copyGroupId || '',
    entry.locationLocal || '',
    entry.locationEn || '',
    entry.delivery === true,
  )
}

function buildEntryInsertPayload(
  entry: Entry,
  userId: string,
  includePaymentMethodColumn: boolean,
  includeTimeColumn: boolean,
  includeHomeAmountCurrencyColumn: boolean,
) {
  return {
    id: entry.id, user_id: userId, type: entry.type, date: entry.date,
    ...(includeTimeColumn ? { time: entry.time || null } : {}),
    summary: entry.summary, venue: entry.venue, location: entry.location,
    category: entry.category, amount: entry.amount,
    remarks: buildEntryRemarksPayload(entry, includePaymentMethodColumn, includeTimeColumn, includeHomeAmountCurrencyColumn),
    ...(includePaymentMethodColumn ? { payment_method: (entry.paymentMethod || '').trim() } : {}),
    currency: entry.currency, context: entry.context,
    home_amount: entry.homeAmount ?? null,
    ...(includeHomeAmountCurrencyColumn ? { home_amount_currency: entry.homeAmountCurrency || null } : {}),
  }
}

function buildEntryUpdatePayload(
  updated: Entry,
  includePaymentMethodColumn: boolean,
  includeTimeColumn: boolean,
  includeHomeAmountCurrencyColumn: boolean,
  includeCreatedAtColumn: boolean,
) {
  return {
    type: updated.type, date: updated.date, summary: updated.summary,
    ...(includeTimeColumn ? { time: updated.time || null } : {}),
    venue: updated.venue, location: updated.location, category: updated.category,
    amount: updated.amount,
    remarks: buildEntryRemarksPayload(updated, includePaymentMethodColumn, includeTimeColumn, includeHomeAmountCurrencyColumn),
    ...(includePaymentMethodColumn ? { payment_method: (updated.paymentMethod || '').trim() } : {}),
    currency: updated.currency,
    home_amount: updated.homeAmount ?? null,
    ...(includeHomeAmountCurrencyColumn ? { home_amount_currency: updated.homeAmountCurrency || null } : {}),
    ...(includeCreatedAtColumn && updated.createdAt ? { created_at: updated.createdAt } : {}),
  }
}

export function useEntries(options: UseEntriesOptions = {}) {
  const userId = useUserId()
  const contexts = options.contexts || []
  const convert = options.convert
  const contextsRef = useRef(contexts)
  const convertRef = useRef(convert)
  contextsRef.current = contexts
  convertRef.current = convert
  const [entries, setEntries] = useState<Entry[]>([])
  const [loaded, setLoaded] = useState(false)
  const entriesRef = useRef<Entry[]>([])
  entriesRef.current = entries
  /** Entry ids that received offline-derived bilingual labels at load and still need DB persist. */
  const pendingLocationPersistIdsRef = useRef<Set<string>>(new Set())
  const locationBackfillUserRef = useRef<string | null>(null)

  useEffect(() => {
    if (!userId) { setLoaded(true); return }
    pendingLocationPersistIdsRef.current = new Set()
    locationBackfillUserRef.current = null
    supabase.from('entries').select('*').eq('user_id', userId).order('date')
      .then(({ data }) => {
        const pendingPersist = new Set<string>()
        setEntries((data || []).map(r => {
          const decoded = decodeEntryPayment(r.remarks || '', r.payment_method, r.time, r.home_amount_currency)
          const location = r.location || ''
          const storedComplete = hasCompleteLocationBilingual({
            locationLocal: decoded.locationLocal,
            locationEn: decoded.locationEn,
          })
          // Instant offline backfill so Overview toggle works before persist finishes.
          const derived = storedComplete ? {} : deriveLocationNamesFromStored(location)
          const bilingual = mergeLocationNames(
            { locationLocal: decoded.locationLocal, locationEn: decoded.locationEn },
            derived,
          )
          if (
            !storedComplete
            && (bilingual.locationLocal || bilingual.locationEn)
            && (
              bilingual.locationLocal !== decoded.locationLocal
              || bilingual.locationEn !== decoded.locationEn
            )
          ) {
            pendingPersist.add(r.id)
          }
          return {
            id: r.id, type: r.type, date: r.date, summary: r.summary,
            time: decoded.time || undefined,
            venue: r.venue || '', location, category: r.category,
            amount: coerceAmount(r.amount), remarks: decoded.remarks,
            paymentMethod: decoded.paymentMethod,
            delivery: decoded.delivery,
            currency: normalizeCurrencyCode(r.currency || 'USD'),
            context: r.context,
            createdAt: typeof r.created_at === 'string' ? r.created_at : undefined,
            homeAmount: r.home_amount == null ? undefined : coerceAmount(r.home_amount),
            homeAmountCurrency: decoded.homeAmountCurrency
              ? normalizeCurrencyCode(decoded.homeAmountCurrency)
              : undefined,
            copyGroupId: decoded.copyGroupId,
            locationLocal: bilingual.locationLocal,
            locationEn: bilingual.locationEn,
          }
        }))
        pendingLocationPersistIdsRef.current = pendingPersist
        setLoaded(true)
      })
  }, [userId])

  const addEntry = useCallback(async (entry: Entry) => {
    if (!userId) throw new Error('Not signed in')
    const optimisticEntry = { ...entry, createdAt: entry.createdAt || new Date().toISOString() }
    setEntries(prev => {
      if (prev.some(existing => existing.id === optimisticEntry.id)) return prev
      return [...prev, optimisticEntry]
    })
    let includePaymentMethodColumn = canUseEntryPaymentMethodColumn
    let includeTimeColumn = canUseEntryTimeColumn
    let includeHomeAmountCurrencyColumn = canUseEntryHomeAmountCurrencyColumn
    let error = null

    for (let attempt = 0; attempt < 4; attempt += 1) {
      const result = await supabase.from('entries').insert(buildEntryInsertPayload(
        entry, userId, includePaymentMethodColumn, includeTimeColumn, includeHomeAmountCurrencyColumn,
      ))
      error = result.error
      if (!error) break

      const missingColumns = getMissingEntryColumns(error)
      if (!missingColumns) break
      rememberMissingEntryColumns(missingColumns)
      const nextIncludePaymentMethodColumn = includePaymentMethodColumn && !missingColumns.has('payment_method')
      const nextIncludeTimeColumn = includeTimeColumn && !missingColumns.has('time')
      const nextIncludeHomeAmountCurrencyColumn = includeHomeAmountCurrencyColumn && !missingColumns.has('home_amount_currency')
      if (
        nextIncludePaymentMethodColumn === includePaymentMethodColumn &&
        nextIncludeTimeColumn === includeTimeColumn &&
        nextIncludeHomeAmountCurrencyColumn === includeHomeAmountCurrencyColumn
      ) break
      includePaymentMethodColumn = nextIncludePaymentMethodColumn
      includeTimeColumn = nextIncludeTimeColumn
      includeHomeAmountCurrencyColumn = nextIncludeHomeAmountCurrencyColumn
    }

    if (error) {
      setEntries(prev => prev.filter(e => e.id !== optimisticEntry.id))
      throw error
    }
  }, [userId])

  const persistEntryUpdate = useCallback(async (updated: Entry) => {
    if (!userId) return new Error('Not signed in')
    let includePaymentMethodColumn = canUseEntryPaymentMethodColumn
    let includeTimeColumn = canUseEntryTimeColumn
    let includeHomeAmountCurrencyColumn = canUseEntryHomeAmountCurrencyColumn
    let includeCreatedAtColumn = Boolean(updated.createdAt)
    let error = null

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const result = await supabase.from('entries')
        .update(buildEntryUpdatePayload(
          updated, includePaymentMethodColumn, includeTimeColumn, includeHomeAmountCurrencyColumn, includeCreatedAtColumn,
        ))
        .eq('id', updated.id)
        .eq('user_id', userId)
      error = result.error
      if (!error) return null

      const missingColumns = getMissingEntryColumns(error)
      if (missingColumns) {
        rememberMissingEntryColumns(missingColumns)
        const nextIncludePaymentMethodColumn = includePaymentMethodColumn && !missingColumns.has('payment_method')
        const nextIncludeTimeColumn = includeTimeColumn && !missingColumns.has('time')
        const nextIncludeHomeAmountCurrencyColumn = includeHomeAmountCurrencyColumn && !missingColumns.has('home_amount_currency')
        if (
          nextIncludePaymentMethodColumn !== includePaymentMethodColumn ||
          nextIncludeTimeColumn !== includeTimeColumn ||
          nextIncludeHomeAmountCurrencyColumn !== includeHomeAmountCurrencyColumn
        ) {
          includePaymentMethodColumn = nextIncludePaymentMethodColumn
          includeTimeColumn = nextIncludeTimeColumn
          includeHomeAmountCurrencyColumn = nextIncludeHomeAmountCurrencyColumn
          continue
        }
      }

      if (includeCreatedAtColumn && isCreatedAtUpdateRejected(error)) {
        includeCreatedAtColumn = false
        continue
      }
      break
    }

    return error
  }, [userId])

  // One-shot per sign-in: persist offline-derived bilingual labels, then enrich
  // remaining CJK locations via /api/location-names (Nominatim).
  useEffect(() => {
    if (!loaded || !userId) return
    if (locationBackfillUserRef.current === userId) return
    locationBackfillUserRef.current = userId

    let cancelled = false

    const applyNamesToLocation = (
      location: string,
      names: { locationLocal?: string; locationEn?: string },
    ) => {
      const mergedNames = normalizeLocationNames(names)
      if (!mergedNames.locationLocal && !mergedNames.locationEn) return [] as Entry[]

      const patched: Entry[] = []
      const nextEntries = entriesRef.current.map(entry => {
        if (entry.location.trim() !== location) return entry
        const merged = mergeLocationNames(
          { locationLocal: entry.locationLocal, locationEn: entry.locationEn },
          mergedNames,
        )
        if (
          (merged.locationLocal || undefined) === (entry.locationLocal || undefined)
          && (merged.locationEn || undefined) === (entry.locationEn || undefined)
        ) {
          return entry
        }
        const next = { ...entry, ...merged }
        patched.push(next)
        return next
      })
      if (patched.length) setEntries(nextEntries)
      return patched
    }

    ;(async () => {
      const pendingIds = pendingLocationPersistIdsRef.current
      const syncPersist = entriesRef.current.filter(entry => pendingIds.has(entry.id))
      pendingLocationPersistIdsRef.current = new Set()

      for (const entry of syncPersist) {
        if (cancelled) return
        const error = await persistEntryUpdate(entry)
        if (error) console.warn('Location bilingual backfill persist failed', entry.id, error)
      }

      const uniqueLocations = Array.from(new Set(
        entriesRef.current
          .filter(entry => {
            const location = entry.location?.trim()
            return Boolean(location)
              && locationNamesNeedNetworkEnrichment(location, {
                locationLocal: entry.locationLocal,
                locationEn: entry.locationEn,
              })
          })
          .map(entry => entry.location.trim()),
      ))

      for (const location of uniqueLocations) {
        if (cancelled) return
        try {
          const res = await fetch(`/api/location-names?location=${encodeURIComponent(location)}`)
          if (!res.ok) continue
          const names = await res.json() as { locationLocal?: string; locationEn?: string }
          const patched = applyNamesToLocation(location, names)
          for (const entry of patched) {
            if (cancelled) return
            const error = await persistEntryUpdate(entry)
            if (error) console.warn('Location bilingual enrich persist failed', entry.id, error)
          }
        } catch (err) {
          console.warn('Location bilingual enrich failed', location, err)
        }
      }
    })()

    return () => {
      cancelled = true
    }
  }, [loaded, persistEntryUpdate, userId])

  const updateEntry = useCallback(async (updated: Entry) => {
    if (!userId) return
    // Read latest list so sibling discovery isn't stale across rapid edits.
    const currentEntries = entriesRef.current
    const previous = currentEntries.find(e => e.id === updated.id)
    const contentChanged = !previous || entryContentChanged(previous, updated)
    // Reorder-only edits (time/createdAt) stay local; content edits sync across copies.
    const siblings = contentChanged ? findCopyGroupEntries(updated, currentEntries, previous) : []
    const groupId = siblings.length > 0
      ? (updated.copyGroupId || previous?.copyGroupId || createCopyGroupId())
      : (updated.copyGroupId || previous?.copyGroupId)
    const updatedWithGroup = groupId ? { ...updated, copyGroupId: groupId } : updated
    const siblingUpdates = groupId
      ? siblings.map(sibling => {
        const currentContexts = contextsRef.current
        const convertFn = convertRef.current
        const sourceContext = currentContexts.find(context => context.id === updatedWithGroup.context)
        const targetContext = currentContexts.find(context => context.id === sibling.context)
        return applySyncedCopyFields(
          sibling,
          updatedWithGroup,
          groupId,
          convertFn
            ? { sourceContext, targetContext, convert: convertFn }
            : undefined,
        )
      })
      : []
    const toPersist = [updatedWithGroup, ...siblingUpdates]
    const rollbackById = new Map(
      toPersist.map(entry => [entry.id, currentEntries.find(item => item.id === entry.id)] as const),
    )

    setEntries(prev => prev.map(entry => {
      const next = toPersist.find(item => item.id === entry.id)
      if (!next) return entry
      return { ...next, createdAt: next.createdAt || entry.createdAt }
    }))

    // Persist primary first so a sibling failure doesn't wipe the user's edit.
    const primaryError = await persistEntryUpdate(updatedWithGroup)
    if (primaryError) {
      setEntries(prev => prev.map(entry => {
        const prior = rollbackById.get(entry.id)
        return prior && entry.id === updatedWithGroup.id ? prior : entry
      }))
      console.error('Failed to update entry', primaryError)
      return
    }

    if (siblingUpdates.length === 0) return

    const siblingResults = await Promise.all(siblingUpdates.map(entry => persistEntryUpdate(entry)))
    siblingResults.forEach((error, index) => {
      if (!error) return
      const failedEntry = siblingUpdates[index]
      setEntries(prev => prev.map(entry => {
        if (entry.id !== failedEntry.id) return entry
        return rollbackById.get(entry.id) || entry
      }))
      console.error('Failed to sync copied entry', failedEntry.id, error)
    })
  }, [persistEntryUpdate, userId])

  const renameCategory = useCallback(async (from: string, to: string, type: 'expense' | 'income', contextId?: string) => {
    if (!userId || !from.trim() || !to.trim()) return
    const source = from.trim()
    const target = to.trim()
    if (source === target) return
    setEntries(prev => prev.map(e =>
      e.type === type && e.category === source && (!contextId || e.context === contextId)
        ? { ...e, category: target }
        : e,
    ))
    let query = supabase.from('entries')
      .update({ category: target })
      .eq('user_id', userId)
      .eq('type', type)
      .eq('category', source)
    if (contextId) query = query.eq('context', contextId)
    await query
  }, [userId])

  const renamePaymentMethod = useCallback(async (from: string, to: string, contextId?: string) => {
    if (!userId || !from.trim() || !to.trim()) return
    const sourceKey = normalizeSavedValue(from)
    const target = to.trim()
    if (!sourceKey || sourceKey === normalizeSavedValue(target)) return
    const matches = entries.filter(entry =>
      normalizeSavedValue(entry.paymentMethod || '') === sourceKey && (!contextId || entry.context === contextId),
    )
    if (matches.length === 0) return
    await Promise.all(matches.map(entry => updateEntry({ ...entry, paymentMethod: target })))
  }, [entries, updateEntry, userId])

  const renameVenue = useCallback(async (from: string, to: string, contextId?: string) => {
    if (!userId || !from.trim() || !to.trim()) return
    const sourceKey = normalizeSavedValue(from)
    const target = to.trim()
    if (!sourceKey || sourceKey === normalizeSavedValue(target)) return
    const matches = entries.filter(entry =>
      normalizeSavedValue(entry.venue || '') === sourceKey && (!contextId || entry.context === contextId),
    )
    if (matches.length === 0) return
    await Promise.all(matches.map(entry => updateEntry({ ...entry, venue: target })))
  }, [entries, updateEntry, userId])

  const renameLocation = useCallback(async (from: string, to: string, contextId?: string) => {
    if (!userId || !from.trim() || !to.trim()) return
    const sourceKey = normalizeSavedValue(from)
    const target = to.trim()
    if (!sourceKey || sourceKey === normalizeSavedValue(target)) return
    const matches = entries.filter(entry =>
      normalizeSavedValue(entry.location || '') === sourceKey && (!contextId || entry.context === contextId),
    )
    if (matches.length === 0) return
    await Promise.all(matches.map(entry => updateEntry({ ...entry, location: target })))
  }, [entries, updateEntry, userId])

  const deleteEntry = useCallback(async (id: string) => {
    if (!userId) return
    setEntries(prev => prev.filter(e => e.id !== id))
    await supabase.from('entries').delete().eq('id', id).eq('user_id', userId)
  }, [userId])

  const moveEntriesFromContext = useCallback(async (
    sourceContextId: string,
    targetContextId: string,
    entryIds?: string[],
  ) => {
    if (!userId || !sourceContextId || !targetContextId || sourceContextId === targetContextId) return 0

    const selectedIds = entryIds
      ? new Set(entryIds.filter(id => typeof id === 'string' && id.length > 0))
      : null
    if (selectedIds && selectedIds.size === 0) return 0

    const toMove = entries.filter(entry =>
      entry.context === sourceContextId
      && (!selectedIds || selectedIds.has(entry.id)),
    )
    if (toMove.length === 0) return 0

    const movedIds = new Set(toMove.map(entry => entry.id))
    setEntries(prev => prev.map(entry =>
      movedIds.has(entry.id) ? { ...entry, context: targetContextId } : entry,
    ))

    let query = supabase.from('entries')
      .update({ context: targetContextId })
      .eq('user_id', userId)
      .eq('context', sourceContextId)
    if (selectedIds) query = query.in('id', Array.from(movedIds))

    const { error } = await query

    if (error) {
      setEntries(prev => prev.map(entry =>
        movedIds.has(entry.id) ? { ...entry, context: sourceContextId } : entry,
      ))
      throw error
    }

    return toMove.length
  }, [entries, userId])

  return { entries, loaded, addEntry, updateEntry, moveEntriesFromContext, renameCategory, renamePaymentMethod, renameVenue, renameLocation, deleteEntry }
}
