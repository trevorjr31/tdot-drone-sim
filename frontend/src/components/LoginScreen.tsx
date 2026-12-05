import { useState, type FormEvent } from 'react'

type Props = {
  onLogin: (name: string, password: string) => Promise<void>
}

/**
 * Shown over the map while the bridge wants a login. Accounts are made on the bridge
 * (`docker compose exec bridge python users.py add NAME`); there's no sign-up here.
 */
export function LoginScreen({ onLogin }: Props) {
  const [name, setName] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      await onLogin(name.trim(), password)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setPassword('')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="login" role="dialog" aria-modal="true" aria-labelledby="login-title">
      <form className="login__card" onSubmit={(e) => void submit(e)}>
        <h1 id="login-title" className="login__title">
          TDot Drone Sim
        </h1>
        <p className="login__intro">Log in to see and fly the drones.</p>
        <label className="login__field">
          <span>User name</span>
          <input
            autoFocus
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
            value={name}
            onChange={(e) => setName(e.target.value)}
            disabled={busy}
          />
        </label>
        <label className="login__field">
          <span>Password</span>
          <input
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            disabled={busy}
          />
        </label>
        {error && (
          <div className="login__error" role="alert">
            {error}
          </div>
        )}
        <button type="submit" className="btn btn--primary login__submit" disabled={busy || !name.trim() || !password}>
          {busy ? 'Logging in…' : 'Log in'}
        </button>
        <p className="login__note">
          No account? Ask whoever runs the bridge to add one with <code>users.py</code>.
        </p>
      </form>
    </div>
  )
}
