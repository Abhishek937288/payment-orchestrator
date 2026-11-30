export function Flash({ flash, error }: { flash?: string; error?: string }) {
  if (error) return <div className="flash bad" role="alert">{error}</div>
  if (flash) return <div className="flash ok" role="status">{flash}</div>
  return null
}

export const Badge = ({ value }: { value: string }) => <span className={`badge s-${value}`}>{value}</span>
