'use client'
import { useTranslation } from 'react-i18next'
import { isFoodCategory } from '../types'

export default function DeliveryToggle({ category, checked, onChange }: {
  category: string; checked: boolean; onChange: (value: boolean) => void
}) {
  const { t } = useTranslation()
  if (!isFoodCategory(category)) return null
  return (
    <label className="mt-3 flex items-center gap-2 text-sm text-slate-600 dark:text-slate-300">
      <input type="checkbox" checked={checked} onChange={event => onChange(event.target.checked)} className="h-4 w-4 accent-blue-500" />
      {t('delivery', { defaultValue: 'Delivery' })}
    </label>
  )
}
