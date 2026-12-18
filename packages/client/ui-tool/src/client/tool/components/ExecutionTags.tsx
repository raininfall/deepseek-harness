/** Execution-context tags on a settled shell row. */
import { Tag } from '@deepseek-ai/dsh-client-ui-primitives/client'
import css from './ExecutionTags.module.css'

/**
 * Render the localized execution facts a shell tool recorded: remote location
 * and sandbox mode. Absent facts render nothing.
 * @param props.labels - localized tag labels in display order.
 * @returns the row's execution tags.
 */
export function ExecutionTags({ labels }: { labels: readonly string[] }) {
  if (labels.length === 0) return null
  return (
    <>
      {labels.map(label => (
        <span key={label} className={css.item} title={label}>
          <Tag tone="outline" className={css.tag}>{label}</Tag>
        </span>
      ))}
    </>
  )
}
